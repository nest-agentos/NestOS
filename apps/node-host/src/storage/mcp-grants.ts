import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {FSError} from '@nestos/vfs-core';
import {diagnosticContext} from '@nestos/common';
import {MCP_GRANT_SCOPES, type McpGrantInfo, type McpGrantScope} from '@nestos/app-contracts/user-permissions';
import type {AuditPort} from '../logging/audit-log';
import {writePrivateJSON} from './private-json';
import type {UserModulePermissions} from './user-module-permissions';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const denied = () => Object.assign(new FSError('EACCES', 'MCP grant unavailable'), {remoteCode: 'MCP_GRANT_DENIED'});
const failure = () => Object.assign(new FSError('EIO', 'MCP grant storage unavailable'), {remoteCode: 'MCP_GRANT_STORE_FAILED'});
const auditFailure = () => Object.assign(new FSError('EIO', 'MCP grant audit unavailable'), {remoteCode: 'MCP_GRANT_AUDIT_FAILED'});
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const owner = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const fields = {
    disclosure: z.enum(['metadata','sensitive']).optional(), parentId: z.uuid().optional(),
    instanceKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
    clientId: z.string().regex(/^(?!nmg_)[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/), sessionId: id,
    branch: z.string().min(1).max(160).regex(/^[\p{L}\p{N}_][\p{L}\p{N}./_-]*$/u),
    scopes: z.array(z.enum(MCP_GRANT_SCOPES)).min(1).max(MCP_GRANT_SCOPES.length).refine(s => new Set(s).size === s.length),
};
const key = z.uuid(), timestamp = z.int().nonnegative(), request = {operationId: key.optional()};
const commandSchema = z.discriminatedUnion('action', [
    z.strictObject({...request, action: z.literal('list')}),
    z.strictObject({...request, action: z.literal('issue'), ...fields, ttlSeconds: z.int().min(60).max(86400)}),
    z.strictObject({...request, action: z.literal('revoke'), id: key}),
]);
const row = z.strictObject({...fields, policyRevision: z.literal(1).optional(), userId: owner, fingerprint: hex, tokenHash: hex, id: key,
    createdAt: timestamp, expiresAt: timestamp, revision: timestamp, revokedAt: timestamp.optional(), operationId: key,
    filesRevision: timestamp.optional(), certificateRevision: timestamp.optional()});
const catalog = z.strictObject({version: z.literal(1), grants: z.array(row).max(64000)});
type Grant = z.infer<typeof row>;
type Command = z.infer<typeof commandSchema>;
type Issue = Extract<Command, {action: 'issue'}>;
type Enrolled = (userId: string, fingerprint: string) => Promise<boolean>;
type CertificateRevision = (fingerprint: string) => number;
export interface McpIdentity {userId: string; fingerprint: string; certificateExpiresAt: number; authorize(): Promise<boolean>}
export type CheckSession = (sessionId: string, branch: string, scopes: readonly string[]) => Promise<number | undefined>;
export interface McpLease {
    grant: McpGrantInfo & {userId: string; revision: number; filesRevision?: number};
    signal: AbortSignal;
    readonly budgetId: string;
    readonly instanceKey?: string;
    retain(): Promise<McpLease>;
    verify(): Promise<void>;
    dispose(): void;
}

function visible(grant: Grant, revision: number, certificateRevision: number): McpGrantInfo {
    const {id, clientId, sessionId, branch, scopes, createdAt, expiresAt, revokedAt} = grant;
    return {id, clientId, sessionId, branch, parentId:grant.parentId, paired:!!grant.instanceKey,
        disclosure:grant.disclosure ?? 'metadata', scopes: [...scopes], createdAt, expiresAt, revokedAt,
        ...((grant.policyRevision !== 1 || revision !== grant.revision || certificateRevision !== grant.certificateRevision) && {invalidated: true})};
}

async function load(file: string) {
    try {
        const info = await lstat(file);
        if (!info.isFile() || info.size > 64 * 1024 * 1024) throw failure();
        if (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.())) throw failure();
        const {grants} = catalog.parse(JSON.parse(await readFile(file, 'utf8')));
        if (new Set(grants.map(g => g.id)).size !== grants.length) throw failure();
        return grants;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw failure();
    }
}

function recorder(audit: AuditPort, ctx: McpIdentity, operationId: string, command?: Command) {
    const started = Date.now(), operation = 'mcp.grant.' + (command?.action ?? 'invalid');
    const entry = {...diagnosticContext(), event: 'mcp.grant', operation, operationId, userId: ctx.userId,
        clientRequestId: command?.operationId, targetKind: 'mcp-grant'};
    return async (stage: string, result: string, targetId?: string, code?: string, revision?: number) => {
        if (!audit.writeBusiness) throw auditFailure();
        const grantId = targetId ?? (command?.action === 'revoke' ? command.id : undefined);
        const context = command?.action === 'issue' && stage !== 'settle'
            ? {clientId: command.clientId, sessionId: command.sessionId, count: command.scopes.length} : {};
        try {
            await audit.writeBusiness({...entry, ...context, eventId: randomUUID(), stage, result, targetId: grantId, grantId,
                authorizationRevision: revision, code, durationMs: Date.now() - started});
        } catch {throw auditFailure();}
    };
}

/** The host lock owns the private store. Only a one-time issue response contains the token. */
export class McpGrants {
    private tail: Promise<unknown> = Promise.resolve();
    private closed = false;
    private broken = false;
    private readonly active = new Map<AbortController, Grant>();

    private constructor(private readonly file: string, private grants: Grant[], private readonly modules: UserModulePermissions,
        private readonly audit: AuditPort, private readonly enrolled: Enrolled | undefined,
        private readonly certificateRevision: CertificateRevision) {}

    static async open(directory: string, modules: UserModulePermissions, audit: AuditPort, enrolled?: Enrolled,
        certificateRevision: CertificateRevision = () => 0) {
        const file = path.join(directory, 'mcp-grants.json');
        return new McpGrants(file, await load(file), modules, audit, enrolled, certificateRevision);
    }

    private schedule<T>(work: () => Promise<T>): Promise<T> {
        const next = this.tail.then(work);
        this.tail = next.catch(() => {});
        return next;
    }

    private async persist(grants: Grant[]) {
        try {
            await writePrivateJSON(this.file, {version: 1, grants});
            this.grants = grants;
        } catch {
            this.broken = true;
            for (const controller of this.active.keys()) controller.abort(failure());
            throw failure();
        }
    }

    private async identity(ctx: McpIdentity) {
        if (!owner.safeParse(ctx.userId).success || !hex.safeParse(ctx.fingerprint).success || !await ctx.authorize()) throw denied();
        if (!timestamp.safeParse(ctx.certificateExpiresAt).success || ctx.certificateExpiresAt <= Date.now()) throw denied();
        if (this.closed || !this.modules.active(ctx.userId)) throw denied();
        if (this.broken) throw failure();
        return this.modules.forUser(ctx.userId);
    }

    private require(grant: Grant) {
        const gate = this.modules.forUser(grant.userId);
        if (this.broken) throw failure();
        // Older records without a certificate revision also lack a verified expiry bound.
        if (this.closed || grant.policyRevision !== 1 || grant.revokedAt !== undefined || grant.expiresAt <= Date.now()
            || grant.certificateRevision !== this.certificateRevision(grant.fingerprint)
            || grant.revision !== gate.revision() || !gate.allows('mcp.use')) throw denied();
    }

    private root(grant: Grant): Grant {
        if (!grant.parentId) return grant;
        const parent = this.grants.find(g => g.id === grant.parentId);
        if (!parent || parent.parentId || parent.userId !== grant.userId || parent.fingerprint !== grant.fingerprint
            || parent.sessionId !== grant.sessionId || parent.branch !== grant.branch
            || (parent.instanceKey && parent.instanceKey !== grant.instanceKey)
            || (grant.scopes.includes('files.read') && parent.filesRevision!==grant.filesRevision)
            || grant.expiresAt > parent.expiresAt || grant.scopes.some(scope => !parent.scopes.includes(scope))
            || (grant.disclosure === 'sensitive' && parent.disclosure !== 'sensitive')) throw denied();
        this.require(parent);
        return parent;
    }

    private find(userId: string, grantId: string, sessionId: string, branch: string, scope: McpGrantScope) {
        const grant = this.grants.find(item => item.id === grantId && item.userId === userId);
        if (!grant || sessionId !== grant.sessionId || grant.branch !== branch || !grant.scopes.includes(scope)) throw denied();
        this.require(grant);
        this.root(grant);
        return grant;
    }

    requireCurrent(userId: string, grantId: string, sessionId: string, branch: string, scope: McpGrantScope): void {
        this.find(userId, grantId, sessionId, branch, scope);
    }

    async verifyCurrent(userId: string, grantId: string, sessionId: string, branch: string, scope: McpGrantScope) {
        const grant = this.find(userId, grantId, sessionId, branch, scope);
        if (this.enrolled && !await this.enrolled(userId, grant.fingerprint)) throw denied();
        this.requireCurrent(userId, grantId, sessionId, branch, scope);
    }

    async acquire(ctx: McpIdentity, token: string): Promise<McpLease> {
        if (!/^nmg_[a-zA-Z0-9_-]{43}$/.test(token)) throw denied();
        const hash = digest(token);
        const grant = this.grants.find(row => row.userId === ctx.userId && row.fingerprint === ctx.fingerprint && row.tokenHash === hash);
        if (!grant) throw denied();
        this.require(grant);
        const lease = this.lease(grant, ctx);
        try {await lease.verify(); return lease;}
        catch (error) {lease.dispose(); throw error;}
    }

    async verifyRecipient(ctx:McpIdentity,id:string) {
        await this.identity(ctx);
        const record=this.grants.find(row=>row.id===id&&row.userId===ctx.userId&&row.fingerprint===ctx.fingerprint);
        if(!record?.instanceKey||record.disclosure!=='sensitive')throw denied();
        this.require(record);
        this.root(record);
    }

    /** Only authenticated workbench commands may register a proxy. */
    async bind(ctx: McpIdentity, id: string): Promise<McpLease> {
        await this.identity(ctx);
        const record = this.grants.find(g => g.id === id && g.userId === ctx.userId && g.fingerprint === ctx.fingerprint);
        if (!record || record.instanceKey || record.disclosure === 'sensitive') throw denied();
        return this.retain(record);
    }

    private async retain(grant: Grant): Promise<McpLease> {
        const {userId, fingerprint, expiresAt:certificateExpiresAt} = grant;
        const authorize = async () => this.enrolled ? this.enrolled(userId,fingerprint) : false;
        const lease = this.lease(grant,{userId,fingerprint,certificateExpiresAt,authorize});
        try {await lease.verify(); return lease;}
        catch (error) {lease.dispose(); throw error;}
    }

    private lease(record: Grant, ctx: McpIdentity): McpLease {
        this.require(record);
        const budgetId = this.root(record).id, stop = new AbortController();
        this.active.set(stop, record);
        const abort = () => stop.abort(denied());
        const timer = setTimeout(abort, Math.max(0, record.expiresAt - Date.now()));
        timer.unref();
        const unsubscribe = this.modules.forUser(record.userId).subscribe(abort);
        const verify = async () => {
            try {
                await this.identity(ctx);
                if (stop.signal.aborted) throw denied();
                this.require(record);
                this.root(record);
            } catch (error) {abort(); throw error;}
        };
        const dispose = () => {abort(); unsubscribe(); clearTimeout(timer); this.active.delete(stop);};
        const {revision, userId, filesRevision} = record;
        const grant = visible(record, revision, this.certificateRevision(record.fingerprint));
        const retain = async () => {await verify(); return this.retain(record);};
        return {grant: {...grant, userId, revision, filesRevision}, signal: stop.signal, verify, dispose,
            instanceKey: record.instanceKey, budgetId, retain};
    }

    private async prepare(ctx: McpIdentity, command: Command, checkSession: CheckSession) {
        const gate = await this.identity(ctx), revision = gate.revision();
        if (command.action !== 'issue') return {revision};
        if (!gate.allows('mcp.use')) throw denied();
        const filesRevision = await checkSession(command.sessionId, command.branch, command.scopes);
        if (command.scopes.includes('files.read') && !timestamp.safeParse(filesRevision).success) throw denied();
        return {revision, filesRevision};
    }

    async manage(ctx: McpIdentity, input: unknown, checkSession: CheckSession) {
        const command = commandSchema.safeParse(input).data, operationId = randomUUID();
        const log = recorder(this.audit, ctx, operationId, command);
        try {
            if (!command) throw new FSError('EINVAL', 'Invalid MCP grant request');
            const {revision, filesRevision} = await this.prepare(ctx, command, checkSession);
            await log('admit', 'started', undefined, undefined, revision);
            const result = await this.schedule(() => this.run(ctx, command, revision, operationId, filesRevision));
            await log('commit', 'success', 'grant' in result ? result.grant.id : undefined, undefined, revision);
            if (revision !== (await this.identity(ctx)).revision()) throw denied();
            return result;
        } catch (error) {
            const code = error instanceof FSError ? error.code : 'MCP_GRANT_DENIED';
            await log('settle', 'failure', undefined, code).catch(() => {});
            if (error instanceof FSError) throw error;
            throw denied();
        }
    }

    private async run(ctx: McpIdentity, command: Command, revision: number, operationId: string, filesRevision?: number) {
        const gate = await this.identity(ctx);
        if (revision !== gate.revision()) throw denied();
        const own = this.grants.filter(row => row.userId === ctx.userId);
        if (command.action === 'list') return {
            grants: own.map(row => visible(row, revision, this.certificateRevision(row.fingerprint))), canIssue: gate.allows('mcp.use')};
        if (command.action === 'revoke') {
            const grant = own.find(row => row.id === command.id);
            if (!grant) throw denied();
            await this.revoke([grant]);
            return {revoked: true};
        }
        if (!gate.allows('mcp.use')) throw denied();
        return this.issue(ctx, command, revision, command.operationId ?? operationId, filesRevision);
    }

    private async issue(ctx: McpIdentity, input: Issue, revision: number, operationId: string, filesRevision?: number) {
        const now = Date.now(), token = 'nmg_' + randomBytes(32).toString('base64url');
        const current = this.grants.filter(row => row.expiresAt > now);
        const own = current.filter(row => row.userId === ctx.userId);
        if (own.some(row => row.operationId === operationId)) throw new FSError('ECONFLICT', 'MCP grant already issued');
        if (own.length >= 64 || current.length >= 64000) throw new FSError('EBUSY', 'Too many MCP grants');
        const {userId, fingerprint} = ctx, {clientId, sessionId, branch, scopes} = input;
        const expiresAt = Math.min(now + input.ttlSeconds * 1000, ctx.certificateExpiresAt);
        const certificateRevision = this.certificateRevision(fingerprint);
        if (input.disclosure === 'sensitive' && (!input.instanceKey || input.ttlSeconds > 900)) throw denied();
        const grant: Grant = {policyRevision:1, disclosure:input.disclosure ?? 'metadata', instanceKey:input.instanceKey,
            parentId:input.parentId, userId, fingerprint, clientId, sessionId, branch, scopes, revision, filesRevision, id: randomUUID(),
            createdAt: now, expiresAt, certificateRevision, tokenHash: digest(token), operationId};
        this.root(grant);
        await this.persist([...current, grant]);
        this.require(grant);
        return {grant: visible(grant, revision, certificateRevision), token};
    }

    private block(rows: Grant[]) {
        const now = Date.now();
        const ids = new Set(rows.map(row => row.id));
        for (const grant of this.grants)
            if (ids.has(grant.id) || (grant.parentId && ids.has(grant.parentId))) grant.revokedAt ??= now;
        for (const [controller, grant] of this.active) if (grant.revokedAt !== undefined) controller.abort(denied());
    }

    private async revoke(rows: Grant[]) {
        if (!rows.length) return;
        this.block(rows);
        await this.persist(this.grants);
    }

    invalidate(userId: string, fingerprint?: string) {
        const affected = (row: Grant) => row.userId === userId && (!fingerprint || row.fingerprint === fingerprint);
        this.block(this.grants.filter(affected));
        void this.schedule(() => this.revoke(this.grants.filter(affected))).catch(() => {
            this.audit.write({event: 'mcp.grant', operation: 'mcp.grant.invalidate', operationId: randomUUID(), userId,
                result: 'failure', stage: 'persist', code: 'MCP_GRANT_STORE_FAILED'});
        });
    }

    async close() {
        this.closed = true;
        for (const controller of this.active.keys()) controller.abort(denied());
        await this.tail;
    }
}

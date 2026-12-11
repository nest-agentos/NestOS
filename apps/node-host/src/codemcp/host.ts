import {randomUUID} from 'node:crypto';
import {createServer} from 'node:https';
import {join} from 'node:path';
import {z} from 'zod';
import {CODEMCP_SETTINGS, type CodeMcpAuditEvent} from '@nestos/app-contracts';
import type {AuditPort} from '../logging/audit-log';
import type {IncomingMessage, ServerResponse} from '../http/message-types';
import {json, readBytes, readJson} from '../http/http-response';
import {loadConfig, projectId} from './config';
import {CodeMcpError, CodeMcpStore} from './store';
import {callGuest, protocolHeaders} from './tunnel';
import {CodeMcpVmm, type CodeMcpVmmDriver} from './vmm';
import {auditFilter, normalizeIp} from './audit-filter';
import {acquireHostLock} from '../storage/host-lock';

type Config = Awaited<ReturnType<typeof loadConfig>>;
type Event = Omit<CodeMcpAuditEvent, 'sequence' | 'time'>;
type Grant = NonNullable<ReturnType<CodeMcpStore['grant']>>;
const command = z.discriminatedUnion('action', [
    z.strictObject({action: z.literal('feature'), operationId: z.uuid(), expectedRevision: z.number().int().positive(), enabled: z.boolean()}),
    z.strictObject({action: z.literal('bind'), operationId: z.uuid(), projectId, source: projectId, expectedRevision: z.number().int().nonnegative(), enabled: z.boolean()}),
    z.strictObject({action: z.literal('issue'), operationId: z.uuid(), projectId, userId: projectId, expectedRevision: z.number().int().positive(),
        expiresInDays: z.number().int().min(1).max(90).optional()}),
    z.strictObject({action: z.literal('revoke'), operationId: z.uuid(), id: z.uuid()}),
]);
const vmmPath = CODEMCP_SETTINGS + '/vmm';
const vmmCommand = z.strictObject({operationId: z.uuid(), action: z.enum(['start', 'stop', 'restart'])});
const settingPaths = new Set([CODEMCP_SETTINGS, CODEMCP_SETTINGS + '/audit', vmmPath]);
export const isCodeMcpSettings = (path: string) => settingPaths.has(path);
const tools = new Set(['read_file', 'list_directory', 'search_files']);
const methods = new Set(['initialize', 'ping', 'tools/list', 'notifications/initialized', 'notifications/cancelled']);
const maxBody = 1_048_576;

export class CodeMcpHost {
    private inFlight = 0;
    private denials = 0;
    private rejectWindow = 0;
    private requests = 0;
    private rateWindow = 0;
    private readonly origins = new Map<string, number>();
    private readonly server;
    private readonly vmm: CodeMcpVmm;
    constructor(private readonly config: Config, private readonly store: CodeMcpStore, private readonly audit: AuditPort,
        private readonly users: () => Promise<string[]>, driver?: CodeMcpVmmDriver) {
        this.vmm = new CodeMcpVmm(store, audit, config.manageVmm, driver);
        this.server = createServer({cert: config.publicCert, key: config.publicKey, minVersion: 'TLSv1.3', handshakeTimeout: 5000,
            headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 1000, maxHeaderSize: 8192}, (req, res) => void this.public(req, res));
        this.server.maxConnections = 48;
    }
    async start() {
        this.vmm.recover();
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.config.port, this.config.host, () => {this.server.off('error', reject); resolve();});
        });
        this.audit.write({event: 'codemcp.start', operation: 'codemcp.start', stage: 'listen', result: 'success', code: 'OK', durationMs: 0});
    }
    async close() {
        const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
        try {await Promise.all([closed, this.vmm.close()]);}
        finally {this.store.close();}
    }
    async manage(request: IncomingMessage, response: ServerResponse, userId: string, authorize: () => Promise<boolean>) {
        const time = performance.now(), event = eventFor(request);
        event.userId = userId; event.stage = 'manage'; event.operation = 'settings';
        try {
            if (userId !== 'admin' || !await authorize()) throw new CodeMcpError(403, 'ADMIN_REQUIRED');
            const url = new URL(request.url ?? '/', 'https://localhost');
            if (request.method === 'GET') return await this.readSettings(url, response);
            if (request.method !== 'POST') throw new CodeMcpError(405, 'METHOD_DENIED');
            const input = await readJson(request, undefined, 8192);
            if (url.pathname === vmmPath) return await this.controlVmm(input, response, event, time, authorize);
            if (url.pathname !== CODEMCP_SETTINGS) throw new CodeMcpError(405, 'METHOD_DENIED');
            const parsed = command.safeParse(input);
            if (!parsed.success) throw new CodeMcpError(400, 'INVALID_COMMAND');
            event.operation = parsed.data.action; event.requestId = parsed.data.operationId;
            await this.validateCommand(parsed.data);
            if (!await authorize()) throw new CodeMcpError(403, 'ADMIN_REQUIRED');
            json(response, 200, this.store.command(parsed.data, {...event, result: 'success', code: 'OK', durationMs: elapsed(time)}));
        } catch (error) {this.reject(response, event, time, error);}
    }
    private async controlVmm(input: unknown, response: ServerResponse, event: Event, time: number, authorize: () => Promise<boolean>) {
        const parsed = vmmCommand.safeParse(input);
        if (!parsed.success) throw new CodeMcpError(400, 'INVALID_VMM_COMMAND');
        event.operation = 'vmm.' + parsed.data.action;
        event.requestId = parsed.data.operationId;
        const receipt = await this.vmm.submit(parsed.data, {...event, durationMs: elapsed(time)}, authorize);
        json(response, receipt.state === 'running' ? 202 : 200, receipt);
    }
    private async validateCommand(input: z.infer<typeof command>) {
        if (input.action === 'bind' && !this.config.sources.includes(input.source)) throw new CodeMcpError(400, 'SOURCE_NOT_CONFIGURED');
        if (input.action === 'issue' && !(await this.users()).includes(input.userId)) throw new CodeMcpError(400, 'USER_NOT_ACTIVE');
    }
    private async readSettings(url: URL, response: ServerResponse) {
        if (url.pathname === CODEMCP_SETTINGS) {
            const [users, vmm] = await Promise.all([this.users(), this.vmm.view()]);
            return json(response, 200, {endpoint: this.config.endpoint, sources: this.config.sources, users, vmm, feature: this.store.feature(),
                projects: this.store.projects(), credentials: this.store.credentials()});
        }
        if (url.pathname === vmmPath) {
            const id = url.searchParams.get('operationId') ?? undefined;
            if (id !== undefined && !z.uuid().safeParse(id).success) throw new CodeMcpError(400, 'INVALID_OPERATION_ID');
            return json(response, 200, await this.vmm.view(id));
        }
        json(response, 200, this.store.recent(auditFilter(url.searchParams)));
    }
    private async public(request: IncomingMessage, response: ServerResponse) {
        const time = performance.now(), event = eventFor(request);
        response.setHeader('X-Request-ID', event.requestId);
        if (this.inFlight >= 16) return this.reject(response, event, time, new CodeMcpError(429, 'REQUEST_LIMIT'));
        this.inFlight++;
        try {
            this.limit(event.ip);
            const id = route(request, this.config.authority);
            event.projectId = id;
            if (!this.store.feature().enabled) throw new CodeMcpError(503, 'CODEMCP_DISABLED');
            const token = credential(request);
            const grant = this.store.grant(token, id);
            if (!grant || !(await this.users()).includes(grant.userId)) throw new CodeMcpError(401, 'CREDENTIAL_DENIED');
            const body = request.method === 'POST' ? await bodyBytes(request) : Buffer.alloc(0);
            event.operation = protocolOperation(request.method, body);
            event.userId = grant.userId;
            await this.recheckGrant(token, grant);
            this.record({...event, stage: 'admission', result: 'accepted', code: 'OK', durationMs: elapsed(time)});
            event.stage = 'forward';
            await this.forward(request, response, body, grant, event, time, token);
        } catch (error) {this.reject(response, event, time, error);}
        finally {this.inFlight--;}
    }
    private limit(ip: string) {
        const minute = Math.floor(Date.now() / 60_000);
        if (this.rateWindow !== minute) {this.rateWindow = minute; this.origins.clear();}
        const count = this.origins.get(ip) ?? 0;
        if (count >= 120 || this.origins.size >= 1024 && !count) throw new CodeMcpError(429, 'SOURCE_RATE_LIMIT');
        this.origins.set(ip, count + 1);
    }
    private async recheckGrant(token: string, grant: Grant) {
        const active = (await this.users()).includes(grant.userId);
        const current = this.store.grant(token, grant.projectId);
        if (!active || current?.revision !== grant.revision || current.featureRevision !== grant.featureRevision)
            throw new CodeMcpError(401, 'CREDENTIAL_DENIED');
    }
    private async forward(request: IncomingMessage, response: ServerResponse, body: Buffer, grant: Grant, event: Event, time: number, token: string) {
        const headers = {...protocolHeaders(request.headers), 'x-codemcp-source': grant.source, 'x-codemcp-project': grant.projectId,
            'x-codemcp-credential': grant.id, 'x-codemcp-revision': String(grant.revision), 'x-codemcp-feature-revision': String(grant.featureRevision), 'x-request-id': event.requestId};
        const upstream = await callGuest(this.config, request.method!, headers, body).catch(() => {throw new CodeMcpError(503, 'CODEMCP_UNAVAILABLE');});
        const code = upstream.headers['x-codemcp-code'], result = upstream.headers['x-codemcp-result'];
        if (typeof code !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(code) || (result !== 'success' && result !== 'error')) {
            upstream.destroy(); throw new CodeMcpError(502, 'GUEST_RESPONSE_INVALID');
        }
        const bytes = await guestBody(upstream);
        this.record({...event, stage: 'execution', result, code, durationMs: elapsed(time)});
        if (response.destroyed) {
            this.record({...event, stage: 'delivery', result: 'aborted', code: 'CLIENT_DISCONNECTED', durationMs: elapsed(time)});
            return;
        }
        event.stage = 'delivery';
        await this.recheckGrant(token, grant);
        response.writeHead(upstream.statusCode ?? 502, {...protocolHeaders(upstream.headers, true), 'Cache-Control': 'no-store', 'Content-Length': bytes.length});
        response.end(bytes);
    }
    private record(event: Event) {
        try {
            if (++this.requests % 128 === 0) this.store.trim();
            this.store.record(event);
        } catch {throw new CodeMcpError(503, 'AUDIT_UNAVAILABLE');}
        this.audit.write({event: 'codemcp.request', ...event, remoteAddress: event.ip});
    }
    private reject(response: ServerResponse, event: Event, started: number, reason: unknown) {
        const error = reason instanceof CodeMcpError ? reason : new CodeMcpError(500, 'CODEMCP_FAILED');
        const minute = Math.floor(Date.now() / 60_000);
        if (this.rejectWindow !== minute) {this.rejectWindow = minute; this.denials = 0;}
        if (++this.denials <= 120) {
            try {this.record({...event, result: event.stage === 'forward' ? 'unknown' : 'error', code: error.code, durationMs: elapsed(started)});}
            catch {this.audit.write({event: 'codemcp.request', requestId: event.requestId, stage: 'audit', result: 'error', code: 'AUDIT_UNAVAILABLE', durationMs: elapsed(started)});}
        } else if (this.denials === 121) this.audit.write({event: 'codemcp.request', stage: 'audit', result: 'limited', code: 'DENIAL_AUDIT_LIMIT', durationMs: elapsed(started)});
        if (response.destroyed) return;
        if (response.headersSent) return response.destroy();
        if (error.status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
        json(response, error.status, {code: error.code, requestId: event.requestId});
    }
}

export async function startCodeMcp(authDir: string, audit: AuditPort, users: () => Promise<string[]>, configuredPath?: string) {
    const path = process.env.NESTOS_CODEMCP_CONFIG ?? configuredPath;
    if (!path) return undefined;
    const config = await loadConfig(path, authDir);
    const release = await acquireHostLock(join(authDir, 'codemcp-owner'));
    let host: CodeMcpHost | undefined;
    try {
        const running = new CodeMcpHost(config, await CodeMcpStore.open(authDir), audit, users);
        host = running;
        await running.start();
        return {manage: running.manage.bind(running), close: async () => {try {await running.close();} finally {release();}}};
    } catch (error) {
        try {await host?.close();} finally {release();}
        throw error;
    }
}

const elapsed = (time: number) => Math.round(performance.now() - time);
function eventFor(request: IncomingMessage): Event {
    const ip = normalizeIp(request.socket.remoteAddress ?? '');
    return {ip, userId: '', projectId: '', operation: 'mcp', stage: 'authorize', result: '', code: '', durationMs: 0, requestId: randomUUID()};
}
function route(request: IncomingMessage, authority: string) {
    if (request.headers.host !== authority || (request.headers.origin && request.headers.origin !== `https://${authority}`)) throw new CodeMcpError(403, 'ORIGIN_DENIED');
    const match = /^\/mcp\/codemcp\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/.exec(request.url ?? '');
    if (!match) throw new CodeMcpError(404, 'ROUTE_NOT_FOUND');
    if (!request.method || !['GET', 'POST', 'DELETE'].includes(request.method)) throw new CodeMcpError(405, 'METHOD_DENIED');
    return match[1];
}
function credential(request: IncomingMessage) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new CodeMcpError(401, 'CREDENTIAL_REQUIRED');
    return token;
}
async function bodyBytes(request: IncomingMessage) {
    if (Number(request.headers['content-length']) > maxBody) throw new CodeMcpError(413, 'REQUEST_TOO_LARGE');
    if (request.headers['content-type']?.split(';')[0]?.toLowerCase() !== 'application/json') throw new CodeMcpError(415, 'CONTENT_TYPE_DENIED');
    return readBytes(request, undefined, maxBody).catch(error => {throw new CodeMcpError(error?.code === 'EFBIG' ? 413 : 400, 'REQUEST_BODY_FAILED');});
}
async function guestBody(upstream: AsyncIterable<Uint8Array>) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of upstream) {
        bytes += chunk.length;
        if (bytes > 8_388_608) throw new CodeMcpError(502, 'GUEST_RESPONSE_LIMIT');
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, bytes);
}
function protocolOperation(method: string | undefined, body: Buffer) {
    if (method !== 'POST') return method === 'GET' ? 'stream' : 'close';
    try {
        const m = JSON.parse(body.toString('utf8'));
        if (m?.method === 'tools/call') return tools.has(m.params?.name) ? m.params.name as string : 'tool.denied';
        return methods.has(m?.method) ? m.method as string : 'protocol.other';
    } catch {return 'protocol.invalid';}
}

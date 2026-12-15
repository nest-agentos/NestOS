import {lstat, readFile} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import type {TLSSocket} from 'node:tls';
import {FSError} from '@nestos/vfs-core';
import type {LoginCertificateBundle, UserAccountCommand, UserAccountReceipt} from '@nestos/app-contracts/user-permissions';
import {writePrivateJSON} from '../storage/private-json';
import type {UserModulePermissions} from '../storage/user-module-permissions';
import {enrollmentDecision, type CertificateAuth, type CertificateDecision} from './certificates';
import {hashPassword, storedPassword, validPassword} from './password-credentials';

const userId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const target = {userId, expectedRevision: revision};
export const userAccountCommand = z.union([
    z.strictObject({...target, action: z.enum(['add', 'delete', 'enable', 'disable', 'issue'])}),
    z.strictObject({...target, action: z.enum(['rotate', 'enable-certificate', 'disable-certificate', 'revoke']), fingerprint}),
    z.strictObject({...target, action: z.literal('set-password'), password: z.string().max(1024).refine(validPassword)}),
    z.strictObject({...target, action: z.literal('remove-password')}),
]);
const storedCertificate = z.strictObject({userId, state: z.enum(['enabled', 'disabled', 'revoked']), issued: z.boolean(),
    expiresAt: z.iso.datetime().optional(), revocationRevision: revision.optional()});
const catalog = z.strictObject({version: z.literal(1), revision, accounts: z.record(userId, z.enum(['present', 'deleted'])),
    certificates: z.record(fingerprint, storedCertificate), passwords: z.record(userId, storedPassword).optional()});
type Catalog = z.infer<typeof catalog>;
type Enrollment = [string, string];

export class UserAccounts {
    private tail: Promise<unknown> = Promise.resolve();
    private unavailable = false;
    private constructor(private readonly file: string, private state: Catalog, private readonly base: CertificateAuth,
        private readonly modules: UserModulePermissions, private readonly usersDirectory: string, private readonly passwordLogin: boolean, private readonly passwordLoginPort?: number) {}

    static async open(directory: string, base: CertificateAuth, modules: UserModulePermissions, usersDirectory: string, passwordLogin = false, passwordLoginPort?: number) {
        if (!base.enrollments) return undefined;
        const file = path.join(directory, 'accounts.json');
        return new UserAccounts(file, await load(file), base, modules, usersDirectory, passwordLogin, passwordLoginPort);
    }

    async enrolled(): Promise<string[]> {
        this.requireAvailable();
        return this.accountIds(await this.base.enrollments!());
    }

    certificates(): CertificateAuth {
        const decision = (socket: TLSSocket) => enrollmentDecision(socket, fp => this.lookup(fp));
        const identity = async (socket: TLSSocket) => {const match = await decision(socket); return match.code ? undefined : match.userId;};
        return {...this.base, decision, identity, accepts: async socket => Boolean(await identity(socket)),
            users: async () => (await this.enrolled()).filter(id => this.modules.active(id))};
    }

    async overview(currentCertificate: string) {
        this.requireAvailable();
        const base = await this.base.enrollments!(), certificates = this.permissions(base);
        return {revision: this.state.revision, currentCertificate, ...(this.passwordLogin ? {passwordLogin: true, passwordLoginPort: this.passwordLoginPort} : {}), accounts: this.accountIds(base).map(userId => ({
            userId, active: this.modules.active(userId), ...(this.passwordLogin ? {passwordEnabled: Boolean(this.savedPassword(userId))} : {}), certificates: [...certificates].flatMap(([fp, record]) =>
                record.userId === userId && record.state !== 'revoked' ? [{fingerprint: fp, enabled: record.state === 'enabled', expiresAt: record.expiresAt}] : []),
        }))};
    }

    loginPassword(id: string) {
        if (this.unavailable || this.state.accounts[id] === 'deleted' || !this.modules.active(id)) return undefined;
        const password = this.savedPassword(id);
        return password && {...password, epoch: this.modules.passwordSessionEpoch(id)};
    }

    private savedPassword(id: string) {
        const passwords = this.state.passwords;
        return this.passwordLogin && id !== 'admin' && passwords && Object.hasOwn(passwords, id) ? passwords[id] : undefined;
    }

    change(command: UserAccountCommand, current: string, authorize: () => Promise<boolean>): Promise<UserAccountReceipt> {
        const job = this.tail.catch(() => {}).then(async () => {
            const bundle = await this.commit(command, current, authorize);
            return {overview: await this.overview(current), bundle};
        });
        this.tail = job;
        return job;
    }

    async isEnrolled(id: string, fp: string) {
        const decision = await this.lookup(fp);
        const expires = this.state.certificates[fp]?.expiresAt;
        return !decision.code && decision.userId === id && (!expires || Date.parse(expires) > Date.now());
    }

    certificateRevision(fp: string) {
        this.requireAvailable();
        return this.state.certificates[fp]?.revocationRevision ?? 0;
    }

    private async lookup(fp: string): Promise<CertificateDecision> {
        this.requireAvailable();
        const base = await this.base.enrollments!();
        const inherited = base.find(([fingerprint]) => fingerprint === fp)?.[1], saved = this.state.certificates[fp];
        const userId = inherited ?? (saved?.issued ? saved.userId : undefined);
        if (saved?.state === 'revoked') return {userId: userId ?? saved.userId, code: 'CLIENT_CERTIFICATE_REVOKED'};
        if (!userId) return {code: 'CLIENT_CERTIFICATE_NOT_ENROLLED'};
        if (saved && saved.userId !== userId) return {userId, code: 'CLIENT_CERTIFICATE_REVOKED'};
        if (this.state.accounts[userId] === 'deleted') return {userId, code: 'CLIENT_ACCOUNT_DELETED'};
        if (!this.modules.active(userId)) return {userId, code: 'CLIENT_ACCOUNT_DISABLED'};
        return {userId, certificateRevision: this.certificateRevision(fp),
            code: saved?.state === 'disabled' ? 'CLIENT_CERTIFICATE_DISABLED' : undefined};
    }

    private accountIds(base: Enrollment[]) {
        const all = [...base.map(([, user]) => user), ...Object.keys(this.state.accounts)];
        return [...new Set(all)].filter(id => this.state.accounts[id] !== 'deleted').sort();
    }

    private permissions(base: Enrollment[]) {
        const known = new Map(base.map(([fp, userId]) => [fp, {userId, state: 'enabled', issued: false}] as [string, z.infer<typeof storedCertificate>]));
        for (const [fp, saved] of Object.entries(this.state.certificates)) {
            const inherited = known.get(fp);
            if (inherited && inherited.userId !== saved.userId) {known.set(fp, {...inherited, state: 'revoked'}); continue;}
            if (saved.issued || inherited || saved.state === 'revoked') known.set(fp, saved);
        }
        return known;
    }

    private async commit(command: UserAccountCommand, current: string, authorize: () => Promise<boolean>): Promise<LoginCertificateBundle | undefined> {
        this.requireAvailable();
        const {userId, action} = command, base = await this.base.enrollments!();
        if (this.state.revision !== command.expectedRevision) throw new FSError('ECONFLICT', 'Account records changed; reload');
        const exists = this.accountIds(base).includes(userId);
        if (action === 'add' ? exists || this.state.accounts[userId] === 'deleted' : !exists)
            throw new FSError(action === 'add' ? 'ECONFLICT' : 'ENOENT', action === 'add' ? 'Account ID is already in use or retired' : 'Account not found');
        if (action === 'add') await this.requireUnclaimedDirectory(userId);
        if (userId === 'admin' && ['delete', 'disable'].includes(action)) throw new FSError('EACCES', 'The administrator account must remain active');
        if ('fingerprint' in command && command.fingerprint === current && action !== 'enable-certificate')
            throw new FSError('EACCES', 'Use another administrator certificate to change this certificate');
        if (!await authorize()) throw new FSError('EACCES', 'Administrator certificate changed; sign in again');
        const next = structuredClone(this.state);
        next.revision++;
        if (action === 'add' || action === 'delete') next.accounts[userId] = action === 'add' ? 'present' : 'deleted';
        if (action === 'delete' && next.passwords) delete next.passwords[userId];
        if (action === 'enable' || action === 'disable') {
            const {revision: expectedRevision, ...policy} = this.modules.read(userId);
            await this.modules.save({...policy, active: action === 'enable', expectedRevision}, authorize);
            return;
        }
        if (action === 'set-password' || action === 'remove-password') {
            await this.changePassword(next, command, authorize);
            return;
        }
        const bundle = await this.changeCertificate(next, base, command);
        if (!await authorize()) throw new FSError('EACCES', 'Administrator certificate changed before saving');
        await this.persist(next);
        return bundle;
    }

    private async changePassword(next: Catalog, input: Extract<UserAccountCommand, {action: 'set-password' | 'remove-password'}>, authorize: () => Promise<boolean>) {
        if (!this.passwordLogin || input.userId === 'admin') throw new FSError('EACCES', 'Password login is available only to ordinary users');
        next.passwords ??= {};
        if (input.action === 'set-password') {
            next.passwords[input.userId] = await hashPassword(input.password);
            next.accounts[input.userId] = 'present';
        } else delete next.passwords[input.userId];
        if (!await authorize()) throw new FSError('EACCES', 'Administrator certificate changed before saving');
        await this.persist(next);
    }

    private async requireUnclaimedDirectory(id: string) {
        try {await lstat(path.join(this.usersDirectory, id));}
        catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error;}
        throw new FSError('ECONFLICT', 'This account ID already has a user directory');
    }

    private async changeCertificate(next: Catalog, base: Enrollment[], input: UserAccountCommand) {
        if ('fingerprint' in input) {
            const row = this.permissions(base).get(input.fingerprint);
            if (!row || row.userId !== input.userId || row.state === 'revoked') throw new FSError('ENOENT', 'Login certificate not found');
            // Persist the invalidation with the certificate, even if grant cleanup is interrupted.
            next.certificates[input.fingerprint] = input.action === 'enable-certificate' ? {...row, state: 'enabled'} :
                {...row, state: input.action === 'disable-certificate' ? 'disabled' : 'revoked', revocationRevision: next.revision};
        }
        if (input.action !== 'issue' && input.action !== 'rotate') return;
        if (!this.base.issue) throw new FSError('ECAPABILITY', 'Certificate issuance is unavailable');
        const {fingerprint, expiresAt, bundle} = await this.base.issue(input.userId);
        next.accounts[input.userId] = 'present';
        next.certificates[fingerprint] = {userId: input.userId, state: 'enabled', issued: true, expiresAt};
        return bundle;
    }

    private async persist(next: Catalog) {
        try {await writePrivateJSON(this.file, catalog.parse(next));}
        catch (error) {
            try {this.state = await load(this.file);}
            catch {this.unavailable = true;}
            throw Object.assign(new FSError('EIO', 'Account change could not be confirmed; reload', undefined, undefined,
                error instanceof Error ? error : undefined), {outcome: 'unknown'});
        }
        this.state = next;
    }

    private requireAvailable(): void {
        if (this.unavailable) throw new FSError('EIO', 'Account enrollment storage could not be verified');
    }
}

async function load(file: string): Promise<Catalog> {
    try {
        const entry = await lstat(file);
        if (!entry.isFile() || (entry.mode & 0o077)) throw new FSError('EACCES', 'Account enrollment storage must be private');
        return catalog.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {version: 1, revision: 0, accounts: {}, certificates: {}};
        throw error;
    }
}

export {catalog as accountsCatalog};

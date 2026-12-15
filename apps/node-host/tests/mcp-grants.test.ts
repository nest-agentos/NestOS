import {randomUUID, X509Certificate} from 'node:crypto';
import {rootCertificates, type TLSSocket} from 'node:tls';
import {chmod, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {serveMcpGrants} from '../src/http/mcp-grants-api';
import {enrollmentDecision, type CertificateAuth} from '../src/http/certificates';
import {UserAccounts} from '../src/http/user-accounts';
import type {AuditEvent} from '../src/logging/audit-log';
import {UserModulePermissions} from '../src/storage/user-module-permissions';
import {McpGrants, type McpIdentity} from '../src/storage/mcp-grants';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    vi.useRealTimers();
    for (const close of cleanup.splice(0).reverse()) await close();
});

const alice: McpIdentity = {userId: 'alice', fingerprint: 'a'.repeat(64), certificateExpiresAt: Date.now() + 3_600_000,
    authorize: async () => true};
const bob: McpIdentity = {...alice, userId: 'bob', fingerprint: 'b'.repeat(64)};
const input = {action: 'issue', clientId: 'codex-1', branch: 'main', sessionId: 's-1', ttlSeconds: 60, scopes: ['mail.list']};
const session = async () => undefined;
const refused = {code: 'EACCES', remoteCode: 'MCP_GRANT_DENIED'};

async function fixture() {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-grants-'));
    const file = path.join(directory, 'mcp-grants.json');
    const events: AuditEvent[] = [];
    const audit = {write: vi.fn(), close: async () => {}, writeBusiness: vi.fn(async (event: AuditEvent) => {events.push(event);})};
    const permissions = await UserModulePermissions.open(directory, audit);
    const enrolled = vi.fn(async (_userId: string, _fingerprint: string) => true);
    const open = () => McpGrants.open(directory, permissions, audit, enrolled);
    const grants = await open();
    cleanup.push(async () => {await grants.close(); await rm(directory, {recursive: true, force: true});});
    const enable = async (id: string) => {
        const {revision, ...current} = permissions.read(id);
        await permissions.save({...current, expectedRevision: revision, actions: {...current.actions, 'mcp.use': true}}, alice.authorize);
    };
    const issue = async (ctx = alice, args: object = {}) => {
        const result = await grants.manage(ctx, {...input, ...args}, async () => 42);
        if (!('token' in result)) throw Error('Expected an issue response');
        return result;
    };
    return {permissions, grants, directory, file, events, audit, enable, issue, open, enrolled};
}

it('defaults the new permission to denied for ordinary accounts and migrates policy files safely', async () => {
    const f = await fixture();
    expect(f.permissions.read('alice').actions['mcp.use']).toBe(false);
    expect(await f.grants.manage(alice, {action: 'list'}, session)).toEqual({grants: [], canIssue: false});
    await expect(f.issue()).rejects.toMatchObject(refused);
    const old = JSON.parse(JSON.stringify(f.permissions.read('alice')));
    delete old.actions['mcp.use'];
    await writeFile(path.join(f.directory, 'user-modules.json'), JSON.stringify({version: 1, users: [old]}), {mode: 0o600});
    const reopened = await UserModulePermissions.open(f.directory, f.audit);
    expect(reopened.read('alice').actions['mcp.use']).toBe(false);
    await f.enable('alice');
    const {revision, ...policy} = f.permissions.read('alice');
    const maintained = await f.permissions.save({...policy, actions: old.actions, expectedRevision: revision}, alice.authorize);
    expect(maintained.actions['mcp.use']).toBe(true);
});

it('persists only token hashes and binds the grant to owner, certificate, session, branch, scope and mount revision', async () => {
    const f = await fixture();
    await Promise.all([f.enable('alice'), f.enable('bob')]);
    const {token, grant} = await f.issue(alice, {scopes: ['files.read']});
    expect(grant).not.toHaveProperty('filesRevision');
    expect((await stat(f.file)).mode & 0o777).toBe(0o600);
    const list = await f.grants.manage(alice, {action: 'list'}, session);
    expect(JSON.stringify([list, f.events]) + await readFile(f.file, 'utf8')).not.toContain(token);
    expect(JSON.stringify(list)).not.toMatch(/tokenHash|fingerprint/);
    expect(await f.grants.manage(bob, {action: 'list'}, session)).toEqual({grants: [], canIssue: true});
    await expect(f.grants.manage(bob, {action: 'revoke', id: grant.id}, session)).rejects.toMatchObject(refused);
    await f.grants.close();
    const restored = await f.open();
    for (const ctx of [bob, {...bob, fingerprint: alice.fingerprint}, {...alice, fingerprint: bob.fingerprint}])
        await expect(restored.acquire(ctx, token)).rejects.toMatchObject(refused);
    const lease = await restored.acquire(alice, token);
    expect(lease.grant.filesRevision).toBe(42);
    for (const [user, sid, branch] of [['bob', 's-1', 'main'], ['alice', 'other', 'main'], ['alice', 's-1', 'fork']])
        expect(() => restored.requireCurrent(user, grant.id, sid, branch, 'files.read')).toThrow();
    expect(() => restored.requireCurrent('alice', grant.id, 's-1', 'main', 'mail.list')).toThrow();
    f.enrolled.mockResolvedValue(false);
    await expect(restored.verifyCurrent('alice', grant.id, 's-1', 'main', 'files.read')).rejects.toMatchObject(refused);
    expect(f.enrolled).toHaveBeenCalledWith('alice', alice.fingerprint);
    lease.dispose();
    await restored.close();
});

it('denies forged identity and scopes, unbounded duration and stale policy during issuance', async () => {
    const f = await fixture();
    await f.enable('alice');
    for (const change of [{userId: 'bob'}, {scopes: ['system']}, {scopes: []}, {ttlSeconds: 86401}, {ttlSeconds: 0}])
        await expect(f.issue(alice, change)).rejects.toMatchObject({code: 'EINVAL'});
    await expect(f.grants.manage(alice, {...input, scopes: ['files.read']}, session)).rejects.toMatchObject(refused);
    await expect(f.grants.manage(alice, input, async () => {await f.enable('alice'); return undefined;})).rejects.toMatchObject(refused);
    await expect(f.issue({...alice, authorize: async () => false})).rejects.toMatchObject(refused);
    expect(await f.grants.manage(alice, {action: 'list'}, session)).toEqual({grants: [], canIssue: true});
});

it('cancels active leases as authorization, time, enrollment or owner consent changes', async () => {
    const f = await fixture();
    await f.enable('alice');
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
    for (const kind of ['timer', 'module', 'consent', 'certificate']) {
        const {grant, token} = await f.issue();
        const lease = await f.grants.acquire(alice, token);
        await lease.verify();
        if (kind === 'timer') vi.advanceTimersByTime(60000);
        if (kind === 'module') await f.enable('alice');
        if (kind === 'consent') await f.grants.manage(alice, {action: 'revoke', id: grant.id}, session);
        if (kind === 'certificate') f.grants.invalidate('alice', alice.fingerprint);
        expect(lease.signal.aborted).toBe(true);
        await expect(lease.verify()).rejects.toMatchObject(refused);
        await expect(f.grants.acquire(alice, token)).rejects.toMatchObject(refused);
        expect(() => f.grants.requireCurrent('alice', grant.id, 's-1', 'main', 'mail.list')).toThrow();
        lease.dispose();
    }
    await f.grants.close();
    const restored = await f.open();
    const list = await restored.manage(alice, {action: 'list'}, session);
    if (!('grants' in list)) throw Error('Missing grant list');
    expect(list.grants).toHaveLength(3);
    expect(list.grants.every(grant => grant.revokedAt !== undefined)).toBe(true);
    await restored.close();
});

it('rejects duplicate credentials, refuses to issue without durable audit and rejects readable catalog files', async () => {
    const f = await fixture();
    await f.enable('alice');
    f.audit.writeBusiness.mockRejectedValueOnce(Error('no audit'));
    await expect(f.issue()).rejects.toMatchObject({code: 'EIO'});
    await expect(stat(f.file)).rejects.toMatchObject({code: 'ENOENT'});
    const operationId = randomUUID();
    const result = await Promise.allSettled([f.issue(alice, {operationId}), f.issue(alice, {operationId})]);
    expect(result.filter(row => row.status === 'fulfilled')).toHaveLength(1);
    expect(result).toContainEqual(expect.objectContaining({status: 'rejected', reason: expect.objectContaining({code: 'ECONFLICT'})}));
    await chmod(f.file, 0o644);
    await expect(f.open()).rejects.toMatchObject({code: 'EIO'});
});

it('requires same-origin JSON requests from independent authenticated workbench sessions', async () => {
    const f = await fixture(), headers = {host: 'localhost', origin: 'https://localhost', 'content-type': 'application/json'};
    for (const invalid of [{origin: 'null'}, {authorization: 'Bearer token'}, {'sec-fetch-site': 'same-site'}, {'content-type': 'text/plain'}]) {
        const request = {method: 'POST', headers: {...headers, ...invalid}};
        await expect(serveMcpGrants(f.grants, request as never, {} as never, alice, session)).rejects.toThrow();
    }
    const request = {method: 'POST', headers, async *[Symbol.asyncIterator]() {yield Buffer.from('{"action":"list"}');}};
    const response = {writeHead: vi.fn(), end: vi.fn()};
    await serveMcpGrants(f.grants, request as never, response as never, alice, session);
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({'Cache-Control': 'no-store'}));
});

it('limits persisted grants and pending approvals to the imported peer certificate expiry', async () => {
    const f = await fixture();
    await f.enable('alice');
    const cert = new X509Certificate(rootCertificates[0]), expiresAt = Date.parse(cert.validTo);
    const socket = {authorized: true, getPeerCertificate: () => ({raw: cert.raw})} as TLSSocket;
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
    vi.setSystemTime(expiresAt - 5_000);
    const decision = await enrollmentDecision(socket, async () => 'alice');
    expect(decision.certificateExpiresAt).toBe(expiresAt);
    const identity = {...alice, certificateExpiresAt: decision.certificateExpiresAt!, fingerprint: decision.fingerprint!};
    const {token, grant} = await f.issue(identity);
    expect(grant.expiresAt).toBe(expiresAt);
    await f.grants.close();
    const restored = await f.open(), lease = await restored.acquire(identity, token);
    vi.advanceTimersByTime(5_000);
    expect(lease.signal.aborted).toBe(true);
    await expect(restored.verifyCurrent('alice', grant.id, 's-1', 'main', 'mail.list')).rejects.toMatchObject(refused);
    await expect(restored.acquire(identity, token)).rejects.toMatchObject(refused);
    expect(await enrollmentDecision(socket, async () => 'alice')).toMatchObject({code: 'CLIENT_CERTIFICATE_EXPIRED'});
    lease.dispose();
    await restored.close();
});

async function accountHost(f: Awaited<ReturnType<typeof fixture>>) {
    const auth: CertificateAuth = {tls: {}, accepts: async () => true,
        enrollments: async () => [[alice.fingerprint, 'alice'], [bob.fingerprint, 'admin']]};
    const accounts = await UserAccounts.open(f.directory, auth, f.permissions, f.directory);
    if (!accounts) throw Error('Account store unavailable');
    const grants = await McpGrants.open(f.directory, f.permissions, f.audit, (id, fp) => accounts.isEnrolled(id, fp),
        fp => accounts.certificateRevision(fp));
    cleanup.push(() => grants.close());
    const change = async (action: 'disable-certificate' | 'enable-certificate') => {
        const {revision} = await accounts.overview(bob.fingerprint);
        await accounts.change({action, userId: 'alice', fingerprint: alice.fingerprint, expectedRevision: revision},
            bob.fingerprint, alice.authorize);
    };
    return {grants, change};
}

it('never revives grants after disabling and re-enabling a certificate even if grant cleanup is interrupted', async () => {
    const f = await fixture();
    await f.enable('alice');
    const {token, grant} = await f.issue();
    await f.grants.close();
    const before = await accountHost(f);
    const lease = await before.grants.acquire(alice, token);
    // Simulate termination between committing accounts.json and cleaning up the private grants catalog.
    await before.change('disable-certificate');
    await expect(lease.verify()).rejects.toMatchObject(refused);
    expect(lease.signal.aborted).toBe(true);
    lease.dispose();
    await before.grants.close();
    const restarted = await accountHost(f);
    await restarted.change('enable-certificate');
    await restarted.grants.close();
    const {grants} = await accountHost(f);
    await expect(grants.acquire(alice, token)).rejects.toMatchObject(refused);
    await expect(grants.verifyCurrent('alice', grant.id, 's-1', 'main', 'mail.list')).rejects.toMatchObject(refused);
    expect(() => grants.requireCurrent('alice', grant.id, 's-1', 'main', 'mail.list')).toThrow();
    expect(await grants.manage(alice, {action: 'list'}, session)).toMatchObject({grants: [{id: grant.id, invalidated: true}]});
    const next = await grants.manage(alice, input, session);
    if (!('token' in next)) throw Error('Missing fresh token');
    (await grants.acquire(alice, next.token)).dispose();
});

it('fails closed for legacy grants without a verified certificate lifetime', async () => {
    const f = await fixture();
    await f.enable('alice');
    const {token} = await f.issue();
    await f.grants.close();
    const catalog = JSON.parse(await readFile(f.file, 'utf8'));
    delete catalog.grants[0].certificateRevision;
    await writeFile(f.file, JSON.stringify(catalog));
    const restored = await f.open();
    await expect(restored.acquire(alice, token)).rejects.toMatchObject(refused);
    await restored.close();
});

it('attenuates child grants, shares budgets and revokes retained workers across restarts',async()=>{
    const f=await fixture();
    await f.enable('alice');
    const root=await f.issue(alice,{ttlSeconds:300,scopes:['mail.list','mail.read']});
    const parentId=root.grant.id;
    for(const change of [{scopes:['analysis.run']},{branch:'other'},{ttlSeconds:3600},
        {disclosure:'sensitive',instanceKey:'b'.repeat(43)}]){
        await expect(f.issue(alice,{parentId,...change})).rejects.toMatchObject(refused);
    }
    const paired=await f.issue(alice,{ttlSeconds:300,instanceKey:'b'.repeat(43)});
    await expect(f.issue(alice,{parentId:paired.grant.id})).rejects.toMatchObject(refused);
    const child=await f.issue(alice,{parentId});
    const request=await f.grants.acquire(alice,child.token);
    const task=await request.retain();
    request.dispose();
    expect(task.budgetId).toBe(parentId);
    await task.verify();
    await f.grants.manage(alice,{action:'revoke',id:parentId},session);
    expect(task.signal.aborted).toBe(true);
    task.dispose();
    const restored=await f.open();
    await expect(restored.acquire(alice,child.token)).rejects.toMatchObject(refused);
    await restored.close();
});

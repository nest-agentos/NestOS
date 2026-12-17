import {initializeAuthRoot} from '@nestos/node-host/http';
import {afterAll, beforeAll, expect, it, vi} from 'vitest';
import {mkdtemp, mkdir, readFile, writeFile, rm, cp, symlink, stat, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {promisify} from 'node:util';
import {X509Certificate} from 'node:crypto';
import {createCertificates, loadCertificates, startHost, importLegacyUser, createUserCertificate} from '@nestos/node-host/http';
import {openLocalFSBackend} from '@nestos/vfsdriver-local';
import {NodeSqliteSidecarDb} from '@nestos/node-host/storage';
import {openUserApplication} from '../../node-host/src/http/user-application';
import {createNestosAppBusClient, HttpViewClient, overlayAppBusBackend} from '@nestos/app-transport/http';
import {readPageStartup} from '@nestos/app-transport/http/startup';
import {folderBrowserPath, projectConversationsPath} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID, SUPERADMIN_PROJECT_PATH} from '@nestos/app-contracts/superadmin';
import {getLogger, randomUUID} from '@nestos/common';
import type {UserModulePolicy} from '@nestos/app-contracts/user-permissions';
import {managedCellsFixture} from './managed-cells-fixture';
import {authenticatedFetch, listen, close} from './tls-fixture';
import {cellsIdentities} from '../src/client/user-permissions';
import {resolveHttpDirectories} from '@nestos/node-host/runtime';
import {createHttpServer} from '@nestos/node-host/http';
import type {SshVmmTarget} from '../../node-host/src/terminal/ssh-store';

let temp: string, usersDirectory: string, host: Awaited<ReturnType<typeof startHost>>;
let admin: Awaited<ReturnType<typeof authenticatedFetch>>, alice: typeof admin;
const clients: HttpViewClient[] = [];
const sshVmmTargets: Record<string, SshVmmTarget> = {};
const execute = promisify(execFile);
const adminFixtureKey = randomUUID();
const remoteFixtureKey = randomUUID();
const globalFixtureKey = randomUUID();
const personalFixtureKey = randomUUID();
const rotatedFixtureKey = randomUUID();

beforeAll(async () => {
    temp = await mkdtemp(path.join(tmpdir(), 'nestos-users-'));
    usersDirectory = path.join(temp, 'home');
    const certs = path.join(temp, 'certs'), second = path.join(temp, 'alice-certs'), ui = path.join(temp, 'ui');
    await createCertificates(certs, ['127.0.0.1']); await mkdir(second); await mkdir(ui);
    await cp(path.join(certs, 'ca.crt'), path.join(second, 'ca.crt'));
    await execute('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(second, 'client.key'),
        '-out', path.join(second, 'client.csr'), '-subj', '/CN=Alice']);
    await execute('openssl', ['x509', '-req', '-in', path.join(second, 'client.csr'), '-CA', path.join(certs, 'ca.crt'), '-CAkey', path.join(certs, 'ca.key'),
        '-CAcreateserial', '-out', path.join(second, 'client.crt'), '-days', '365', '-extfile', path.join(certs, 'client.ext')]);
    const fingerprint = async (file: string) => new X509Certificate(await readFile(file)).fingerprint256.replaceAll(':', '').toLowerCase();
    const policy = {[await fingerprint(path.join(certs, 'client.crt'))]: {userId: 'admin'}, [await fingerprint(path.join(second, 'client.crt'))]: {userId: 'alice'}};
    await writeFile(path.join(certs, 'clients.json'), JSON.stringify(policy));
    await writeFile(path.join(ui, 'index.html'), '<title>Multi-user</title>');
    admin = await authenticatedFetch(certs); alice = await authenticatedFetch(second);
    await initializeAuthRoot({root:path.join(temp, 'server'), usersDir: usersDirectory});
    host = await startHost({authMode: 'multi-user', root: path.join(temp, 'server'), sidecar: path.join(temp, 'unused-meta'), authDir: path.join(temp, 'unused-auth'),
        usersDir: usersDirectory, staticDir: ui, auditFile: path.join(temp, 'audit.jsonl'), certificates: await loadCertificates(certs),
        sshVmmTargets, port: 0, host: '127.0.0.1', backlog: 32});
}, 30000);
afterAll(async () => {
    for (const client of clients) await client.close();
    admin?.close(); alice?.close(); await host?.close(); await rm(temp, {recursive: true, force: true});
});
const origin = () => `https://127.0.0.1:${(host.server.address() as {port: number}).port}`;
async function view(fetcher: typeof fetch, id = 'same-client') {
    const client = new HttpViewClient(id, origin() + '/api/application', fetcher); clients.push(client);
    return client.start();
}

it('keeps saved prompts within the authenticated user and shares them across that user’s clients', async () => {
    const [first, sameUser, other] = await Promise.all([view(admin.fetcher, 'prompts-a'), view(admin.fetcher, 'prompts-b'), view(alice.fetcher, 'prompts-other')]);
    await first.services.sessionManager.promptHistory!.savePrompt('PRIVATE_SAVED_PROMPT', '00000000-0000-4000-8000-000000000001');
    expect(await sameUser.services.sessionManager.promptHistory!.listSaved()).toContain('PRIVATE_SAVED_PROMPT');
    expect(await other.services.sessionManager.promptHistory!.listSaved()).not.toContain('PRIVATE_SAVED_PROMPT');
    await other.services.sessionManager.promptHistory!.savePrompt('ALICE_SAVED_PROMPT', '00000000-0000-4000-8000-000000000002');
    expect(await first.services.sessionManager.promptHistory!.listSaved()).not.toContain('ALICE_SAVED_PROMPT');
    const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8'); expect(audit).not.toContain('PRIVATE_SAVED_PROMPT');
    const userAudit = await readFile(path.join(temp, 'home', 'admin', '.nestos', 'logs', 'audit.jsonl'), 'utf8');
    expect(userAudit).not.toContain('PRIVATE_SAVED_PROMPT');
});

it('restores discussion groups within the account independently of projects and other accounts', async () => {
    const owner = createNestosAppBusClient({baseUrl: origin(), fetcher: admin.fetcher});
    const sameAccount = createNestosAppBusClient({baseUrl: origin(), fetcher: admin.fetcher});
    const other = createNestosAppBusClient({baseUrl: origin(), fetcher: alice.fetcher});
    const id = 'news-event';
    const group = {name: 'Private discussion template', settings: {rules: 'Check the evidence', maxTurns: 5, tokenBudget: 32_000},
        roles: [{alias: 'cause', instructions: 'Compare causes', target: {kind: 'harness', id: 'private-target'}, modelId: 'private-model'}]};
    const save = {kind: 'save' as const, id, group, revision: 0, operationId: randomUUID()};
    try {
        const saved = await owner.command('discussionGroups.change', save, {operationId: save.operationId});
        expect(saved.status).toBe('succeeded');
        expect((await owner.command('discussionGroups.change', save, {operationId: save.operationId})).status).toBe('succeeded');
        expect(await sameAccount.request('discussionGroups.read', {kind: 'index', operationId: randomUUID()}))
            .toEqual({kind: 'index', groups: [{id, name: group.name}]});
        const first = await sameAccount.request('discussionGroups.read', {kind: 'history', id, version: 0, operationId: randomUUID()});
        expect(first).toMatchObject({entry: {revision: 1, group: {name: group.name}}, previous: null});
        if (first.kind !== 'history') throw new Error('Missing group history');
        expect(first.entry.group?.roles).toEqual([{alias: 'cause', instructions: 'Compare causes'}]);
        expect(await other.request('discussionGroups.read', {kind: 'catalog', operationId: randomUUID()})).toEqual({kind: 'catalog', entries: []});
        const otherGroup = {...save, group: {...group, name: 'Peer discussion template'}, operationId: randomUUID()};
        expect((await other.command('discussionGroups.change', otherGroup, {operationId: otherGroup.operationId})).status).toBe('succeeded');
        const reset = {kind: 'reset' as const, id, revision: 1, operationId: randomUUID()};
        expect((await owner.command('discussionGroups.change', reset, {operationId: reset.operationId})).status).toBe('succeeded');
        expect(await sameAccount.request('discussionGroups.read', {kind: 'catalog', operationId: randomUUID()})).toEqual({kind: 'catalog', entries: []});
        expect(await sameAccount.request('discussionGroups.read', {kind: 'history', id, version: 1, operationId: randomUUID()}))
            .toMatchObject({entry: {revision: 2, group: null}, previous: {name: group.name}});
        const restore = {kind: 'restore' as const, id, revision: 2, version: 1, operationId: randomUUID()};
        expect((await owner.command('discussionGroups.change', restore, {operationId: restore.operationId})).status).toBe('succeeded');
        expect(await other.request('discussionGroups.read', {kind: 'history', id, operationId: randomUUID()}))
            .toMatchObject({entry: {group: {name: otherGroup.group.name}, revision: 1}});
    } finally {await Promise.all([owner.close(), sameAccount.close(), other.close()]);}
});

it('returns persisted diagnostic events only from the authenticated user runtime', async () => {
    const [a, b] = await Promise.all([view(admin.fetcher, 'diagnostic-admin'), view(alice.fetcher, 'diagnostic-alice')]);
    await a.backend.reportClientDiagnostic!({operation: 'diagnostic.test', operationId: 'admin-diagnostic', stage: 'query', code: 'ADMIN_TEST_FAILURE', result: 'failure', durationMs: 1});
    await b.backend.reportClientDiagnostic!({operation: 'diagnostic.test', operationId: 'alice-diagnostic', stage: 'query', code: 'ALICE_TEST_FAILURE', result: 'failure', durationMs: 1});
    const first = await a.backend.diagnostics!.query({search: 'diagnostic.test'}), second = await b.backend.diagnostics!.query({search: 'diagnostic.test'});
    expect(first.events.map(event => event.code)).toEqual(['ADMIN_TEST_FAILURE']);
    expect(second.events.map(event => event.code)).toEqual(['ALICE_TEST_FAILURE']);
    expect(first.persistence).toBe('ready'); expect(second.persistence).toBe('ready');
});
it('routes equal client IDs into separate runtimes and stores complete state inside each home', async () => {
    expect(await (await admin.fetcher(origin() + '/api/identity')).json()).toEqual({userId: 'admin'});
    expect(await (await alice.fetcher(origin() + '/api/identity')).json()).toEqual({userId: 'alice'});
    const [a, b] = await Promise.all([view(admin.fetcher), view(alice.fetcher)]);
    const session = await a.services.projects.sessions.create('admin-private-session', null);
    expect((await a.services.projects.sessions.get(session)).id).toBe(session);
    await expect(b.services.projects.sessions.get(session)).rejects.toThrow();
    const filesA = await a.services.vfs.openFileSystem('/home/admin/notes');
    const filesB = await b.services.vfs.openFileSystem('/home/admin/notes');
    await filesA.driver.createFile({name: 'private.txt', parentPath: '/', content: 'admin-private-content'});
    expect(await filesB.driver.exists('/private.txt')).toBe(false);
    await filesB.driver.createFile({name: 'private.txt', parentPath: '/', content: 'alice-private-content'});
    expect(await readFile(path.join(temp, 'home/admin/notes/private.txt'), 'utf8')).toBe('admin-private-content');
    expect(await readFile(path.join(temp, 'home/alice/notes/private.txt'), 'utf8')).toBe('alice-private-content');
    for (const id of ['admin', 'alice']) {
        expect((await stat(path.join(temp, 'home', id, '.nestos/meta/index.db'))).isFile()).toBe(true);
        expect((await stat(path.join(temp, 'home', id, '.nestos/state/var/lib'))).isDirectory()).toBe(true);
    }
    const home = await b.services.vfs.openFileSystem('/home/admin');
    expect((await home.driver.getChildren('/')).some(node => node.name === '.nestos')).toBe(false);
    await expect(home.driver.readContent('/.nestos/meta/index.db')).rejects.toThrow();
});
it('routes an authenticated home path to the same files and rejects other homes', async () => {
    const [a, b] = await Promise.all([view(admin.fetcher, 'home-admin'), view(alice.fetcher, 'home-alice')]);
    const root = '/home/alice/notes';
    const notes = await b.services.vfs.openFileSystem(root);
    await notes.driver.createFile({name: 'home-alias.txt', parentPath: '/', content: 'alice-home'});
    const old = await b.services.vfs.openFileSystem('/home/admin/notes');
    expect(await old.driver.readContent('/home-alias.txt', {encoding: 'utf-8'})).toBe('alice-home');
    const navigation = await b.backend.navigationView({root, scope: 'notes'});
    expect(navigation.directory.nodes.some(node => node.name === 'home-alias.txt')).toBe(true);
    await expect(a.services.vfs.openFileSystem(root)).rejects.toMatchObject({code: 'EACCES'});
    await expect(b.services.vfs.openFileSystem('/home/bob/notes')).rejects.toMatchObject({code: 'EACCES'});
    await expect(b.services.vfs.openFileSystem('/home/alice/.nestos')).rejects.toMatchObject({code: 'EACCES'});
    await expect(b.backend.navigationView({root: '/home/bob/notes', scope: 'notes'})).rejects.toMatchObject({code: 'EACCES'});
});
it('shares definitions while rejecting non-admin configuration writes and cross-user request pins', async () => {
    const a = await view(admin.fetcher, 'config-admin'), b = await view(alice.fetcher, 'config-alice');
    expect(b.services.agentService.getProviders().map(provider => provider.id)).toEqual(a.services.agentService.getProviders().map(provider => provider.id));
    const provider = a.services.agentService.getProviders()[0];
    const full = await a.services.agentService.getFullProvider(provider.id);
    await a.services.agentService.saveProvider({...full!, apiKey: adminFixtureKey});
    await expect(b.services.agentService.saveProvider({...provider, name: 'forbidden-change'})).rejects.toThrow();
    const response = await alice.fetcher(origin() + '/api/application', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-NestOS-User': 'admin'}, body: '{}'});
    expect(response.status).toBe(403);
    const etc = await b.services.vfs.openFileSystem('/etc');
    await expect(etc.driver.readContent('/llm/.providers/test.json')).rejects.toThrow('administrator');
    const ocr = await b.backend.ocr(); await expect(ocr.prepareConfiguration()).resolves.toBeUndefined();
    const settings = await b.backend.settings([]);
    await expect(settings.readPreference('/llm/.providers/test.json')).rejects.toThrow('administrator');
    const config = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
    expect(config).toContain('user.runtime.ready');
    expect(config).not.toContain('admin-private-content'); expect(config).not.toContain('alice-private-content'); expect(config).not.toContain(adminFixtureKey);
});
it('rejects ordinary users at the VMM inventory and mutation boundary', async () => {
    const endpoint = origin() + '/api/user-permissions/vmms';
    expect((await alice.fetcher(endpoint)).status).toBe(403);
    const response = await alice.fetcher(endpoint, {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'delete', userId:'alice', revision:'a'.repeat(64), operationId:randomUUID()})});
    expect(response.status).toBe(403);
});

it('requires the enrolled administrator to change Cells connections and mounts', async () => {
    const [a, b] = await Promise.all([view(admin.fetcher, 'cells-admin'), view(alice.fetcher, 'cells-alice')]);
    const remote = b.services.projects.remoteMounts!;
    expect(remote.cellsConfigurationReadonly).toBe(true);
    expect(a.services.projects.remoteMounts!.cellsConfigurationReadonly).toBe(false);
    const input = {name: 'Cells', endpoint: 'https://cells.invalid'};
    const secret = remoteFixtureKey;
    const attempts = [
        remote.checkDraft(input, secret),
        remote.saveConnection(input, secret),
        b.services.projects.createRemote('Denied', null, 'missing', '/shared', 'rw'),
        remote.bindProject('local', 'missing', '/shared', 'ro'),
        remote.remountProject('local', 'rw'),
        remote.rebindProject('local', {alias: 'shared', path: '', access: 'rw'}),
    ];
    for (const attempt of await Promise.allSettled(attempts))
        expect(attempt).toMatchObject({status: 'rejected', reason: {code: 'EACCES'}});
    await expect(a.services.projects.remoteMounts!.bindProject('local', 'missing', '/shared', 'ro'))
        .rejects.toMatchObject({code: 'ENOENT'});
    const etc = await b.services.vfs.openFileSystem('/etc');
    await expect(etc.driver.readContent('/fs/catalog.seq')).rejects.toMatchObject({code: 'EACCES'});
    const logs = getLogger().query({modules: ['cells']}).map(entry => entry.data);
    expect(logs).toContainEqual(expect.objectContaining({operation: 'cells.connection.test', code: 'EACCES', stage: 'authorize'}));
    expect(JSON.stringify(logs)).not.toContain(secret);
});
it('keeps personal WebDAV connections available and rejects switching them to Cells', async () => {
    const client = await view(alice.fetcher, 'webdav-alice');
    const remote = client.services.projects.remoteMounts!;
    const input = {protocol: 'webdav' as const, name: 'Private WebDAV', endpoint: 'https://dav.invalid', username: 'alice'};
    const connection = await remote.saveConnection(input, 'WEBDAV_FIXTURE');
    try {
        expect(remote.connections()).toContainEqual(expect.objectContaining({id: connection, protocol: 'webdav'}));
        await expect(remote.saveConnection({...input, protocol: 'cells'}, remoteFixtureKey, connection))
            .rejects.toMatchObject({code: 'EACCES'});
        expect(remote.connection(connection).protocol).toBe('webdav');
    } finally {await remote.removeConnection(connection);}
});
it('maps enrolled users to freshly verified shared or individual Cells principals', async () => {
    const fixture = await cellsIdentityFixture();
    const api = origin() + '/api/user-permissions/cells';
    const save = (body: object, fetcher = admin.fetcher) => fetcher(api, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
    const remote = (await view(admin.fetcher, 'cells-identity-admin')).services.projects.remoteMounts!;
    const shared = await remote.saveConnection({name: 'shared', endpoint: fixture.endpoint}, 'fixture-shared');
    const personal = await remote.saveConnection({name: 'individual', endpoint: fixture.endpoint}, 'fixture-individual');
    try {
        const users = ['admin', 'alice'].map(userId => ({userId, connectionId: shared}));
        const input = {serverId: 'identity-node', mode: 'shared', expectedRevision: 0, users};
        expect((await save(input, alice.fetcher)).status).toBe(403);
        expect(await (await save(input)).json()).toMatchObject({revision: 1, users: [
            {userId: 'admin', principalId: 'svc'}, {userId: 'alice', principalId: 'svc'},
        ]});
        expect((await save(input)).status).toBe(409);
        expect(await (await alice.fetcher(api)).json()).toEqual({account: {id: 'alice', home: '/home/alice', canConfigureCellsMounts: false},
            nodes: [expect.objectContaining({users: [
            {userId: 'alice', principalId: 'svc', authorizationRevision: 'a'.repeat(64)},
        ]})]});
        await assertIndividualMapping(save, fixture, input, personal);
        await vi.waitFor(async () => {
            const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
            expect(audit).toContain('cells.identity.replace');
            expect(audit).not.toContain('fixture-shared');
        });
    } finally {
        await remote.removeConnection(shared);
        await remote.removeConnection(personal);
        await fixture.close();
    }
});

async function cellsIdentityFixture() {
    let changed = false;
    const server = createServer((request, response) => {
        const principalId = request.headers.authorization === 'Bearer fixture-individual' ? 'reviewer' : changed ? 'changed' : 'svc';
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({node: {version: 1, serverId: 'identity-node', fileProtocol: 'fs-agent-http-v1', api: {version: 1},
            httpEndpoint: '/', harness: true, projects: true, authorization: {principalId, anonymous: false, revision: 'a'.repeat(64)}}}));
    });
    return {endpoint: 'http://127.0.0.1:' + await listen(server), change: () => {changed = true;},
        recover: () => {changed = false;}, close: () => close(server)};
}

async function assertIndividualMapping(save: (body: object) => Promise<Response>, fixture: Awaited<ReturnType<typeof cellsIdentityFixture>>,
    shared: {serverId: string; users: Array<{userId: string; connectionId: string}>}, personal: string) {
    const input = {...shared, expectedRevision: 1, mode: 'individual', users: [shared.users[0], {userId: 'alice', connectionId: personal}]};
    fixture.change();
    expect((await save(input)).status).toBe(403);
    fixture.recover();
    expect(await (await save(input)).json()).toMatchObject({revision: 2, users: [
        {userId: 'admin', principalId: 'svc'}, {userId: 'alice', principalId: 'reviewer'},
    ]});
    expect(await (await save({...input, expectedRevision: 2, users: []})).json()).toMatchObject({revision: 3, users: []});
    const file = path.join(temp, 'server', '_meta', 'user-permissions', 'cells-identities.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({nodes: [{serverId: shared.serverId, revision: 3, users: []}]});
}

it('enforces separate Cells project grants for two users sharing a Cells account', async () => {
    const cells = await managedCellsFixture(), peer = await enrollBob();
    const measured = measureCellsRequests(peer.fetcher);
    const bob = new HttpViewClient('managed-cells-bob', origin() + '/api/application', measured.fetcher);
    const remote = (await view(admin.fetcher, 'manage-cells-admin')).services.projects.remoteMounts!;
    const connectionId = await remote.saveConnection({name: 'Managed node', endpoint: cells.endpoint}, 'SHARED_CELLS_TOKEN');
    try {
        const users = ['alice', 'bob'].map(userId => ({userId, connectionId}));
        const mapping = {serverId: 'managed-node', mode: 'shared', expectedRevision: 0, users};
        expect((await writeCellsAccess('', mapping)).status).toBe(200);
        const choices = origin() + '/api/user-permissions/cells/projects?userId=alice&serverId=managed-node';
        expect((await alice.fetcher(choices)).status).toBe(403);
        expect(await (await admin.fetcher(choices)).json()).toEqual([
            {id: 'alice-native', name: 'alice-native', access: 'rw'}, {id: 'bob-native', name: 'bob-native', access: 'rw'},
        ]);
        const aliceGrant = {userId: 'alice', projectId: 'assigned-alice', serverId: mapping.serverId, serverProjectId: 'alice-native', access: 'ro'};
        const bobGrant = {userId: 'bob', projectId: 'assigned-bob', serverId: mapping.serverId, serverProjectId: 'bob-native', access: 'rw'};
        expect((await writeCellsAccess('/projects', aliceGrant, alice.fetcher)).status).toBe(403);
        for (const grant of [aliceGrant, bobGrant]) expect((await writeCellsAccess('/projects', grant)).status).toBe(200);
        await assertAssignedCellsProjects(aliceGrant, bobGrant);
        await assertCellsSidebarIsolation(cells.requests);
        const [a, b] = await Promise.all([view(alice.fetcher, 'managed-cells-alice'), bob.start()]);
        const [aliceFiles, bobFiles] = await measured.read(() => openManagedPair(a, b), () => cells.requests.length);
        await assertManagedPair(a, b, aliceFiles, bobFiles, cells);
        expect((await writeCellsAccess('', {...mapping, expectedRevision: 1, users: users.slice(1)})).status).toBe(200);
        await expect(aliceFiles.fs.driver.readContent('/note.txt')).rejects.toMatchObject({code: 'EACCES'});
        expect((await writeCellsAccess('', {...mapping, expectedRevision: 2})).status).toBe(200);
        await expect(aliceFiles.fs.driver.readContent('/note.txt')).rejects.toMatchObject({code: 'EACCES'});
        expect((await writeCellsAccess('/projects', {userId: 'bob', projectId: 'assigned-bob', access: 'none'})).status).toBe(200);
        expect(await readAssignedCellsProjects('bob')).toEqual([]);
        await expect(b.services.projects.openFiles('/bob-native')).rejects.toMatchObject({code: 'EACCES'});
        await expect(bobFiles.fs.driver.readContent('/note.txt')).rejects.toThrow();
        await assertLocalCellsUnmount(a, b, aliceGrant, cells);
    } finally {
        await bob.close();
        await remote.removeConnection(connectionId);
        await peer.restore();
        await cells.close();
    }
}, 20_000);

async function assertCellsSidebarIsolation(cellsRequests: readonly unknown[]) {
    const before = cellsRequests.length;
    const fetchAdmin: typeof fetch = (url, init) => admin.fetcher(new URL(String(url), origin()), init);
    const sidebar = cellsIdentities(fetchAdmin, false, true).managedProjects!;
    const scopes = await sidebar.scopes();
    const aliceScope = scopes.find(scope => scope.userId === 'alice' && scope.serverId === 'managed-node')!;
    expect(aliceScope).toEqual({userId: 'alice', serverId: 'managed-node', serverName: 'Managed node'});
    expect(await sidebar.projects(aliceScope)).toEqual([{id: 'assigned-alice', name: 'alice-native', serverProjectId: 'alice-native', access: 'ro'}]);
    expect(cellsRequests).toHaveLength(before);
    expect(cellsIdentities(alice.fetcher).managedProjects).toBeUndefined();
    const adminWorkbench = await view(admin.fetcher, 'managed-cells-admin-sidebar');
    expect((await adminWorkbench.services.projects.list()).map(project => project.project.id)).not.toContain('assigned-alice');
    await expect(adminWorkbench.services.projects.openFiles('/alice-native')).rejects.toMatchObject({code: 'ENOENT'});
}

async function assertLocalCellsUnmount(a: Awaited<ReturnType<typeof view>>, b: Awaited<ReturnType<typeof view>>,
    aliceGrant: object, cells: Awaited<ReturnType<typeof managedCellsFixture>>) {
    await expect(b.backend.unmountProject('assigned-alice')).rejects.toMatchObject({code:'ENOENT'});
    await expect(b.services.projects.remoteMounts!.forgetProject('assigned-bob')).rejects.toMatchObject({code:'EACCES'});
    await b.services.projects.remoteMounts!.assertUnmountable('assigned-bob');
    await b.backend.unmountProject('assigned-bob');
    await expect(b.services.projects.get('assigned-bob')).rejects.toMatchObject({code:'ENOENT'});
    expect((await writeCellsAccess('/projects', aliceGrant)).status).toBe(200);
    const before = cells.requests.length;
    await a.backend.unmountProject('assigned-alice');
    await expect(a.services.projects.get('assigned-alice')).rejects.toMatchObject({code:'ENOENT'});
    expect(await readAssignedCellsProjects('alice')).toEqual([]);
    expect(cells.requests.slice(before).map(request => request.path)).not.toContain('/v1/api/projects/forget');
}

async function readAssignedCellsProjects(user: string) {
    const url = origin() + '/api/user-permissions/cells/projects?' + new URLSearchParams({userId:user, serverId:'managed-node', view:'assigned'});
    const response = await admin.fetcher(url);
    expect(response.status).toBe(200);
    return response.json();
}

async function assertAssignedCellsProjects(aliceGrant: {userId: string; projectId: string; serverProjectId: string; access: string}, bobGrant: typeof aliceGrant) {
    const assignments = origin() + '/api/user-permissions/cells/projects?userId=alice&serverId=managed-node&view=assigned';
    expect((await alice.fetcher(assignments)).status).toBe(403);
    const item = (grant: typeof aliceGrant) => ({id:grant.projectId, name:grant.serverProjectId, serverProjectId:grant.serverProjectId, access:grant.access});
    expect(await readAssignedCellsProjects('alice')).toEqual([item(aliceGrant)]);
    expect(await readAssignedCellsProjects('bob')).toEqual([item(bobGrant)]);
    for (const access of ['rw', 'ro']) {
        expect((await writeCellsAccess('/projects', {...aliceGrant, access})).status).toBe(200);
        expect(await readAssignedCellsProjects('alice')).toEqual([item({...aliceGrant, access})]);
    }
}

it('lists and mounts only owned projects on the assigned VMM and retains the admin revocation boundary', async () => {
    const userId = 'vmm-owner';
    const cells = await managedCellsFixture(userId), peer = await enrollBob(userId);
    const administrator = await view(admin.fetcher, 'own-vmm-admin');
    const projects = administrator.services.projects, remote = projects.remoteMounts!;
    const connectionId = await remote.saveConnection({name:'Own project node', endpoint:cells.endpoint}, 'SHARED_CELLS_TOKEN');
    const endpoint = origin() + '/api/user-permissions/cells/projects/own';
    const legacy = await projects.createRemote('Legacy VMM project', null, connectionId, '/docs/alice-native');
    const openFiles = await projects.openFiles(legacy.path);
    expect(await openFiles.fs.driver.readContent('/note.txt')).toBeDefined();
    const serverId = 'managed-node';
    sshVmmTargets[userId] = {vmId:serverId, host:'127.0.0.1', port:22, fingerprint:'SHA256:'+'b'.repeat(43)};
    try {
        const before = cells.requests.length;
        await assertLegacyVmmDenied(projects, legacy.project.id, legacy.path, connectionId);
        await expect(openFiles.fs.driver.readContent('/note.txt')).rejects.toMatchObject({code:'EACCES'});
        expect(cells.requests).toHaveLength(before);
        const existing = await (await admin.fetcher(origin()+'/api/user-permissions/cells')).json();
        const expectedRevision = existing.nodes.find((node: {serverId:string}) => node.serverId === serverId)?.revision ?? 0;
        expect((await writeCellsAccess('', {serverId, expectedRevision, mode:'individual', users:[{userId, connectionId}]})).status).toBe(200);
        await assertOwnVmmProjectIsolation(endpoint, peer.fetcher, userId, serverId);
    } finally {
        delete sshVmmTargets[userId];
        await openFiles.dispose();
        await administrator.backend.unmountProject(legacy.project.id);
        await remote.removeConnection(connectionId);
        await peer.restore();
        await cells.close();
    }
}, 20_000);

async function assertLegacyVmmDenied(projects: Awaited<ReturnType<typeof view>>['services']['projects'], id: string, folder: string, connectionId: string) {
    expect((await projects.list()).map(project => project.project.id)).not.toContain(id);
    expect((await projects.navigation({path:'/'})).projects.map(project => project.project.id)).not.toContain(id);
    await expect(projects.openFiles(folder)).rejects.toMatchObject({code:'ENOENT'});
    await expect(projects.createRemote('Duplicate VMM', null, connectionId, '/docs/alice-native')).rejects.toMatchObject({code:'EACCES'});
    const remote = projects.remoteMounts!;
    await expect(remote.projectHarness(id)).rejects.toMatchObject({code:'ECAPABILITY'});
    await expect(remote.browseDirectories(connectionId, '/')).rejects.toMatchObject({code:'EACCES'});
    await expect(remote.removeConnection(connectionId)).rejects.toMatchObject({code:'EBUSY'});
}

async function assertOwnVmmProjectIsolation(endpoint: string, fetcher: typeof fetch, userId: string, serverId: string) {
    const send = (input: object) => fetcher(endpoint, {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'mount',operationId:randomUUID(),...input})});
    expect((await alice.fetcher(endpoint)).status).toBe(200);
    expect(await (await alice.fetcher(endpoint)).json()).toEqual({projects:[]});
    expect(await (await fetcher(endpoint)).json()).toEqual({serverId,projects:[{id:'alice-native',name:'alice-native',access:'rw',mounted:false}]});
    expect((await send({serverProjectId:'bob-native'})).status).toBe(403);
    expect((await send({serverProjectId:'alice-native',serverId:'other-vmm'})).status).toBe(400);
    const first = await send({serverProjectId:'alice-native'});
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(await (await send({serverProjectId:'alice-native'})).json()).toEqual(receipt);
    const client = new HttpViewClient('own-vmm-user', origin() + '/api/application', fetcher);
    try {
        const own = await client.start();
        const mounted = await own.services.projects.get(receipt.projectId);
        expect(mounted.path).toBe(receipt.path);
        await own.backend.unmountProject(receipt.projectId);
        const next = await (await send({serverProjectId:'alice-native'})).json();
        expect(next.projectId).not.toBe(receipt.projectId);
        expect((await writeCellsAccess('/projects', {userId, projectId:next.projectId, access:'none'})).status).toBe(200);
        await own.backend.unmountProject(next.projectId);
        expect(await (await fetcher(endpoint)).json()).toEqual({serverId,projects:[]});
        expect((await send({serverProjectId:'alice-native'})).status).toBe(403);
    } finally {await client.close();}
}

it('applies a monthly budget to the assigned Harness and interrupts only its managed turn', async () => {
    const cells = await managedCellsFixture('harness-user'), peer = await enrollBob('harness-user');
    sshVmmTargets['harness-user'] = {vmId:'managed-node', host:'127.0.0.1', port:22, fingerprint:'SHA256:' + 'a'.repeat(43)};
    const remote = (await view(admin.fetcher, 'assign-harness-admin')).services.projects.remoteMounts!;
    const connectionId = await remote.saveConnection({name:'Scoped Cells', endpoint:cells.endpoint}, 'SHARED_CELLS_TOKEN');
    try {
        const grant = {userId:'harness-user', projectId:'chosen-harness', serverId:'managed-node', serverProjectId:'alice-native', access:'rw', harnessProfileIds:['codex']};
        const identity = await (await admin.fetcher(origin() + '/api/user-permissions/cells')).json();
        const expectedRevision = identity.nodes.find((node: {serverId:string}) => node.serverId === grant.serverId)?.revision ?? 0;
        const mapping = {serverId:grant.serverId, mode:'individual', expectedRevision, users:[{userId:grant.userId, connectionId}]};
        expect((await writeCellsAccess('', mapping)).status).toBe(200);
        const options = origin() + '/api/user-permissions/cells/projects?' + new URLSearchParams({
            userId:grant.userId,serverId:grant.serverId,serverProjectId:grant.serverProjectId,view:'harnesses',
        });
        expect(await (await admin.fetcher(options)).json()).toEqual({profiles:[{id:'codex',kind:'codex'},{id:'claude',kind:'claude'}]});
        expect((await writeCellsAccess('/projects', {...grant, access:'ro'})).status).toBe(400);
        expect((await writeCellsAccess('/projects', {...grant, harnessProfileIds:['missing']})).status).toBe(403);
        expect((await writeCellsAccess('/projects', grant)).status).toBe(200);
        const client = new HttpViewClient('assigned-harness-user', origin() + '/api/application', peer.fetcher);
        try {await assertManagedHarness(await client.start(), grant, cells, peer.fetcher);}
        finally {await client.close();}
    } finally {
        delete sshVmmTargets['harness-user'];
        await remote.removeConnection(connectionId);
        await peer.restore();
        await cells.close();
    }
}, 30_000);

async function assertManagedHarness(app: Awaited<ReturnType<typeof view>>, grant: {userId:string;projectId:string},
    cells: Awaited<ReturnType<typeof managedCellsFixture>>, fetcher: typeof fetch) {
    const mounts = app.services.projects.remoteMounts!;
    const client = await mounts.projectHarness(grant.projectId);
    try {
        expect((await client.profiles()).profiles.map(profile=>profile.id)).toEqual(['codex']);
        expect((await client.list('codex')).sessions).toEqual([]);
        expect((await client.create('codex', 'alice-native')).session.id).toBe('native-1');
        const before = cells.requests.length;
        await expect(client.list('claude')).rejects.toMatchObject({code:'EACCES'});
        expect(cells.requests).toHaveLength(before);
        await assertHarnessBudget(client, grant.userId, cells, fetcher);
        expect((await writeCellsAccess('/projects', {userId:grant.userId, projectId:grant.projectId, access:'none'})).status).toBe(200);
        await expect(client.list('codex')).rejects.toThrow();
        expect(await readAssignedCellsProjects(grant.userId)).toEqual([]);
    } finally {await client.close();}
}

async function assertHarnessBudget(client: Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof view>>['services']['projects']['remoteMounts']>['projectHarness']>>,
    userId: string, cells: Awaited<ReturnType<typeof managedCellsFixture>>, fetcher: typeof fetch) {
    const api = origin() + '/api/user-permissions/model-budgets';
    const scope = {userId, vmId:'managed-node', harness:'codex'};
    const change = {action:'saveHarness', expectedRevision:0, monthlyUsdMicros:1_000_000, ...scope};
    expect((await changePersonalModel(api, fetcher, change)).status).toBe(403);
    expect((await changePersonalModel(api, admin.fetcher, {...change, vmId:'other-vm'})).status).toBe(403);
    expect((await changePersonalModel(api, admin.fetcher, change)).status).toBe(200);
    cells.active.set('codex', 'turn-1');
    cells.active.set('claude', 'turn-2');
    const period = new Date().toISOString().slice(0, 7);
    const receipt = {action:'settleHarness', receiptId:'invoice-test', period, actualUsdMicros:1_000_000, ...scope};
    const response = await changePersonalModel(api, admin.fetcher, receipt);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({harnesses:[{harness:'codex', settledUsdMicros:1_000_000,
        blockedUntil:expect.any(String)}, {harness:'claude', blockedUntil:null}, {harness:'agy', blockedUntil:null}]});
    await vi.waitFor(() => expect(cells.interrupted).toEqual(['codex']));
    expect(cells.active.get('claude')).toBe('turn-2');
    await expect(client.create('codex', 'alice-native')).rejects.toMatchObject({code:'EACCES'});
    expect((await client.list('codex')).sessions).toEqual([]);
}

function measureCellsRequests(fetcher: typeof fetch) {
    let logical = 0, http = 0;
    const measured: typeof fetch = (input, init) => {
        if (typeof init?.body === 'string' && String(input).endsWith('/api/application')) {
            const body = JSON.parse(init.body) as {calls?: unknown[]};
            logical += body.calls?.length ?? 1;
            http++;
        }
        return fetcher(input, init);
    };
    return {fetcher: measured, async read<T>(action: () => Promise<T>, remote: () => number) {
        const started = performance.now(), baseline = remote(); logical = 0; http = 0;
        const value = await action(), durationMs = Math.round(performance.now() - started);
        expect(durationMs).toBeLessThan(5000); expect(logical).toBeLessThan(30);
        console.info('Managed Cells project opening', {durationMs, logical, http, cellsRequests: remote() - baseline, projects: 2,
            clients: 'ready', projectViews: 'cold', background: 'test host'});
        return value;
    }};
}

async function writeCellsAccess(resource: string, body: object, fetcher = admin.fetcher) {
    return fetcher(origin() + '/api/user-permissions/cells' + resource, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
}

async function enrollBob(userId = 'bob') {
    const certs = path.join(temp, 'certs'), file = path.join(certs, 'clients.json'), saved = await readFile(file, 'utf8');
    const issued = await createUserCertificate(certs, userId), bundle = path.dirname(issued.bundleFile);
    await cp(path.join(certs, 'ca.crt'), path.join(bundle, 'ca.crt'));
    await writeFile(file, JSON.stringify({...JSON.parse(saved), [issued.fingerprint]: {userId}}));
    const auth = await authenticatedFetch(bundle);
    return {fetcher: auth.fetcher, restore: async () => {auth.close(); await writeFile(file, saved);}};
}

async function openManagedPair(a: Awaited<ReturnType<typeof view>>, b: Awaited<ReturnType<typeof view>>) {
    expect((await a.services.projects.list()).map(p => p.project.id)).not.toContain('assigned-bob');
    expect((await b.services.projects.list()).map(p => p.project.id)).not.toContain('assigned-alice');
    expect(a.services.projects.remoteMounts!.connections()).toEqual([]);
    await expect(a.services.projects.openFiles('/bob-native')).rejects.toThrow();
    return Promise.all([a.services.projects.openFiles('/alice-native'), b.services.projects.openFiles('/bob-native')]);
}

async function assertManagedPair(a: Awaited<ReturnType<typeof view>>, b: Awaited<ReturnType<typeof view>>,
    aliceFiles: Awaited<ReturnType<typeof openManagedPair>>[0], bobFiles: Awaited<ReturnType<typeof openManagedPair>>[1],
    cells: Awaited<ReturnType<typeof managedCellsFixture>>) {
    expect(await aliceFiles.fs.driver.readContent('/note.txt', {encoding: 'utf-8'})).toBe('alice-native payload');
    expect(await bobFiles.fs.driver.readContent('/note.txt', {encoding: 'utf-8'})).toBe('bob-native payload');
    await expect(aliceFiles.fs.driver.createDirectory({name: 'blocked', parentPath: '/'})).rejects.toMatchObject({code: 'EROFS'});
    await bobFiles.fs.driver.createDirectory({name: 'allowed', parentPath: '/'});
    await expect(a.services.projects.remoteMounts!.projectHarness('assigned-alice')).rejects.toThrow();
    expect(await b.services.projects.execution?.acquire('assigned-bob', 'unused')).toBeUndefined();
    expect(cells.requests.filter(request => request.path.endsWith('/mutate'))).toEqual([
        expect.objectContaining({project: 'bob-native', readonly: 'false'}),
    ]);
}

it('uses a private personal key and a platform key independently in real model requests', async () => {
    const fixture = await modelCredentialFixture(), peer = await enrollBob('model-owner');
    const ownerClient = new HttpViewClient('personal-model-owner', origin() + '/api/application', peer.fetcher);
    const a = await view(admin.fetcher, 'admin-model-template'), model = 'credential-fixture-model', templateId = 'credential-fixture';
    await a.services.agentService.saveProvider({id: templateId, name: 'Credential fixture', implementation: 'openai-compatible',
        baseURL: fixture.endpoint, apiKey: globalFixtureKey, models: [{id: model, name: 'Fixture'}]});
    try {
        const owner = await ownerClient.start();
        const api = origin() + '/api/user-permissions/models';
        const input = {name: 'Test model', templateId, model, apiKey: personalFixtureKey};
        const created = await changePersonalModel(api, peer.fetcher, {action: 'save', connection: input});
        expect(created.status).toBe(200);
        const grant = await created.json();
        expect(grant).toMatchObject({model, name: 'Test model', ready: true});
        expect(JSON.stringify(grant)).not.toContain(input.apiKey);
        await verifyPersonalModel(owner, api, peer.fetcher, grant.id, templateId);
        await exercisePersonalModel(owner, fixture, grant.id, templateId);
        await applyModelBudget(owner, fixture, templateId, peer.fetcher);
        await applyMonetaryBudget(owner, fixture, templateId, model, peer.fetcher, a);
        await rotateAndRemovePersonalModel(owner, fixture, api, peer.fetcher, grant.id, input);
    } finally {
        await ownerClient.close();
        await a.services.agentService.deleteProvider(templateId);
        await peer.restore(); await fixture.close();
    }
}, 25_000);

async function modelCredentialFixture() {
    const keys: string[] = [];
    let omitUsage = false;
    const server = createServer((request, response) => {
        if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
            response.writeHead(404); response.end(); return;
        }
        const auth = request.headers.authorization ?? '';
        keys.push(auth);
        const content = {['Bearer '+personalFixtureKey]: 'from personal key', ['Bearer '+globalFixtureKey]: 'from platform key',
            ['Bearer '+rotatedFixtureKey]: 'from rotated key'}[auth] ?? 'wrong credential';
        const withUsage = !omitUsage; omitUsage = false;
        const chunk = (delta: unknown, finish_reason: string | null) =>
            `data: ${JSON.stringify({id: 'fixture', choices: [{index: 0, delta, finish_reason}],
                ...(finish_reason && withUsage ? {usage: {prompt_tokens: 35, completion_tokens: 20, total_tokens: 55}} : {})})}\n\n`;
        request.resume();
        response.writeHead(200, {'Content-Type': 'text/event-stream'});
        response.end(chunk({role: 'assistant', content}, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    });
    return {endpoint: 'http://127.0.0.1:' + await listen(server), keys, omitNextUsage: () => {omitUsage = true;}, close: () => close(server)};
}

async function changePersonalModel(api: string, fetcher: typeof fetch, body: object) {
    return fetcher(api, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
}

async function verifyPersonalModel(owner: Awaited<ReturnType<typeof view>>, api: string, ownerFetch: typeof fetch, id: string, template: string) {
    await vi.waitFor(async () => {
        const connections = await owner.services.agentService.getConnections();
        expect(connections).toContainEqual(expect.objectContaining({id, hasApiKey: true,
            metadata: expect.objectContaining({billingScope: 'personal', ownerId: 'model-owner'})}));
        expect(connections).toContainEqual(expect.objectContaining({providerId: template,
            metadata: expect.objectContaining({billingScope: 'global'})}));
    });
    const definition = await owner.services.agentService.getFullProvider(id);
    expect(definition).toMatchObject({id});
    expect(definition).not.toHaveProperty('apiKey');
    expect(await (await alice.fetcher(api)).json()).toMatchObject({ownerId: 'alice', connections: []});
    expect((await changePersonalModel(api, alice.fetcher, {action: 'remove', id})).status).toBe(404);
    expect(await (await ownerFetch(api)).json()).toMatchObject({ownerId: 'model-owner', connections: [expect.objectContaining({id, ready: true})]});
    const file = path.join(usersDirectory, 'model-owner', '.nestos', 'private', 'model-connections.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
}

async function exercisePersonalModel(owner: Awaited<ReturnType<typeof view>>, fixture: Awaited<ReturnType<typeof modelCredentialFixture>>,
    id: string, templateId: string) {
    const sessionId = await owner.backend.createSessionDraft({title: 'Model credentials', inputText: ''});
    const input = {sessionId, prompt: 'Fixture request', source: 'Fixture material', previousDraft: ''};
    const global = (await owner.services.agentService.getConnections()).find(connection => connection.providerId === templateId)!;
    expect(await owner.backend.generateText({...input, operationId: 'personal-fixture', connectionId: id})).toBe('from personal key');
    expect(await owner.backend.generateText({...input, operationId: 'global-fixture', connectionId: global.id})).toBe('from platform key');
    expect(fixture.keys).toEqual(['Bearer '+personalFixtureKey, 'Bearer '+globalFixtureKey]);
    const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
    expect(audit).not.toContain(personalFixtureKey);
}

async function applyModelBudget(owner: Awaited<ReturnType<typeof view>>, fixture: Awaited<ReturnType<typeof modelCredentialFixture>>,
    templateId: string, ownerFetch: typeof fetch) {
    const api = origin() + '/api/user-permissions/model-budgets', userId = 'model-owner';
    const global = (await owner.services.agentService.getConnections()).find(connection => connection.providerId === templateId)!;
    const policy = {action: 'save', userId, expectedRevision: 0, allowedConnectionIds: [global.id], monthlyTokens: 20_000};
    expect((await changePersonalModel(api, ownerFetch, policy)).status).toBe(403);
    expect((await alice.fetcher(api + '?userId=' + userId)).status).toBe(403);
    expect((await changePersonalModel(api, admin.fetcher, policy)).status).toBe(200);
    const sessionId = await owner.backend.createSessionDraft({title: 'Platform quota', inputText: ''});
    const input = {sessionId, connectionId: global.id, prompt: 'Test quota', source: '', previousDraft: ''};
    expect(await owner.backend.generateText({...input, operationId: 'budget-allowed'})).toBe('from platform key');
    expect(await (await ownerFetch(api)).json()).toMatchObject({policy: {userId, settled: 55, remaining: 19945, unknown: 0, reserved: 0}});
    fixture.omitNextUsage();
    expect(await owner.backend.generateText({...input, operationId: 'budget-unresolved'})).toBe('from platform key');
    await reconcileFixtureModelUsage(api, userId);
    expect((await changePersonalModel(api, admin.fetcher, {...policy, expectedRevision: 1, monthlyTokens: 0})).status).toBe(200);
    const count = fixture.keys.length;
    await expect(owner.backend.generateText({...input, operationId: 'budget-exhausted'})).rejects.toThrow();
    expect(fixture.keys).toHaveLength(count);
    expect((await changePersonalModel(api, admin.fetcher, {...policy, expectedRevision: 2, allowedConnectionIds: [], monthlyTokens: 0})).status).toBe(200);
    expect(await owner.services.agentService.getConnection(global.id)).toMatchObject({enabled: false});
    await expect(owner.backend.generateText({...input, operationId: 'budget-disabled'})).rejects.toThrow('TEXT_CONNECTION_DISABLED');
    await vi.waitFor(async () => {
        const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
        expect(audit).toContain('MODEL_MONTHLY_QUOTA_EXCEEDED');
    });
}

async function applyMonetaryBudget(owner: Awaited<ReturnType<typeof view>>, fixture: Awaited<ReturnType<typeof modelCredentialFixture>>,
    providerId: string, model: string, ownerFetch: typeof fetch, administrator: Awaited<ReturnType<typeof view>>) {
    const api = origin() + '/api/user-permissions/model-budgets', userId = 'model-owner';
    const global = (await owner.services.agentService.getConnections()).find(connection => connection.providerId === providerId)!;
    const policy = {action: 'save', userId, allowedConnectionIds: [global.id], monthlyTokens: null};
    const enabled = await changePersonalModel(api, admin.fetcher, {...policy, expectedRevision: 3, monthlyUsdMicros: 100_000});
    expect(enabled.status).toBe(200);
    const sessionId = await owner.backend.createSessionDraft({title: 'Platform cost cap', inputText: ''});
    const input = {sessionId, connectionId: global.id, prompt: 'Test quota', source: '', previousDraft: ''};
    const count = fixture.keys.length;
    await expect(owner.backend.generateText({...input, operationId: 'cost-unpriced'})).rejects.toThrow();
    expect(fixture.keys).toHaveLength(count);
    const savedRates = administrator.services.agentService.getPricingConfig();
    try {
        await administrator.services.agentService.writePricing({model_pricing: [...savedRates.model_pricing,
            {id: model, providers: {[providerId]: [model]}, price: [1.25, 4, 0, 0]}]});
        expect(await owner.backend.generateText({...input, operationId: 'cost-allowed'})).toBe('from platform key');
        expect(await (await ownerFetch(api)).json()).toMatchObject({policy: {monthlyUsdMicros: 100_000,
            usdMicros: {settled: 124, reserved: 0, unknown: 0, remaining: 99_876}}});
    } finally {await administrator.services.agentService.writePricing(savedRates);}
    const exhausted = await changePersonalModel(api, admin.fetcher, {...policy, expectedRevision: 4, monthlyUsdMicros: 0});
    expect(exhausted.status).toBe(200);
    expect((await (await ownerFetch(api)).json()).policy.usdMicros.remaining).toBe(0);
    await expect(owner.backend.generateText({...input, operationId: 'cost-exhausted'})).rejects.toThrow();
    expect(fixture.keys).toHaveLength(count + 1);
}

async function reconcileFixtureModelUsage(api: string, userId: string) {
    const snapshot = await (await admin.fetcher(api + '?userId=' + userId)).json();
    expect(snapshot.policy).toMatchObject({userId, settled: 55, unknown: expect.any(Number), reserved: 0,
        unresolved: [expect.objectContaining({requestId: expect.stringMatching(/^\[/), reserved: expect.any(Number)})]});
    expect(snapshot.policy.unknown).toBeGreaterThan(0);
    const command = {action: 'reconcile', userId, requestId: snapshot.policy.unresolved[0].requestId, actualTokens: 12};
    const result = await changePersonalModel(api, admin.fetcher, command);
    expect(await result.json()).toMatchObject({settled: 67, unknown: 0, reserved: 0, unresolved: []});
}

async function rotateAndRemovePersonalModel(owner: Awaited<ReturnType<typeof view>>, fixture: Awaited<ReturnType<typeof modelCredentialFixture>>,
    api: string, fetcher: typeof fetch, id: string, connection: {name: string; templateId: string; model: string}) {
    const rotated = await changePersonalModel(api, fetcher, {action: 'save', connection: {...connection, id, apiKey: rotatedFixtureKey}});
    expect(await rotated.json()).toMatchObject({id, ready: true});
    const sessionId = await owner.backend.createSessionDraft({title: 'Rotated key', inputText: ''});
    const request = {sessionId, connectionId: id, prompt: 'Fixture request', source: '', previousDraft: ''};
    expect(await owner.backend.generateText({...request, operationId: 'rotated-key'})).toBe('from rotated key');
    const modules = origin() + '/api/user-permissions/modules', policy = await readModulePolicy(modules, 'model-owner');
    expect((await saveModulePolicy(modules, policy, {actions: {...policy.actions, 'models.use': false}})).status).toBe(200);
    await expect(owner.backend.generateText({...request, operationId: 'module-model-disabled'})).rejects.toThrow();
    const modelDisabled = await readModulePolicy(modules, 'model-owner');
    expect((await saveModulePolicy(modules, modelDisabled, {actions: {...policy.actions, 'agents.execute': false}})).status).toBe(200);
    await expect(owner.backend.generateText({...request, operationId: 'module-agent-disabled'})).rejects.toThrow();
    expect((await saveModulePolicy(modules, await readModulePolicy(modules, 'model-owner'), {actions: policy.actions})).status).toBe(200);
    expect((await changePersonalModel(api, fetcher, {action: 'remove', id})).status).toBe(200);
    await expect(owner.backend.generateText({...request, operationId: 'removed-key'})).rejects.toMatchObject({code: 'TEXT_MODEL_UNAVAILABLE'});
    expect(fixture.keys).toEqual(['Bearer '+personalFixtureKey, 'Bearer '+globalFixtureKey, 'Bearer '+globalFixtureKey, 'Bearer '+globalFixtureKey, 'Bearer '+globalFixtureKey, 'Bearer '+rotatedFixtureKey]);
}

it('applies module permissions to existing RPC capabilities and closes a disabled account runtime', async () => {
    const peer = await enrollBob('restricted-user');
    const client = new HttpViewClient('restricted-user', origin() + '/api/application', peer.fetcher);
    const api = origin() + '/api/user-permissions/modules', userId = 'restricted-user';
    try {
        const app = await client.start(), ssh = app.backend.remoteTerminals!;
        expect(await ssh.listConnections()).toEqual([]);
        const initial = await readModulePolicy(api, userId);
        expect((await saveModulePolicy(api, initial, {active: false}, peer.fetcher)).status).toBe(403);
        expect((await peer.fetcher(api + '?userId=alice')).status).toBe(403);
        const actions = {...initial.actions, 'ssh.view': false, 'ssh.configure': false, 'ssh.execute': false, 'flows.execute': false};
        expect((await saveModulePolicy(api, initial, {actions})).status).toBe(200);
        expect((await saveModulePolicy(api, initial, {actions})).status).toBe(409);
        await expect(ssh.listConnections()).rejects.toMatchObject({code: 'EACCES'});
        await expect(ssh.saveConnection({name: 'Forbidden', host: '127.0.0.1', port: 22, username: 'alice'})).rejects.toMatchObject({code: 'EACCES'});
        await assertFlowModuleAdmission(app);
        const denied = await readModulePolicy(api, userId);
        expect((await saveModulePolicy(api, denied, {active: false})).status).toBe(200);
        await expect(peer.fetcher(origin() + '/api/identity')).rejects.toThrow();
        expect((await readModulePolicy(api, userId)).active).toBe(false);
        const disabled = await readModulePolicy(api, userId);
        expect((await saveModulePolicy(api, disabled, {active: true, actions: initial.actions})).status).toBe(200);
        expect(await (await peer.fetcher(origin() + '/api/identity')).json()).toEqual({userId});
    } finally {
        await client.close().catch(() => {});
        await peer.restore();
    }
}, 20_000);

it('revokes swarm access without preventing local session creation', async () => {
    const peer = await enrollBob('swarm-test');
    const client = new HttpViewClient('swarm-before', origin() + '/api/application', peer.fetcher);
    const fresh = new HttpViewClient('swarm-after', origin() + '/api/application', peer.fetcher);
    const api = origin() + '/api/user-permissions/modules';
    try {
        const {backend, services} = await client.start();
        const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: peer.fetcher});
        const exposed = overlayAppBusBackend(backend, bus);
        const projectId = (await services.projects.personal()).project.id;
        expect(await exposed.listRooms!(projectId)).toEqual([]);
        const policy = await readModulePolicy(api, 'swarm-test');
        expect((await saveModulePolicy(api, policy, {actions: {...policy.actions, 'swarms.use': false}})).status).toBe(200);
        await expect(exposed.listRooms!(projectId)).rejects.toThrow(/swarms.use|access|permission/i);
        const updated = await fresh.start();
        expect(overlayAppBusBackend(updated.backend, bus).listRooms).toBeUndefined();
        expect(await updated.backend.createSessionDraft({title:'Local conversation with swarms disabled', inputText:''})).toBeTruthy();
    } finally {
        await Promise.allSettled([client.close(), fresh.close()]);
        await peer.restore();
    }
}, 20_000);

async function readModulePolicy(api: string, userId: string): Promise<UserModulePolicy> {
    return (await (await admin.fetcher(api + '?userId=' + userId)).json()).policy as UserModulePolicy;
}

function saveModulePolicy(api: string, policy: UserModulePolicy, patch: Partial<Pick<UserModulePolicy, 'active' | 'actions' | 'allowedToolIds'>>,
    fetcher = admin.fetcher) {
    const {revision, ...previous} = policy;
    return changePersonalModel(api, fetcher, {...previous, ...patch, expectedRevision: revision});
}

async function assertFlowModuleAdmission(app: Awaited<ReturnType<typeof view>>) {
    const sessionId = await app.backend.createSessionDraft({title: 'Flow access', inputText: ''});
    await expect(app.services.commandBus.execute('dag.run.start', {sessionId, flow: {id: 'fixture'}}))
        .rejects.toThrow(/flows.execute|permission/i);
}

it('rejects invalid mappings and symbolic-link user homes', async () => {
    const file = path.join(temp, 'certs/clients.json'), saved = await readFile(file, 'utf8');
    const fingerprint = Object.keys(JSON.parse(saved))[0];
    await writeFile(file, JSON.stringify({[fingerprint]: {userId: '../escape'}}));
    await expect(loadCertificates(path.join(temp, 'certs'))).rejects.toThrow('valid userId');
    await writeFile(file, saved);
    const outside = path.join(temp, 'outside'); await mkdir(outside);
    await symlink(outside, path.join(temp, 'home', 'mallory'));
    const events: Array<{event: string; stage?: string; code?: string}> = [];
    await expect(openUserApplication({usersDir: path.join(temp, 'home')} as never, 'mallory',
        {write: event => events.push(event), close: async () => {}})).rejects.toThrow('real directories');
    expect(events).toContainEqual(expect.objectContaining({event: 'user.runtime.failed', stage: 'paths', code: 'EACCES'}));
});

it('lets another enrolled device enter the same user data without copying a profile', async () => {
    const file = path.join(temp, 'certs/clients.json'), saved = await readFile(file, 'utf8');
    const policy = JSON.parse(saved) as Record<string, {userId: string}>;
    const fingerprint = Object.keys(policy).find(key => policy[key].userId === 'alice')!;
    policy[fingerprint] = {userId: 'admin'}; await writeFile(file, JSON.stringify(policy));
    try {
        const root = await view(alice.fetcher, 'same-user-device');
        const notes = await root.services.vfs.openFileSystem('/home/admin/notes');
        expect(await notes.driver.readContent('/private.txt', {encoding: 'utf-8'})).toBe('admin-private-content');
        await clients.at(-1)!.close();
    } finally {await writeFile(file, saved);}
});

it('authenticates JSON certificate mappings and revokes them without falling back to clients.json', async () => {
    const certs = path.join(temp, 'certs'), policy = JSON.parse(await readFile(path.join(certs, 'clients.json'), 'utf8')) as Record<string, {userId: string}>;
    const fingerprint = Object.keys(policy).find(key => policy[key].userId === 'alice')!;
    policy[fingerprint] = {userId: 'li'};
    const config = path.join(temp, 'json-config'); await mkdir(config);
    await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {usersDir: './data/home', mtls: {clients: policy}}}));
    const settings = await resolveHttpDirectories(config, temp), certificates = await loadCertificates(certs, settings.certificateClients);
    const server = createHttpServer({certificates, multiUser: true, staticDir: path.join(temp, 'ui'), audit: {write() {}, close: async () => {}}});
    const port = await listen(server);
    try {
        expect(await (await alice.fetcher(`https://127.0.0.1:${port}/api/identity`)).json()).toEqual({userId: 'li'});
        const reduced = Object.fromEntries(Object.entries(policy).filter(([key]) => key !== fingerprint));
        await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {mtls: {clients: reduced}}}));
        await expect(alice.fetcher(`https://127.0.0.1:${port}/api/identity`)).rejects.toThrow();
        await writeFile(path.join(config, 'nestos.json'), '{}');
        await expect(certificates.users!()).rejects.toMatchObject({code: 'CLIENT_POLICY_INVALID'});
    } finally {await close(server);}
});

it('imports legacy documents, SeqFile values and shared configuration without touching the source', async () => {
    const source = path.join(temp, 'legacy'), server = path.join(temp, 'imported-server'), homes = path.join(server, 'home');
    const legacy = await openLocalFSBackend({rootDir: source, sidecarDir: path.join(source, '_meta'), createDb: file => NodeSqliteSidecarDb.open(file)});
    await legacy.mkdir('/home/admin/notes'); await legacy.write('/home/admin/notes/migrate.txt', new TextEncoder().encode('migrate-content'));
    await legacy.mkdir('/var/lib/sessions'); await legacy.write('/var/lib/sessions/history.seq', new Uint8Array());
    await legacy.records.setRecordField('/var/lib/sessions/history.seq', 'round', {text: 'persisted-round'});
    await legacy.mkdir('/etc/llm'); await legacy.write('/etc/llm/systemprompt', new Uint8Array());
    await legacy.records.setRecordField('/etc/llm/systemprompt', 'test-agent', 'persisted-prompt');
    await legacy.close();
    const options = {source, root: server, usersDir: homes, auditFile: path.join(temp, 'import.jsonl')};
    await importLegacyUser(options);
    expect(await readFile(path.join(homes, 'admin/notes/migrate.txt'), 'utf8')).toBe('migrate-content');
    expect(await readFile(path.join(source, 'home/admin/notes/migrate.txt'), 'utf8')).toBe('migrate-content');
    const meta = await NodeSqliteSidecarDb.open(path.join(homes, 'admin/.nestos/meta/index.db'));
    expect(await meta.getRecordField('/var/lib/sessions/history.seq', 'round')).toEqual({text: 'persisted-round'}); await meta.close();
    const shared = await NodeSqliteSidecarDb.open(path.join(server, 'etc/_meta/llm/index.db'));
    expect(await shared.getRecordField('/systemprompt', 'test-agent')).toBe('persisted-prompt'); await shared.close();
    await expect(importLegacyUser(options)).rejects.toThrow('refuses to overwrite');
    await rename(path.join(homes, 'admin'), path.join(homes, 'saved-admin'));
    await expect(importLegacyUser(options)).rejects.toThrow('refuses to overwrite');
});

it('reopens both user runtimes after moving the complete home directory', async () => {
    for (const client of clients.splice(0)) await client.close();
    await host.close();
    const moved = path.join(temp, 'moved-home'); await rename(usersDirectory, moved);
    usersDirectory = moved;
    host = await startHost({authMode: 'multi-user', root: path.join(temp, 'server'), sidecar: path.join(temp, 'unused-meta'), authDir: path.join(temp, 'unused-auth'),
        usersDir: moved, staticDir: path.join(temp, 'ui'), auditFile: path.join(temp, 'audit.jsonl'), certificates: await loadCertificates(path.join(temp, 'certs')),
        sshVmmTargets, port: 0, host: '127.0.0.1', backlog: 32});
    const a = await view(admin.fetcher, 'moved-admin'), b = await view(alice.fetcher, 'moved-alice');
    const read = async (root: typeof a) => (await root.services.vfs.openFileSystem('/home/admin/notes')).driver.readContent('/private.txt', {encoding: 'utf-8'});
    expect(await read(a)).toBe('admin-private-content'); expect(await read(b)).toBe('alice-private-content');
    const providerId = a.services.agentService.getProviders()[0].id;
    expect((await a.services.agentService.getFullProvider(providerId))?.apiKey).toBe(adminFixtureKey);
    expect((await b.services.agentService.getFullProvider(providerId))?.apiKey).toBeUndefined();
    const toolbox = await b.backend.toolboxView();
    expect(toolbox.inventory.providers.get(providerId)?.configured).toBe(true);
    expect((await b.services.projects.sessions.navigation()).sessions.some(session => session.title === 'admin-private-session')).toBe(false);
});

it('isolates SSH connections and exposes host terminals only to the authenticated admin', async () => {
    const {makeKey} = await import('./ssh-tmux-fixture');
    const [a, b] = await Promise.all([view(admin.fetcher, 'ssh-isolation-admin'), view(alice.fetcher, 'ssh-isolation-alice')]);
    expect(a.backend.remoteTerminals?.attachSession).toBeTypeOf('function');
    expect(a.backend.serverTerminals?.attachLocalSession).toBeTypeOf('function');
    expect(a.backend.serverTerminals?.openTerminal).toBeTypeOf('function');
    expect(b.backend.serverTerminals).toBeUndefined();
    const own = a.backend.remoteTerminals!, other = b.backend.remoteTerminals!, {privateKey} = makeKey();
    expect(other.listSessions).toBeUndefined();
    expect(other.attachSession).toBeUndefined();
    const fields = {name: 'Admin remote', host: 'localhost', port: 22, username: 'admin'};
    await expect(own.saveConnection({...fields, privateKey: 'invalid'})).rejects.toThrow('valid unencrypted SSH private key');
    const saved = await own.saveConnection({...fields, privateKey});
    expect(await own.listConnections()).toContainEqual(saved);
    expect(await other.listConnections()).not.toContainEqual(saved);
    expect(saved).not.toHaveProperty('privateKey');
    const denied = await Promise.allSettled([
        other.saveConnection({...fields, id: saved.id, privateKey}),
        other.saveConnection({...fields, credentialId: saved.credentialId}),
        other.deleteConnection(saved.id),
        other.inspectHost(saved.id),
        other.confirmHost(saved.id, {host: fields.host, port: 22, fingerprint: 'SHA256:' + 'a'.repeat(43)}),
        other.openShell(saved.id),
    ]);
    for (const reply of denied) expect(reply).toMatchObject({status: 'rejected', reason: {code: 'EACCES'}});
    const home = await a.services.vfs.openFileSystem('/home/admin');
    await expect(home.driver.readContent('/.nestos/private/ssh-terminal/state.json')).rejects.toThrow();
    const file = path.join(usersDirectory, 'admin/.nestos/private/ssh-terminal/state.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect((await stat(path.join(path.dirname(file), 'credential-' + saved.credentialId))).mode & 0o777).toBe(0o600);
    expect(await readFile(path.join(temp, 'audit.jsonl'), 'utf8')).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    await own.deleteConnection(saved.id);
});

it('limits ordinary SSH users to their assigned VMM endpoint and administrator-pinned host key', async () => {
    const {SshTmuxFixture} = await import('./ssh-tmux-fixture');
    const allowed = new SshTmuxFixture(path.join(temp, 'assigned-vmm')), other = new SshTmuxFixture(path.join(temp, 'other-vmm'));
    const privateKey = allowed.addUser('alice');
    try {
        await Promise.all([allowed.start(), other.start()]);
        const ssh = (await view(alice.fetcher, 'ssh-vmm-allowed')).backend.remoteTerminals!;
        const address = (fixture: typeof allowed) => ({vmId:'alice-vmm', host:'127.0.0.1', port:fixture.port, fingerprint:fixture.hostFingerprint});
        const fields = {host:'127.0.0.1', port:allowed.port, name:'Own VMM', username:'alice', privateKey};
        await expect(ssh.saveConnection(fields)).rejects.toMatchObject({code:'EACCES'});
        sshVmmTargets.alice = address(other);
        const stale = await ssh.saveConnection({...fields, port:other.port});
        sshVmmTargets.alice = address(allowed);
        await expect(ssh.saveConnection({...fields, host:'localhost'})).rejects.toMatchObject({code:'EACCES'});
        await expect(ssh.saveConnection({...fields, port:other.port})).rejects.toMatchObject({code:'EACCES'});
        await assertStaleSshDenied(ssh, stale, other);
        const connection = await ssh.saveConnection(fields);
        const identity = await ssh.inspectHost(connection.id);
        expect(identity.fingerprint).toBe(allowed.hostFingerprint);
        await ssh.confirmHost(connection.id, identity);
        const terminal = await ssh.openShell(connection.id);
        await terminal.dispose();
        await allowed.close();
        await allowed.start(true);
        await expect(ssh.openShell(connection.id)).rejects.toMatchObject({code:'EACCES'});
        await expect(ssh.inspectHost(connection.id)).rejects.toMatchObject({code:'EACCES'});
    } finally {
        delete sshVmmTargets.alice;
        await Promise.all([allowed.close(), other.close()]);
    }
}, 20_000);

async function assertStaleSshDenied(ssh: NonNullable<Awaited<ReturnType<typeof view>>['backend']['remoteTerminals']>,
    stale: {id: string; host: string; port: number}, fixture: {connectionsSeen: number; hostFingerprint: string}) {
    for (const request of [
        () => ssh.inspectHost(stale.id), () => ssh.confirmHost(stale.id, {...stale, fingerprint:fixture.hostFingerprint}),
        () => ssh.openShell(stale.id),
    ]) await expect(request()).rejects.toMatchObject({code:'EACCES'});
    expect(fixture.connectionsSeen).toBe(0);
    await ssh.deleteConnection(stale.id);
}

it('wakes the authenticated terminal view over SSE and reads output by cursor', async () => {
    const http: string[] = [];
    const fetcher: typeof fetch = (url, init) => {
        http.push(new URL(url instanceof Request ? url.url : url).pathname);
        return admin.fetcher(url, init);
    };
    const app = await view(fetcher, 'terminal-output-wakeup');
    const terminal = await app.backend.serverTerminals!.openTerminal();
    try {
        const wake = vi.fn(), stop = await terminal.onOutput!(wake);
        const initial = await terminal.readOutput(0);
        await vi.waitFor(async () => {
            if (initial.output) return;
            expect((await terminal.readOutput(initial.cursor)).output.length).toBeGreaterThan(0);
        });
        const baseline = await terminal.readOutput(initial.cursor);
        wake.mockClear();
        const requests = http.length, started = performance.now();
        await terminal.sendInput("printf 'OUTPUT_%s\\n' WAKEUP_MARKER\r");
        await vi.waitFor(() => expect(wake.mock.calls.map(([, , , chunk]) => chunk ?? '').join(''))
            .toMatch(/[\r\n]OUTPUT_WAKEUP_MARKER\r?\n/), {interval: 5, timeout: 3000});
        const page = await terminal.readOutput(baseline.cursor);
        expect(page.output).toMatch(/[\r\n]OUTPUT_WAKEUP_MARKER\r?\n/);
        const [cursor, ended, startOffset, chunk] = wake.mock.calls.at(-1)!;
        expect(ended).toBe(false);
        expect(cursor).toBe(startOffset + chunk.length);
        expect(http.length - requests).toBe(2);
        console.info('Terminal mTLS input to output', {durationMs: Math.round(performance.now() - started), logicalCalls: 2, httpRequests: 2});
        stop();
    } finally { await terminal.dispose(); }
});

it.skipIf(process.env.NESTOS_TEST_SSH_TMUX !== '1')('resumes admin tmux over SSH and isolates the ordinary user shell', async () => {
    const {SshTmuxFixture, makeKey} = await import('./ssh-tmux-fixture');
    const fixture = new SshTmuxFixture(path.join(temp, 'tmux'));
    const users = ['admin', 'alice'];
    const keys = users.map(user => fixture.addUser(user));
    const attempts: Array<{operation: string; durationMs: number; rpc: number; http: number}> = [];
    const calls: Array<{kind: string; call?: {target: string; method: string}; calls?: unknown[]; clientId: string; version: number}> = [];
    const measured: typeof fetch = (input, init) => {
        if (typeof init?.body === 'string') calls.push(JSON.parse(init.body));
        return admin.fetcher(input, init);
    };
    const measure = async <T>(operation: string, action: () => Promise<T>): Promise<T> => {
        const before = calls.length, start = performance.now(), value = await action();
        const durationMs = Math.round(performance.now() - start), posts = calls.slice(before);
        const rpc = posts.reduce((sum, request) => sum + (request.calls?.length ?? 1), 0);
        attempts.push({operation, durationMs, rpc, http: posts.length});
        expect(durationMs).toBeLessThan(5000);
        expect(rpc).toBeLessThan(30);
        return value;
    };
    try {
        await fixture.start();
        sshVmmTargets.alice = {vmId:'alice-vmm', host:'127.0.0.1', port:fixture.port, fingerprint:fixture.hostFingerprint};
        await Promise.all(users.map(user => fixture.tmux(user, 'new-session', '-d', '-s', 'main')));
        await fixture.tmux('admin', 'new-window', '-d', '-t', 'main', '-n', 'logs');
        const [a, b] = await Promise.all([view(measured, 'ssh-tmux-admin'), view(alice.fetcher, 'ssh-tmux-alice')]);
        const own = a.backend.remoteTerminals!, other = b.backend.remoteTerminals!;
        const fields = {host: '127.0.0.1', port: fixture.port};
        const [first, second] = await Promise.all([
            own.saveConnection({...fields, username: 'admin', name: 'Test admin', privateKey: keys[0], target: 'main'}),
            other.saveConnection({...fields, username: 'alice', name: 'Test alice', privateKey: keys[1]}),
        ]);
        const adminBash = await a.backend.serverTerminals!.openTerminal();
        const hostCall = calls.find(request => request.call?.method === 'openTerminal')!;
        await adminBash.dispose();
        for (const method of ['openTerminal', 'listLocalSessions', 'attachLocalSession']) {
            const denied = await alice.fetcher(origin() + '/api/application', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({kind: 'call', clientId: 'ssh-tmux-alice', version: hostCall.version,
                    call: {target: hostCall.call!.target, method, args: []}}),
            });
            expect(await denied.json()).toMatchObject({error: {message: expect.stringMatching(/Unknown|unavailable|expired/i)}});
        }
        await expect(other.openShell(first.id)).rejects.toMatchObject({code: 'EACCES'});
        expect(await (await view(admin.fetcher, 'ssh-reload-admin')).backend.remoteTerminals!.listConnections()).toContainEqual(first);
        expect(await (await view(alice.fetcher, 'ssh-reload-alice')).backend.remoteTerminals!.listConnections()).toContainEqual(second);
        const beforeAuth = fixture.authRequests;
        await expect(own.attachSession!(first.id)).rejects.toThrow('confirm its fingerprint');
        const fingerprint = await own.inspectHost(first.id);
        await own.confirmHost(first.id, fingerprint);
        expect(fixture.authRequests).toBe(beforeAuth);
        await expect(other.openShell(second.id)).rejects.toThrow('confirm its fingerprint');
        await other.confirmHost(second.id, await other.inspectHost(second.id));
        expect(await measure('listSessions', () => own.listSessions!(first.id))).toEqual(['main']);
        const terminal = await measure('attachSession', () => own.attachSession!(first.id));
        const windows = await measure('listWindows', () => terminal.tmux!.listWindows());
        const logs = windows.find(window => window.name === 'logs')!;
        const original = windows.find(window => window.active)!;
        expect(logs.active).toBe(false);
        await measure('selectWindow', () => terminal.tmux!.selectWindow(logs.id));
        expect(await fixture.tmux('admin', 'display-message', '-p', '-t', 'main:', '#{window_name}')).toBe('logs');
        await terminal.tmux!.selectWindow(original.id);
        await expect((await view(admin.fetcher, 'ssh-other-browser')).backend.remoteTerminals!.attachSession!(second.id, 'main')).rejects.toMatchObject({code: 'EACCES'});
        await measure('readOutput', () => terminal.readOutput(0));
        await terminal.resizeTerminal(117, 33);
        await terminal.sendInput("export NESTOS_TMUX_STATE=PRIVATE_TMUX_MARKER\r");
        const cursor = [...calls].reverse().find(request => request.calls?.some(call => (call as {method?: string}).method === 'readOutput'))!;
        const clientId = 'ssh-tmux-alice';
        for (const method of ['readOutput', 'sendInput', 'resizeTerminal', 'dispose', 'openTerminal']) {
            const call = method === 'readOutput' ? cursor.calls![0] : [...calls].reverse().find(request => request.call?.method === method)?.call
                ?? {target: (cursor.calls![0] as {target: string}).target, method, args: []};
            const replay = await alice.fetcher(origin() + '/api/application', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({kind: 'call', clientId, version: cursor.version, call}),
            });
            expect(await replay.json()).toMatchObject({error: {message: expect.stringMatching(/Unknown|unavailable|expired/i)}});
        }
        const remoteHandle = calls.find(request => request.call?.method === 'attachSession')!.call!.target;
        const bash = await admin.fetcher(origin() + '/api/application', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({kind: 'call', clientId: 'ssh-tmux-admin', version: cursor.version,
                call: {target: remoteHandle, method: 'openTerminal', args: []}}),
        });
        expect(await bash.json()).toMatchObject({error: {remoteCode: 'RPC_METHOD_NOT_EXPOSED'}});
        await vi.waitFor(() => expect(fixture.lastSize).toEqual({cols: 117, rows: 33}));
        await vi.waitFor(async () => expect(await fixture.tmux('admin', 'capture-pane', '-pJ', '-t', 'main')).toContain('PRIVATE_TMUX_MARKER'));
        const paneMode = () => fixture.tmux('admin', 'display-message', '-p', '-t', 'main:', '#{pane_mode}:#{scroll_position}');
        await measure('scrollLive', () => terminal.tmux!.scrollHistory!(4));
        expect(await paneMode()).toBe(':');
        await terminal.sendInput("seq -f 'NESTOS_ROW_%04g' 1 1450\r");
        await vi.waitFor(async () => expect(await fixture.tmux('admin', 'capture-pane', '-p', '-t', 'main:')).toContain('NESTOS_ROW_1450'));
        await expect(measure('captureHistory', () => terminal.tmux!.capturePane!(20)))
            .resolves.toMatchObject({top: 20, truncated: true});
        const recent = await measure('recentPaneHistory', () => terminal.tmux!.readPaneHistory!());
        expect(recent.before).toBeTruthy();
        const older = await measure('olderPaneHistory', () => terminal.tmux!.readPaneHistory!(recent.before));
        expect(older.before).toBeTruthy();
        const oldest = await terminal.tmux!.readPaneHistory!(older.before);
        const rows = (oldest.text + older.text + recent.text).match(/NESTOS_ROW_\d{4}/g);
        expect(rows).toEqual(Array.from({length: 1450}, (_, index) => 'NESTOS_ROW_' + String(index + 1).padStart(4, '0')));
        await measure('scrollOlder', () => terminal.tmux!.scrollHistory!(-8));
        expect(await paneMode()).toBe('copy-mode:8');
        await measure('scrollNewer', () => terminal.tmux!.scrollHistory!(3));
        expect(await paneMode()).toBe('copy-mode:5');
        await measure('returnLive', () => terminal.tmux!.scrollHistory!(0));
        expect(await paneMode()).toBe(':');
        const alternate = () => fixture.tmux('admin', 'display-message', '-p', '-t', 'main:', '#{alternate_on}');
        await terminal.sendInput("printf '\\033[?1049h\\033[H\\033[2JALT_LIVE_FRAME\\n'\r");
        await vi.waitFor(async () => expect(await alternate()).toBe('1'));
        await expect(terminal.tmux!.readPaneHistory!()).resolves.toEqual({text: '', top: 0, truncated: false, alternateScreen: 'application'});
        await expect(terminal.tmux!.readPaneHistory!(recent.before)).rejects.toMatchObject({code: 'ECONFLICT'});
        await terminal.sendInput("printf '\\033[?1049l'\r");
        await vi.waitFor(async () => expect(await alternate()).toBe('0'));
        await fixture.tmux('admin', 'clock-mode', '-t', 'main:');
        await terminal.tmux!.scrollHistory!(-8);
        expect(await paneMode()).toBe('clock-mode:');
        await terminal.sendInput('q');
        await vi.waitFor(async () => expect(await paneMode()).toBe(':'));
        await terminal.dispose();

        const shell = await other.openShell(second.id);
        await shell.inputHistory!.saveInput('echo ALICE_SSH_HISTORY');
        await shell.sendInput("printf 'SSH_%s\\n' SHELL_MARKER\r");
        await vi.waitFor(async () => expect((await shell.readOutput(0)).output).toContain('SSH_SHELL_MARKER'));
        expect(shell.tmux).toBeUndefined();
        expect(await shell.inputHistory!.listInputs()).toEqual(['echo ALICE_SSH_HISTORY']);
        await shell.dispose();
        const adminShell = await own.openShell(first.id);
        expect(await adminShell.inputHistory!.listInputs()).toEqual([]);
        await adminShell.dispose();

        const interrupted = await other.openShell(second.id);
        fixture.disconnect();
        await vi.waitFor(async () => {
            const output = await interrupted.readOutput(0).catch(error => error as Error);
            if (output instanceof Error) expect(output.message).toContain('Reconnect');
            else await expect(interrupted.readOutput(output.cursor)).rejects.toThrow('Reconnect');
        });
        await interrupted.dispose();
        const resumed = await measure('reattachSession', () => own.attachSession!(first.id));
        await resumed.sendInput("printf '%s%s\\n' \"$NESTOS_TMUX_STATE\" _RESUMED\r");
        await vi.waitFor(async () => expect(await fixture.tmux('admin', 'capture-pane', '-pJ', '-t', 'main')).toContain('PRIVATE_TMUX_MARKER_RESUMED'));
        await resumed.dispose();
        const incorrect = await own.saveConnection({...fields, username: 'admin', name: 'Wrong key', privateKey: makeKey().privateKey});
        await expect(own.listSessions!(incorrect.id)).rejects.toThrow('authentication failed');
        fixture.tmuxAvailable = false;
        await expect(own.listSessions!(first.id)).rejects.toThrow('Install tmux');
        fixture.tmuxAvailable = true;
        await expect(own.attachSession!(first.id, 'missing')).rejects.toThrow('session is unavailable');
        fixture.beforeAttach = () => fixture.tmux('admin', 'kill-session', '-t', 'main');
        const raced = await own.attachSession!(first.id);
        await vi.waitFor(async () => {
            const page = await raced.readOutput(0).catch(error => error as Error);
            if (page instanceof Error) expect(page.message).toContain('session is unavailable');
            else await expect(raced.readOutput(page.cursor)).rejects.toThrow('session is unavailable');
        });
        await raced.dispose();
        await expect(own.listSessions!(first.id)).rejects.toThrow('Start a tmux session');
        await fixture.close();
        await fixture.start(true);
        const authBeforeRotation = fixture.authRequests;
        await expect(own.listSessions!(first.id)).rejects.toThrow('host key changed');
        expect(fixture.authRequests).toBe(authBeforeRotation);
        const changed = await own.inspectHost(first.id);
        expect(changed.trustedFingerprint).toBe(fingerprint.fingerprint);
        expect(changed.fingerprint).not.toBe(fingerprint.fingerprint);
        await own.confirmHost(first.id, changed);
        const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
        const diagnostics = getLogger().query({modules: ['remote-terminal']}).map(entry => entry.data);
        for (const code of ['SSH_AUTH_FAILED', 'SSH_NO_TMUX', 'SSH_NO_SESSIONS', 'SSH_TARGET_GONE', 'SSH_CHANGED_HOST'])
            expect(diagnostics).toContainEqual(expect.objectContaining({code, result: 'failure',
                operationId: expect.any(String), stage: expect.any(String), durationMs: expect.any(Number)}));
        for (const marker of ['BEGIN OPENSSH PRIVATE KEY', 'PRIVATE_TMUX_MARKER', 'ALICE_TMUX_MARKER', 'ALICE_SSH_HISTORY']) {
            expect(audit).not.toContain(marker);
            expect(JSON.stringify(diagnostics)).not.toContain(marker);
        }
        console.info('SSH tmux mTLS RPC timings', JSON.stringify(attempts));
    } finally {
        delete sshVmmTargets.alice;
        await fixture.close();
        await Promise.allSettled(users.map(user => fixture.tmux(user, 'kill-server')));
    }
}, 45000);

it('isolates superadmin approvals and audit projections with two certificates and rechecks a live permission change', async () => {
    const [a, b] = await Promise.all([view(admin.fetcher, 'superadmin-admin'), view(alice.fetcher, 'superadmin-alice')]);
    const own = a.backend.superadmin!, other = b.backend.superadmin!;
    const modules = origin() + '/api/user-permissions/modules';
    const initial = await readModulePolicy(modules, 'alice');
    const update = async (view: boolean, operate: boolean) => {
        const policy = await readModulePolicy(modules, 'alice');
        expect((await saveModulePolicy(modules, policy, {actions: {...policy.actions, 'superadmin.view': view, 'superadmin.operate': operate}})).status).toBe(200);
    };
    const marker = 'SUPERADMIN_PRIVATE_APPROVAL_TITLE';
    await expect(other.overview()).rejects.toMatchObject({code: 'EACCES'});
    try {
        await update(true, true);
        const [managed, aliceManaged] = await Promise.all([own.createSessionDraft({title: marker}), other.createSessionDraft()]);
        const projectSession = await a.services.projects.sessions.create('Audit target Session', null);
        const received = vi.fn(), unrelated = vi.fn();
        const stop = own.onChange(received, undefined, managed.sessionId);
        const stopOther = other.onChange(unrelated, undefined, managed.sessionId);
        await Promise.all([stop,stopOther].map(handle=>(handle as {ready?:Promise<void>}).ready));
        const proposal = await own.proposeAction({action: 'session.stop', sessionId: managed.sessionId,
            target: {kind: 'session', scope: 'user:admin', id: projectSession}});
        await vi.waitFor(()=>expect(received).toHaveBeenCalledWith(expect.objectContaining({
            kind:'confirmation',operationId:proposal.operationId,proposal:expect.objectContaining({requestId:proposal.requestId}),
        })),{timeout:4000});
        expect(unrelated.mock.calls.some(([event])=>event.proposal)).toBe(false);
        const catchup=vi.fn();
        const releaseCatchup=own.onChange(catchup,undefined,managed.sessionId,proposal.requestId);
        await vi.waitFor(()=>expect(catchup).toHaveBeenCalledWith(expect.objectContaining({operationId:proposal.operationId})),{timeout:4000});
        expect(received.mock.calls.filter(([e])=>e.proposal)).toHaveLength(1);
        releaseCatchup();stop();stopOther();
        expect((await other.listSessions()).map(row => row.sessionId)).toEqual([aliceManaged.sessionId]);
        const activity = await other.listResources({kind: 'session', activeWithinHours: 24});
        expect(activity.items).toContainEqual(expect.objectContaining({ref: expect.objectContaining({id: aliceManaged.sessionId, scope: 'user:alice'})}));
        expect(activity.items.some(row => row.ref.id === managed.sessionId || row.ref.scope === 'user:admin')).toBe(false);
        expect(await other.getConfirmation(proposal.requestId)).toBeUndefined();
        await expect(other.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest})).rejects.toMatchObject({code: 'ENOENT'});
        const result = await own.confirmAction({requestId: proposal.requestId, expectedDigest: proposal.digest});
        expect(result.status).toBe('succeeded');
        await update(true, false);
        await expect(other.createSessionDraft()).rejects.toMatchObject({code: 'EACCES'});
        await expect(other.deleteSession(aliceManaged.sessionId)).rejects.toMatchObject({code: 'EACCES'});
        await expect(b.services.projects.sessions.rename(aliceManaged.sessionId, 'Forbidden')).rejects.toMatchObject({code: 'EACCES'});
        await expect(b.services.sessionRepository.updateManifest(aliceManaged.sessionId, {title: 'Forbidden'})).rejects.toMatchObject({code: 'EACCES'});
        const changes = vi.fn(), release = await other.onChange(changes);
        await update(false, false);
        await vi.waitFor(() => expect(changes).toHaveBeenCalledWith(expect.objectContaining({kind: 'permissions'})));
        await expect(other.listSessions()).rejects.toMatchObject({code: 'EACCES'});
        await expect(other.listResources({kind: 'session', activeWithinHours: 24})).rejects.toMatchObject({code: 'EACCES'});
        await expect(b.services.sessionRepository.getManifest(aliceManaged.sessionId)).rejects.toMatchObject({code: 'EACCES'});
        await expect(b.backend.sessionResponse(aliceManaged.sessionId)).rejects.toMatchObject({code: 'EACCES'});
        await expect(b.backend.exportSession(aliceManaged.sessionId)).rejects.toMatchObject({code: 'EACCES'});
        await expect(b.backend.sessionTasks(aliceManaged.sessionId)).rejects.toMatchObject({code: 'EACCES'});
        expect((await b.services.sessionRepository.list()).some(row => row.id === aliceManaged.sessionId)).toBe(false);
        expect((await b.services.projects.sessions.navigation()).sessions.some(row => row.id === aliceManaged.sessionId)).toBe(false);
        release();
        const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
        expect(audit).not.toContain(marker);
        const stages = audit.trim().split('\n').map(line => JSON.parse(line))
            .filter(row => row.operationId === proposal.operationId && row.confirmationId === proposal.requestId);
        expect(stages.map(row => row.stage)).toEqual(['preview', 'approve', 'execute', 'commit']);
        expect(stages[2]).toMatchObject({userId: 'admin', initiatorId: 'admin', confirmedBy: 'admin', targetId: projectSession, result: 'succeeded'});
        await update(true, false);
        expect((await other.listResources({kind: 'audit'})).items.some(row => row.metadata?.operationId === proposal.operationId)).toBe(false);
        expect((await own.listResources({kind: 'audit'})).items.filter(row => row.metadata?.operationId === proposal.operationId)).toHaveLength(4);
    } finally {
        const policy = await readModulePolicy(modules, 'alice');
        await saveModulePolicy(modules, policy, {actions: initial.actions});
    }
}, 20000);

it('shows root and its Sessions in the ordinary workbench only with management access', async () => {
    const [allowed, denied] = await Promise.all([view(admin.fetcher, 'root-project-allowed'), view(alice.fetcher, 'root-project-denied')]);
    const port = allowed.backend.superadmin!;
    const root = await allowed.services.projects.get(SUPERADMIN_PROJECT_ID);
    expect(root).toMatchObject({path: SUPERADMIN_PROJECT_PATH, protected: true, project: {id: 'root'}});
    expect((await denied.services.projects.list()).some(project => project.project.id === SUPERADMIN_PROJECT_ID)).toBe(false);
    const session = await port.createSessionDraft({title: 'Root workbench fixture'});
    try {
        const path = folderBrowserPath(root.path);
        const workbench = await allowed.backend.workbenchView();
        if (!workbench.browser.readDirectory) throw new Error('Expected the hosted directory query');
        const directory = await workbench.browser.readDirectory(projectConversationsPath(root.path), {projectId: root.project.id});
        expect(directory.project?.project.id).toBe('root');
        expect(directory.nodes.some(node => node.name === session.sessionId || node.metadata.title === session.title)).toBe(true);
        expect((await allowed.services.projects.navigation({path})).project?.project.id).toBe('root');
        const editor = await allowed.backend.openSessionView(session.sessionId);
        expect(editor.project?.project.id).toBe('root');
        await editor.dispose();
        await expect(denied.backend.openSessionView(session.sessionId)).rejects.toThrow();
    } finally {await port.deleteSession(session.sessionId);}
}, 20000);

it('loads a scoped superadmin startup snapshot and catches changes made before observing it', async () => {
    const scope = {superadmin: {tab: 'sessions' as const}};
    const readPage = async (fetcher: typeof fetch, actorId: string, page = 'superadmin', request: Parameters<typeof readPageStartup>[2] = scope) => {
        const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: async (input, init) => {
            const response = await fetcher(input, init);
            expect(response.headers.get('X-NestOS-Authenticated-User')).toBe(actorId);
            return response;
        }});
        return readPageStartup(bus, page, request, new AbortController().signal).finally(() => bus.close());
    };
    for (const page of ['start', 'emails', 'workbench']) {
        const navigation = {superadminNavigation: true as const};
        const [allowed, hidden] = await Promise.all([readPage(admin.fetcher, 'admin', page, navigation), readPage(alice.fetcher, 'alice', page, navigation)]);
        expect(allowed.superadminNavigation).toEqual({value: true});
        expect(hidden.superadminNavigation).toEqual({value: false});
        expect(allowed.superadmin).toBeUndefined();
        expect(hidden.superadmin).toBeUndefined();
    }
    const denied = await readPage(alice.fetcher, 'alice');
    expect(denied.superadmin).toEqual({code: 'EACCES'});
    const resources = await readPage(admin.fetcher, 'admin', 'superadmin', {superadmin: {tab: 'resources', includeSessionList: false}});
    expect(resources.superadmin?.value).toMatchObject({sessions: [], sessionListDeferred: true});
    const snapshot = (await readPage(admin.fetcher, 'admin')).superadmin?.value;
    expect(snapshot?.capabilities.canOperate).toBe(true);
    expect(snapshot?.resources.items).toEqual([]);
    expect(snapshot?.schedules).toEqual([]);
    const port = (await view(admin.fetcher, 'superadmin-startup-observation')).backend.superadmin!;
    const session = await port.createSessionDraft({title: 'Created between snapshot and subscription'});
    try {
        const changes = vi.fn(), stop = await port.onChange(changes, snapshot!.eventCursor);
        try {
            expect(snapshot!.sessions.some(row => row.sessionId === session.sessionId)).toBe(false);
            await vi.waitFor(() => expect(changes).toHaveBeenCalledWith({kind: 'refresh', revision: expect.any(Number)}));
            expect((await port.overview(scope.superadmin)).sessions).toContainEqual(expect.objectContaining({sessionId: session.sessionId}));
            const archive = {operationId: 'archive-transport-test', sessionIds: [session.sessionId], archived: true};
            expect((await port.setSessionsArchived(archive)).items).toEqual([{sessionId: session.sessionId, status: 'succeeded', archivedAt: expect.any(Number)}]);
            expect((await readPage(admin.fetcher, 'admin')).superadmin?.value?.sessions).toContainEqual(expect.objectContaining({sessionId: session.sessionId, archivedAt: expect.any(Number)}));
            await port.setSessionsArchived({...archive, operationId: 'restore-transport-test', archived: false});
            expect((await port.openSession(session.sessionId)).archivedAt).toBeUndefined();
        } finally {stop();}
    } finally {await port.deleteSession(session.sessionId);}
}, 20000);

it('prepares and activates only the authorized management session in a compact bootstrap', async () => {
    const port = (await view(admin.fetcher, 'management-bootstrap-seed')).backend.superadmin!;
    const session = await port.createSessionDraft({title: 'Management startup fixture'});
    const boot = async (fetcher: typeof fetch, id: string) => {
        const client = new HttpViewClient(id, origin() + '/api/application', fetcher);
        try {
            const root = await client.start({deferEvents: true, initialView: {documents: [],
                managementSession: {sidebar: false}, workbench: {initialSessionId: session.sessionId}}});
            return {overview: root.initialView?.management, initialId: root.initialView?.initial?.sessionId};
        } finally { await client.close(); }
    };
    try {
        const allowed = await boot(admin.fetcher, 'management-bootstrap-allowed');
        expect(allowed.initialId).toBe(session.sessionId);
        expect(allowed.overview?.value).toMatchObject({sessionListDeferred: true, sessions: [{sessionId: session.sessionId}]});
        const denied = await boot(alice.fetcher, 'management-bootstrap-denied');
        expect(denied).toEqual({overview: {code: 'EACCES'}, initialId: undefined});
    } finally { await port.deleteSession(session.sessionId); }
});

it('switches a management editor in one POST and retires its previous capability', async () => {
    const root = await view(admin.fetcher, 'management-switch-seed');
    const port = root.backend.superadmin!;
    const first = await port.createSessionDraft({title: 'Management switch A'});
    const second = await port.createSessionDraft({title: 'Management switch B'});
    const operations: string[] = [];
    const countedFetch: typeof fetch = async (input, init) => {
        if (init?.method === 'POST' && init.body && String(input).endsWith('/api/application')) {
            const body = JSON.parse(String(init.body));
            operations.push(...(body.calls ?? (body.call ? [body.call] : [])).map((call: {method: string}) => call.method));
        }
        return admin.fetcher(input, init);
    };
    const client = new HttpViewClient('management-switch-editor', origin() + '/api/application', countedFetch);
    try {
        const editor = await client.start({deferEvents: true, initialView: {documents: [], managementSession: {sidebar: false},
            workbench: {initialSessionId: first.sessionId}}});
        const previous = editor.initialView!.workbench.initialSession!;
        await expect(previous.close!({sessionId: 'missing-management-session', operationId: 'switch-missing'})).rejects.toMatchObject({code: 'ENOENT'});
        operations.length = 0;
        const opened = await previous.close!({sessionId: second.sessionId, operationId: 'switch-b'});
        expect(operations).toEqual(['close']);
        expect(opened).toMatchObject({initial: {sessionId: second.sessionId, executionTasks: [], targets: {entries: expect.any(Array)},
            taskAttachment: {pendingTaskIds: []}, modelConnections: {connections: expect.any(Array)}}, confirmations: []});
        await expect(previous.activate()).rejects.toThrow();
        const back = await opened.view.close!({sessionId: first.sessionId, operationId: 'switch-a'});
        expect(back.initial.sessionId).toBe(first.sessionId);
        await back.view.dispose();
        const denied = await view(alice.fetcher, 'management-switch-denied');
        await expect(denied.backend.openManagementSession({sessionId: first.sessionId, operationId: 'switch-denied'})).rejects.toThrow();
    } finally {
        await client.close();
        await Promise.all([port.deleteSession(first.sessionId), port.deleteSession(second.sessionId)]);
    }
}, 20000);

import {afterAll, beforeAll, expect, it, vi} from 'vitest';
import {mkdtemp, mkdir, readFile, writeFile, rm, cp, symlink, stat, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {X509Certificate} from 'node:crypto';
import {createCertificates, loadCertificates, startHost, importLegacyUser} from '@nestos/node-host/http';
import {openLocalFSBackend} from '@nestos/vfsdriver-local';
import {NodeSqliteSidecarDb} from '@nestos/node-host/storage';
import {openUserApplication} from '../../node-host/src/http/user-application';
import {HttpViewClient} from '@nestos/app-transport/http';
import {getLogger} from '@nestos/common';
import {authenticatedFetch, listen, close} from './tls-fixture';
import {resolveHttpDirectories} from '@nestos/node-host/runtime';
import {createHttpServer} from '@nestos/node-host/http';

let temp: string, usersDirectory: string, host: Awaited<ReturnType<typeof startHost>>;
let admin: Awaited<ReturnType<typeof authenticatedFetch>>, alice: typeof admin;
const clients: HttpViewClient[] = [];
const execute = promisify(execFile);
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
    host = await startHost({root: path.join(temp, 'server'), sidecar: path.join(temp, 'unused-meta'), authDir: path.join(temp, 'unused-auth'),
        usersDir: usersDirectory, staticDir: ui, auditFile: path.join(temp, 'audit.jsonl'), certificates: await loadCertificates(certs),
        port: 0, host: '127.0.0.1', backlog: 32});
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
it('shares definitions while rejecting non-admin configuration writes and cross-user request pins', async () => {
    const a = await view(admin.fetcher, 'config-admin'), b = await view(alice.fetcher, 'config-alice');
    expect(b.services.agentService.getProviders().map(provider => provider.id)).toEqual(a.services.agentService.getProviders().map(provider => provider.id));
    const provider = a.services.agentService.getProviders()[0];
    const full = await a.services.agentService.getFullProvider(provider.id);
    await a.services.agentService.saveProvider({...full!, apiKey: 'shared-secret-test'});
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
    expect(config).not.toContain('admin-private-content'); expect(config).not.toContain('alice-private-content'); expect(config).not.toContain('shared-secret-test');
});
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
    host = await startHost({root: path.join(temp, 'server'), sidecar: path.join(temp, 'unused-meta'), authDir: path.join(temp, 'unused-auth'),
        usersDir: moved, staticDir: path.join(temp, 'ui'), auditFile: path.join(temp, 'audit.jsonl'), certificates: await loadCertificates(path.join(temp, 'certs')),
        port: 0, host: '127.0.0.1', backlog: 32});
    const a = await view(admin.fetcher, 'moved-admin'), b = await view(alice.fetcher, 'moved-alice');
    const read = async (root: typeof a) => (await root.services.vfs.openFileSystem('/home/admin/notes')).driver.readContent('/private.txt', {encoding: 'utf-8'});
    expect(await read(a)).toBe('admin-private-content'); expect(await read(b)).toBe('alice-private-content');
    const providerId = a.services.agentService.getProviders()[0].id;
    expect((await a.services.agentService.getFullProvider(providerId))?.apiKey).toBe('shared-secret-test');
    expect((await b.services.agentService.getFullProvider(providerId))?.apiKey).toBeUndefined();
    const toolbox = await b.backend.toolboxView();
    expect(toolbox.inventory.providers.get(providerId)?.configured).toBe(true);
    expect((await b.services.projects.sessions.navigation()).sessions.some(session => session.title === 'admin-private-session')).toBe(false);
});

it('isolates SSH connections and exposes host terminals only to the authenticated admin', async () => {
    const {makeKey} = await import('./ssh-tmux-fixture');
    const [a, b] = await Promise.all([view(admin.fetcher, 'ssh-isolation-admin'), view(alice.fetcher, 'ssh-isolation-alice')]);
    expect(a.backend.serverTerminals?.attachLocalSession).toBeTypeOf('function');
    expect(a.backend.serverTerminals?.openTerminal).toBeTypeOf('function');
    expect(b.backend.serverTerminals).toBeUndefined();
    const own = a.backend.remoteTerminals!, other = b.backend.remoteTerminals!, {privateKey} = makeKey();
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
        other.listSessions(saved.id),
        other.attachSession(saved.id, 'main'),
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

it.skipIf(process.env.NESTOS_TEST_SSH_TMUX !== '1')('resumes real tmux over SSH after close and disconnection for two mTLS users', async () => {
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
        await Promise.all(users.map(user => fixture.tmux(user, 'new-session', '-d', '-s', 'main')));
        await fixture.tmux('admin', 'new-window', '-d', '-t', 'main', '-n', 'logs');
        await fixture.tmux('alice', 'new-session', '-d', '-s', 'second');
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
        await expect(own.attachSession(first.id)).rejects.toThrow('confirm its fingerprint');
        const fingerprint = await own.inspectHost(first.id);
        await own.confirmHost(first.id, fingerprint);
        expect(fixture.authRequests).toBe(beforeAuth);
        await expect(other.listSessions(second.id)).rejects.toThrow('confirm its fingerprint');
        await other.confirmHost(second.id, await other.inspectHost(second.id));
        expect(await measure('listSessions', () => own.listSessions(first.id))).toEqual(['main']);
        expect(await other.listSessions(second.id)).toEqual(['main', 'second']);
        const terminal = await measure('attachSession', () => own.attachSession(first.id));
        const windows = await measure('listWindows', () => terminal.tmux!.listWindows());
        const logs = windows.find(window => window.name === 'logs')!;
        const original = windows.find(window => window.active)!;
        expect(logs.active).toBe(false);
        await measure('selectWindow', () => terminal.tmux!.selectWindow(logs.id));
        expect(await fixture.tmux('admin', 'display-message', '-p', '-t', 'main:', '#{window_name}')).toBe('logs');
        await terminal.tmux!.selectWindow(original.id);
        await expect((await view(admin.fetcher, 'ssh-other-browser')).backend.remoteTerminals!.attachSession(second.id, 'main')).rejects.toMatchObject({code: 'EACCES'});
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
        await vi.waitFor(async () => expect(await fixture.tmux('admin', 'capture-pane', '-p', '-t', 'main')).toContain('PRIVATE_TMUX_MARKER'));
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

        const secondTerminal = await other.attachSession(second.id, 'second');
        await secondTerminal.sendInput("export NESTOS_TMUX_STATE=ALICE_TMUX_MARKER\r");
        await vi.waitFor(async () => expect(await fixture.tmux('alice', 'capture-pane', '-p', '-t', 'second')).toContain('ALICE_TMUX_MARKER'));
        fixture.disconnect();
        await vi.waitFor(async () => {
            const output = await secondTerminal.readOutput(0).catch(error => error as Error);
            if (output instanceof Error) expect(output.message).toContain('Reconnect');
            else await expect(secondTerminal.readOutput(output.cursor)).rejects.toThrow('Reconnect');
        });
        await secondTerminal.dispose();
        const resumed = await measure('reattachSession', () => own.attachSession(first.id));
        await resumed.sendInput("printf '%s%s\\n' \"$NESTOS_TMUX_STATE\" _RESUMED\r");
        await vi.waitFor(async () => expect(await fixture.tmux('admin', 'capture-pane', '-p', '-t', 'main')).toContain('PRIVATE_TMUX_MARKER_RESUMED'));
        await resumed.dispose();
        const otherResumed = await other.attachSession(second.id, 'second');
        await otherResumed.sendInput("printf '%s%s\\n' \"$NESTOS_TMUX_STATE\" _RESUMED\r");
        await vi.waitFor(async () => expect(await fixture.tmux('alice', 'capture-pane', '-p', '-t', 'second')).toContain('ALICE_TMUX_MARKER_RESUMED'));
        await otherResumed.dispose();

        const incorrect = await own.saveConnection({...fields, username: 'admin', name: 'Wrong key', privateKey: makeKey().privateKey});
        await expect(own.listSessions(incorrect.id)).rejects.toThrow('authentication failed');
        fixture.tmuxAvailable = false;
        await expect(own.listSessions(first.id)).rejects.toThrow('Install tmux');
        fixture.tmuxAvailable = true;
        await expect(own.attachSession(first.id, 'missing')).rejects.toThrow('session is unavailable');
        fixture.beforeAttach = () => fixture.tmux('admin', 'kill-session', '-t', 'main');
        const raced = await own.attachSession(first.id);
        await vi.waitFor(async () => {
            const page = await raced.readOutput(0).catch(error => error as Error);
            if (page instanceof Error) expect(page.message).toContain('session is unavailable');
            else await expect(raced.readOutput(page.cursor)).rejects.toThrow('session is unavailable');
        });
        await raced.dispose();
        await expect(own.listSessions(first.id)).rejects.toThrow('Start a tmux session');
        await fixture.close();
        await fixture.start(true);
        const authBeforeRotation = fixture.authRequests;
        await expect(own.listSessions(first.id)).rejects.toThrow('host key changed');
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
        await fixture.close();
        await Promise.allSettled(users.map(user => fixture.tmux(user, 'kill-server')));
    }
}, 45000);

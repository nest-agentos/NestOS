import {execFileSync, spawn, type ChildProcess} from 'node:child_process';
import {X509Certificate, createHash, randomUUID} from 'node:crypto';
import {chmod, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {request as https} from 'node:https';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {expect, test} from 'vitest';
import {CodeMcpHost} from '../../node-host/src/codemcp/host';
import {loadConfig} from '../../node-host/src/codemcp/config';
import {CodeMcpStore} from '../../node-host/src/codemcp/store';
import {CodeMcpVmm, type CodeMcpVmmDriver} from '../../node-host/src/codemcp/vmm';
import {callGuest} from '../../node-host/src/codemcp/tunnel';
import {createHttpServer, type NestosHttpServer} from '../../node-host/src/http/http-server';

const kernel = process.env.CODEMCP_TEST_KERNEL;
const firecracker = process.env.CODEMCP_TEST_FIRECRACKER;
const codemcp = process.env.CODEMCP_TEST_BINARY;

function certificates(work: string) {
    const ssl = (...args: string[]) => execFileSync('openssl', args, {cwd: work, stdio: 'ignore'});
    ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=CodeMCP test CA', '-out', 'ca.pem', '-keyout', 'ca.key');
    for (const name of ['guest', 'client', 'other', 'public']) {
        ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-out', name + '.csr', '-keyout', name + '.key');
        ssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-copy_extensions', 'copy', '-days', '1', '-out', name + '.pem');
    }
}
async function freePort() {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address() as {port: number};
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    return address.port;
}
async function wait(path: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await stat(path).then(() => true, () => false)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Socket did not appear');
}
async function waitGuest(vm: ChildProcess) {
    let output = '';
    const ready = new Promise<void>((resolve, reject) => {
        const limit = setTimeout(() => reject(new Error('Guest readiness timed out: ' + output.slice(-2000))), 20_000);
        const cancel = () => {clearTimeout(limit); reject(new Error('Guest exited: ' + output.slice(-2000)));};
        vm.once('exit', cancel);
        vm.stdout!.on('data', data => {
            output = (output + String(data)).slice(-4000);
            if (output.includes('stage=ready')) {clearTimeout(limit); vm.off('exit', cancel); resolve();}
        });
        vm.stderr!.on('data', data => {output = (output + String(data)).slice(-4000);});
    });
    await ready;
}
function post(port: number, ca: Buffer, project: string, token: string, method: string, params: object, extra = {}) {
    const body = JSON.stringify({jsonrpc: '2.0', id: 7, method, params});
    return new Promise<{status: number; body: string; session?: string}>((resolve, reject) => {
        const req = https({host: '127.0.0.1', port, ca, path: '/mcp/codemcp/' + project, method: 'POST', agent: false,
            headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: 'Bearer ' + token, ...extra}}, res => {
            let body = '';
            res.on('data', chunk => {body += String(chunk);});
            res.on('end', () => resolve({status: res.statusCode!, body, session: res.headers['mcp-session-id'] as string | undefined}));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end(body);
    });
}

async function boot(work: string) {
    certificates(work);
    const path = (name: string) => join(work, name);
    const pin = createHash('sha256').update(new X509Certificate(await readFile(path('client.pem'))).raw).digest('hex');
    await writeFile(path('pin'), pin + '\n');
    execFileSync('bash', [resolve('../../mcp/codemcp/tests/ramdisk.sh'), work, codemcp!]);
    await writeFile(path('vm.json'), JSON.stringify({drives: [], 'boot-source': {kernel_image_path: kernel, initrd_path: path('initrd.gz'), boot_args: 'console=ttyS0 reboot=k panic=1 rdinit=/init'},
        'machine-config': {vcpu_count: 1, mem_size_mib: 256}, vsock: {guest_cid: 3, uds_path: path('vm.sock')}}));
    return spawn(firecracker!, ['--no-api', '--config-file', path('vm.json')], {stdio: ['ignore', 'pipe', 'pipe']});
}

async function setup(work: string, driver?: CodeMcpVmmDriver) {
    const port = await freePort();
    const path = (name: string) => join(work, name);
    const configPath = path('host.json');
    await writeFile(configPath, JSON.stringify({port, authority: '127.0.0.1:' + port, socket: path('broker.sock'), guestName: 'localhost', guestCA: path('ca.pem'),
        clientCert: path('client.pem'), clientKey: path('client.key'), publicCert: path('public.pem'), publicKey: path('public.key'), sources: ['one', 'two'],
        manageVmm: Boolean(driver)}), {mode: 0o600});
    await chmod(path('client.key'), 0o600);
    await chmod(path('public.key'), 0o600);
    const store = await CodeMcpStore.open(work), config = await loadConfig(configPath, work);
    const host = new CodeMcpHost(config, store, {write() {}, close: async () => {}}, async () => ['admin'], driver);
    await host.start();
    return {host, store, config, port};
}

function createGrant(store: CodeMcpStore, id: string, source: string) {
    const audit = {ip: '127.0.0.1', userId: 'admin', projectId: id, operation: 'configure', stage: 'manage', result: 'success', code: 'OK', durationMs: 0, requestId: randomUUID()};
    store.command({action: 'bind', operationId: randomUUID(), projectId: id, source, enabled: true, expectedRevision: 0}, audit);
    return store.command({action: 'issue', operationId: randomUUID(), projectId: id, userId: 'admin', expectedRevision: 1}, audit);
}

test('VMM commands persist receipts, serialize and never replay an accepted operation', async () => {
    const work = await mkdtemp(join(tmpdir(), 'cmcp-vmm-')), store = await CodeMcpStore.open(work);
    const audit = {write() {}, close: async () => {}};
    const event = {ip: '127.0.0.1', userId: 'admin', projectId: '', operation: 'vmm.restart', stage: 'manage', result: '', code: '', durationMs: 0, requestId: randomUUID()};
    let finish!: () => void, invocation = 'old', commands = 0;
    const wait = new Promise<void>(resolve => {finish = resolve;});
    const driver: CodeMcpVmmDriver = {
        inspect: async () => ({state: 'active', busy: false, invocation}),
        change: async action => {expect(action).toBe('restart'); commands++; await wait; invocation = 'new';},
    };
    const vmm = new CodeMcpVmm(store, audit, true, driver);
    try {
        const command = {operationId: randomUUID(), action: 'restart'} as const;
        await expect(vmm.submit(command, event, async () => false)).rejects.toThrow('ADMIN_REQUIRED');
        expect((await vmm.submit(command, event, async () => true)).state).toBe('running');
        expect((await vmm.submit(command, event, async () => true)).operationId).toBe(command.operationId);
        await expect(vmm.submit({...command, action: 'stop'}, event, async () => true)).rejects.toThrow('OPERATION_ID_CONFLICT');
        await expect(vmm.submit({operationId: randomUUID(), action: 'stop'}, event, async () => true)).rejects.toThrow('VMM_OPERATION_IN_PROGRESS');
        finish();
        await vmm.close();
        expect((await vmm.view(command.operationId)).operation?.state).toBe('succeeded');
        expect(commands).toBe(1);
        const restart = {operationId: randomUUID(), action: 'restart'} as const;
        store.startVmm(restart, event);
        vmm.recover();
        expect(store.vmmOperation(restart.operationId)?.state).toBe('unknown');
        expect(commands).toBe(1);
        expect(store.recent({result: 'unknown'}).groups[0].recent[0].code).toBe('VMM_HOST_INTERRUPTED');
    } finally {finish(); await vmm.close(); store.close(); await rm(work, {recursive: true, force: true});}
});

test('the settings endpoint controls only the assigned VMM with administrator authentication', async () => {
    const work = await mkdtemp(join(tmpdir(), 'cmcp-vmm-http-'));
    let host: CodeMcpHost | undefined, admin: NestosHttpServer | undefined;
    let status: Awaited<ReturnType<CodeMcpVmmDriver['inspect']>> = {state: 'inactive', busy: false};
    let count = 0;
    const driver: CodeMcpVmmDriver = {inspect: async () => status, change: async action => {
        count++; status = {state: action === 'stop' ? 'inactive' : 'active', busy: false, invocation: String(count)};
    }};
    try {
        certificates(work);
        const runtime = await setup(work, driver);
        host = runtime.host; admin = await adminServer(host, runtime.config, work);
        const other = {cert: await readFile(join(work, 'other.pem')), key: await readFile(join(work, 'other.key'))};
        expect((await adminRequest(admin, runtime.config, '/vmm', {operationId: randomUUID(), action: 'start'}, other)).status).toBe(403);
        expect((await adminRequest(admin, runtime.config, '/vmm', {operationId: randomUUID(), action: 'start', vmId: 'other'})).status).toBe(400);
        expect(count).toBe(0);
        for (const action of ['start', 'restart', 'stop']) {
            const operationId = randomUUID();
            expect((await adminRequest(admin, runtime.config, '/vmm', {operationId, action})).status).toBe(202);
            const view = await adminRequest(admin, runtime.config, '/vmm?operationId=' + operationId);
            expect(view.data.operation).toMatchObject({operationId, action, state: 'succeeded'});
        }
        expect(count).toBe(3);
        expect((await adminRequest(admin, runtime.config, '/vmm')).data.state).toBe('inactive');
    } finally {
        await admin?.stop(); await host?.close(); await rm(work, {recursive: true, force: true, maxRetries: 4});
    }
});

async function adminServer(host: CodeMcpHost, config: Awaited<ReturnType<typeof loadConfig>>, work: string) {
    const audit = {write() {}, close: async () => {}}, admin = new X509Certificate(config.clientCert).fingerprint256;
    const server = createHttpServer({audit, staticDir: work, multiUser: true, codeMcp: host, certificates: {
        tls: {cert: config.publicCert, key: config.publicKey, ca: config.guestCA, requestCert: true, rejectUnauthorized: true},
        accepts: async () => true,
        decision: async socket => ({userId: socket.getPeerCertificate().fingerprint256 === admin ? 'admin' : 'other'}),
    }});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
}

async function adminRequest(server: NestosHttpServer, config: Awaited<ReturnType<typeof loadConfig>>, route = '', command?: object, other?: {cert: Buffer; key: Buffer}) {
    const port = (server.address() as {port: number}).port;
    const credentials = other ?? {cert: config.clientCert, key: config.clientKey};
    const body = command ? JSON.stringify(command) : '';
    return new Promise<{status: number; data: any}>((resolve, reject) => {
        const req = https({host: '127.0.0.1', port, agent: false, path: '/api/settings/codemcp' + route, ca: config.guestCA, ...credentials,
            method: command ? 'POST' : 'GET', headers: command ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)} : {}}, res => {
            let text = ''; res.on('data', chunk => {text += String(chunk);});
            res.on('end', () => resolve({status: res.statusCode!, data: JSON.parse(text)}));
        });
        req.on('error', reject); req.end(body);
    });
}

test.skipIf(!kernel || !firecracker || !codemcp)('NestOS authenticates the Rust guest over Firecracker vsock and isolates projects', async () => {
    const work = await mkdtemp(join(tmpdir(), 'cmcp-'));
    let vm: ChildProcess | undefined, broker: ChildProcess | undefined, host: CodeMcpHost | undefined, admin: NestosHttpServer | undefined;
    try {
        vm = await boot(work);
        await waitGuest(vm);
        broker = spawn('systemd-socket-activate', ['-l', join(work, 'broker.sock'), codemcp!, 'broker', join(work, 'vm.sock'), '5040'], {stdio: 'ignore'});
        await wait(join(work, 'broker.sock'));
        const runtime = await setup(work);
        host = runtime.host;
        const {store, config, port} = runtime;
        admin = await adminServer(host, config, work);
        const one = createGrant(store, 'alpha', 'one'), two = createGrant(store, 'beta', 'two');
        const t0 = performance.now();
        const init = (id: string, token: string) => post(port, config.guestCA, id, token, 'initialize', {protocolVersion: '2025-11-25'});
        const first = await init('alpha', one.token!);
        const coldMs = Math.round(performance.now() - t0);
        expect(first.status).toBe(200);
        expect((await init('beta', one.token!)).status).toBe(401);
        const second = await init('beta', two.token!);
        expect(second.status).toBe(200);
        const read = (id: string, token: string, session: string, path = 'readme.txt') => post(port, config.guestCA, id, token, 'tools/call',
            {name: 'read_file', arguments: {path}}, {'mcp-session-id': session, 'x-codemcp-source': 'two', 'x-forwarded-for': '192.0.2.1'});
        const t1 = performance.now();
        expect((await read('alpha', one.token!, first.session!)).body).toContain('alpha fixture');
        const warmMs = Math.round(performance.now() - t1);
        expect((await read('beta', two.token!, second.session!)).body).toContain('beta fixture');
        expect((await read('beta', two.token!, first.session!)).status).toBe(404);
        const tool = (name: string, args: object) => post(port, config.guestCA, 'alpha', one.token!, 'tools/call',
            {name, arguments: args}, {'mcp-session-id': first.session!});
        expect((await tool('list_directory', {})).body).toContain('readme.txt');
        expect((await tool('list_directory', {})).body).not.toContain('.env');
        expect((await tool('search_files', {query: 'alpha fixture'})).body).toContain('alpha fixture');
        expect((await tool('search_files', {query: 'beta fixture'})).body).not.toContain('beta fixture');
        expect((await read('alpha', one.token!, first.session!, 'link.txt')).body).toContain('PATH_UNAVAILABLE');
        expect((await read('alpha', one.token!, first.session!, '.env')).body).toContain('PATH_DENIED');
        const other = await readFile(join(work, 'other.pem')), otherKey = await readFile(join(work, 'other.key'));
        await expect(callGuest({...config, clientCert: other, clientKey: otherKey}, 'POST', {}, Buffer.alloc(0))).rejects.toThrow();
        await expect(callGuest({...config, guestName: 'unregistered.invalid'}, 'POST', {}, Buffer.alloc(0))).rejects.toThrow();
        expect((await adminRequest(admin, config, '/audit', undefined, {cert: other, key: otherKey})).status).toBe(403);
        const cursorStart = performance.now();
        const auditPage = await adminRequest(admin, config, '/audit?ip=127.0.0.1');
        const auditMs = Math.round(performance.now() - cursorStart);
        const rows = JSON.stringify(auditPage.data);
        expect(rows).toContain('read_file');
        expect(auditPage.data.next).toBeTypeOf('number');
        const older = await adminRequest(admin, config, '/audit?ip=127.0.0.1&before=' + auditPage.data.next + '&water=' + auditPage.data.water);
        expect(JSON.stringify(older.data)).toContain('CREDENTIAL_DENIED');
        expect(rows).not.toMatch(/192\.0\.2\.1|alpha fixture|readme\.txt|\.env/);
        const disabled = {action: 'feature', enabled: false, expectedRevision: 1, operationId: randomUUID()};
        expect((await adminRequest(admin, config, '', disabled)).data.revision).toBe(2);
        expect((await read('alpha', one.token!, first.session!)).body).toContain('CODEMCP_DISABLED');
        expect((await read('beta', two.token!, second.session!)).status).toBe(503);
        expect((await adminRequest(admin, config, '/audit?projectId=beta&result=error')).status).toBe(200);
        const enabled = {action: 'feature', enabled: true, expectedRevision: 2, operationId: randomUUID()};
        expect((await adminRequest(admin, config, '', enabled)).data.revision).toBe(3);
        expect((await read('alpha', one.token!, first.session!)).status).toBe(404);
        expect((await init('alpha', one.token!)).status).toBe(200);
        const revoke = {action: 'revoke', operationId: randomUUID(), id: one.id};
        expect((await adminRequest(admin, config, '', revoke)).data.id).toBe(one.id);
        expect((await adminRequest(admin, config, '', revoke)).data.replayed).toBe(true);
        expect((await read('alpha', one.token!, first.session!)).status).toBe(401);
        console.info(JSON.stringify({scenario: 'codemcp.two-project-vsock', version: '0.1.0', projects: 2, fixtureFiles: 3, coldMs, warmMs, auditMs, logicalApiPerOperation: 1, httpPerOperation: 2}));
        if (process.env.CODEMCP_TEST_CHROME) {
            const {verifyCodeMcpBrowser} = await import('./codemcp-browser');
            const metrics = await verifyCodeMcpBrowser(process.env.CODEMCP_TEST_CHROME, work, route => adminRequest(admin!, config, route));
            expect(metrics.counts.settings).toBe(1);
            expect(metrics.counts.audit).toBe(1);
            expect(metrics.projectsMs).toBeLessThan(5000);
            expect(metrics.auditMs).toBeLessThan(5000);
            console.info(JSON.stringify({scenario: 'codemcp.settings-browser', version: '0.1.0', projects: 2, ...metrics}));
        }
    } finally {
        await admin?.stop();
        await host?.close();
        broker?.kill(); vm?.kill();
        await rm(work, {recursive: true, force: true, maxRetries: 6, retryDelay: 150});
    }
}, 60_000);

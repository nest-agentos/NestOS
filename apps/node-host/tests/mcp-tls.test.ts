import {X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {devNull, tmpdir, loadavg} from 'node:os';
import path from 'node:path';
import {duplexPair} from 'node:stream';
import {connect, type ConnectionOptions} from 'node:tls';
import {afterAll, beforeAll, expect, it, vi} from 'vitest';
import {createApplicationRuntime, createDefaultSuperadminHostPort, type ApplicationRuntime, type SuperadminHostPort} from '@nestos/app-core';
import {workspaceRoot} from '@nestos/app-contracts';
import {MemoryBackend} from '@nestos/vfs-core';
import {loadCertificates} from '../src/http/certificates';
import {createCertificates} from '../src/http/create-certificates';
import {createUserCertificate} from '../src/http/create-user-certificate';
import {createHttpServer, type NestosHttpServer} from '../src/http/http-server';
import {createMcpEndpoint} from '../src/http/mcp-endpoint';
import type {AuditEvent} from '../src/logging/audit-log';
import {McpGrants} from '../src/storage/mcp-grants';
import {UserModulePermissions} from '../src/storage/user-module-permissions';

let directory: string, server: NestosHttpServer, grants: McpGrants, runtime: ApplicationRuntime, sessionId: string;
let client: ConnectionOptions, second: ConnectionOptions, fingerprint: string;
const events: AuditEvent[] = [];
const audit = {write(event: AuditEvent) {events.push(event);}, async writeBusiness(event: AuditEvent) {events.push(event);},
    close: async () => {}};

async function temporaryCredentials(root: string) {
    await createCertificates(root, ['localhost']);
    const other = await createUserCertificate(root, 'admin');
    const [ca, cert, key, alt, altKey] = await Promise.all(['ca.crt', 'client.crt', 'client.key',
        'users/admin/client.crt', 'users/admin/client.key'].map(file => readFile(path.join(root, file))));
    fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
    client = {ca, cert, key};
    second = {ca, cert: alt, key: altKey};
    return loadCertificates(root, async () => [fingerprint, other.fingerprint]);
}

beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'nestos-mcp-mtls-'));
    vi.stubEnv('OPENSSL_CONF', devNull);
    const certificates = await temporaryCredentials(path.join(directory, 'pki')).finally(() => vi.unstubAllEnvs());
    const modules = await UserModulePermissions.open(directory, audit);
    grants = await McpGrants.open(directory, modules, audit);
    const backend = new MemoryBackend();
    await backend.init();
    const superadminHost: SuperadminHostPort = {
        ...createDefaultSuperadminHostPort({multiUser: true}),
        verifyDelegation: (id, grant) => grants.verifyCurrent('admin', grant.grantId, id, grant.branch, grant.scope),
        recordAudit: entry => audit.writeBusiness({...entry, userId: 'admin'}),
    };
    runtime = await createApplicationRuntime({backend, superadminHost, ownerKind: 'tauri', digitalTwinAutoStart: false});
    ({sessionId} = await runtime.superadmin!.createSessionDraft({title: 'TLS test'}));
    const mcp = createMcpEndpoint({grants, modules, audit, runtime: async () => runtime});
    server = createHttpServer({certificates, mcp, multiUser: true, staticDir: directory, audit});
}, 20000);

afterAll(async () => {
    server?.closeAllConnections();
    await server?.stop();
    await grants?.close();
    await runtime?.dispose();
    if (directory) await rm(directory, {recursive: true, force: true});
});

// A real mutual TLS connection transported over memory streams, with no TCP listener.
async function post(credentials: ConnectionOptions, route: string, value: object, token?: string) {
    const [host, peer] = duplexPair();
    server.emit('connection', host);
    const socket = connect({...credentials, socket: peer, servername: 'localhost', ALPNProtocols: ['http/1.1']});
    const timer = setTimeout(() => socket.destroy(Error('TLS request timed out')), 5000);
    try {
        await once(socket, 'secureConnect');
        expect(socket.authorized).toBe(true);
        const body = JSON.stringify(value);
        const headers = ['POST ' + route + ' HTTP/1.1', 'Host: localhost', 'Origin: https://localhost', 'Connection: close',
            'Content-Type: application/json', 'Content-Length: ' + Buffer.byteLength(body)];
        if (token) headers.push('Authorization: Bearer ' + token);
        socket.write([...headers, '', body].join('\r\n'));
        let raw = '';
        for await (const part of socket) raw += part.toString();
        const [head, data] = raw.split('\r\n\r\n');
        return {status: Number(head.split(' ')[1]), body: JSON.parse(data)};
    } finally {
        clearTimeout(timer);
        socket.destroy();
        peer.destroy();
        host.destroy();
    }
}

it('binds a scoped MCP token to the authenticated certificate even for two devices of one account', async () => {
    expect(server.listening).toBe(false);
    const issued = await post(client, '/api/mcp/grants', {action: 'issue', clientId: 'device', sessionId,
        branch: 'main', scopes: ['session.read'], ttlSeconds: 120});
    expect(issued.status).toBe(200);
    const {token, grant} = issued.body;
    const request = {jsonrpc: '2.0', id: 1, method: 'resources/list'};
    const accepted = await post(client, '/api/mcp', request, token);
    expect(accepted.status).toBe(200);
    expect(accepted.body.result.resources.map((row: {uri: string}) => row.uri)).toEqual(['nestos:///sessions']);
    expect((await post(second, '/api/mcp', request, token)).status).toBe(401);
    expect((await post(client, '/api/mcp/grants', {action: 'revoke', id: grant.id})).status).toBe(200);
    expect((await post(client, '/api/mcp', request, token)).status).toBe(401);
    expect(events).toContainEqual(expect.objectContaining({event: 'auth.accepted', userId: 'admin', certificate: fingerprint}));
    expect(JSON.stringify(events)).not.toContain(token);
    expect(server.listening).toBe(false);
}, 20000);

it('selects 50 local messages via mTLS and reuses the same scoped result without exposing bodies', async () => {
    const archive = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
    for (let i = 0; i < 50; i++) {
        await archive.driver.createFile({parentPath:'/test', recursive:true, name:'mail'+i+'.email',
            content:'Subject: Private topic '+i+'\n\nPrivate evidence '+i});
    }
    const issued = await post(client, '/api/mcp/grants', {action:'issue',clientId:'report',sessionId,
        branch:'main', scopes:['mail.list'], ttlSeconds:120});
    expect(issued.status).toBe(200);
    const {token,grant} = issued.body;
    const params = {name:'fs_query',arguments:{path:'/mail',operationId:'select-test',limit:50}};
    const select = async (temperature:string) => {
        const started = performance.now();
        const reply = await post(client, '/api/mcp', {jsonrpc:'2.0', id:temperature, method:'tools/call',params}, token);
        expect(reply.status).toBe(200);
        expect(JSON.stringify(reply.body)).not.toContain('Private evidence');
        const selected = JSON.parse(reply.body.result.content[0].text);
        expect(selected).toMatchObject({selected:50,selectionComplete:true});
        console.info(JSON.stringify({operation:'mcp.mail.select',temperature,messages:50,
            durationMs:Math.round(performance.now()-started),logicalAppCalls:1,httpRequests:1,load1m:loadavg()[0]}));
        return selected.collectionId;
    };
    const original = await select('cold');
    expect(await select('warm')).toBe(original);
    expect(JSON.stringify(events)).not.toMatch(/Private topic|Private evidence/);
    expect(events).toContainEqual(expect.objectContaining({event:'mcp.operation',stage:'complete',grantId:grant.id,count:50}));
},20000);

async function archiveCall(token: string, name: string, args: object) {
    const start = performance.now();
    const params = {name, arguments: args};
    const response = await post(client, '/api/mcp', {jsonrpc: '2.0', id: 1, method: 'tools/call', params}, token);
    expect(response.status).toBe(200);
    const {result} = response.body;
    expect(result.isError).toBeUndefined();
    console.info(JSON.stringify({operation: 'mcp.session.' + name, durationMs: Math.round(performance.now() - start),
        logicalAppCalls: 1, httpRequests: 1, load1m: loadavg()[0]}));
    return JSON.parse(result.content[0].text);
}

async function confirmArchive(requestId: string) {
    const service = runtime.superadmin!;
    const expectedDigest = (await service.getConfirmation(requestId))!.digest;
    return service.confirmAction({requestId, expectedDigest});
}

it('reconnects to one archive request over mTLS, restores it and rejects a revoked proposal', async () => {
    const service = runtime.superadmin!;
    const {sessionId: target} = await service.createSessionDraft({title: 'Private archive target'});
    const issue = await post(client, '/api/mcp/grants', {action: 'issue', clientId: 'archive', sessionId, branch: 'main',
        scopes: ['session.catalog.read', 'session.archive.propose'], ttlSeconds: 120});
    expect(issue.status).toBe(200);
    const {token, grant} = issue.body;
    const path = '/sessions/' + target, args = {path, operationId: 'save-session'};
    const archived = async () => (await archiveCall(token, 'fs_list', {path: '/sessions', view: 'archived'})).items;
    const {requestId} = await archiveCall(token, 'fs_archive', args);
    expect(await archiveCall(token, 'operation_status', {sourceOperationId: args.operationId}))
        .toMatchObject({requestId, status: 'pending_confirmation', archived: true});
    expect(await archived()).toHaveLength(0);
    expect((await confirmArchive(requestId)).status).toBe('succeeded');
    expect(await archiveCall(token, 'fs_archive', args)).toMatchObject({requestId, status: 'succeeded'});
    expect(await archived()).toMatchObject([{path, archived: true}]);
    const restore = await archiveCall(token, 'fs_restore', {path, operationId: 'restore-session'});
    await confirmArchive(restore.requestId);
    expect(await archiveCall(token, 'operation_receipt', {requestId: restore.requestId}))
        .toMatchObject({status: 'succeeded', archived: false});
    expect(await archived()).toHaveLength(0);
    const last = await archiveCall(token, 'fs_archive', {path, operationId: 'revoked-archive'});
    expect((await post(client, '/api/mcp/grants', {action: 'revoke', id: grant.id})).status).toBe(200);
    await expect(confirmArchive(last.requestId)).rejects.toThrow();
    expect((await service.store.getSession(target))?.archivedAt).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain('Private archive target');
}, 20000);

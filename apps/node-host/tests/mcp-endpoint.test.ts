import {EventEmitter, once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterAll, beforeAll, expect, it, vi} from 'vitest';
import {createApplicationRuntime} from '@nestos/app-core';
import {MemoryBackend} from '@nestos/vfs-core';
import {McpGrants} from '../src/storage/mcp-grants';
import {UserModulePermissions} from '../src/storage/user-module-permissions';
import {createMcpEndpoint} from '../src/http/mcp-endpoint';
import {createHttpServer} from '../src/http/http-server';
import type {AuditEvent} from '../src/logging/audit-log';

const profile = {userId: 'admin', fingerprint: 'a'.repeat(64), certificateExpiresAt: Date.now() + 3_600_000};
const alternate = {userId: 'alice', fingerprint: 'b'.repeat(64), certificateExpiresAt: Date.now() + 3_600_000};
const events: AuditEvent[] = [];
const audit = {write: (event: AuditEvent) => {events.push(event);}, writeBusiness: async (event: AuditEvent) => {events.push(event);},
    close: async () => {}};
const resolveIdentity = vi.fn(async () => profile);
let runtime: Awaited<ReturnType<typeof createApplicationRuntime>>;
let server: ReturnType<typeof createHttpServer>, directory: string, grants: McpGrants, sessionId: string;
const lookup = vi.fn(async (actor: string) => {
    if (actor !== 'admin') throw new Error('Unauthorized runtime access');
    return runtime;
});

beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'nestos-host-mcp-'));
    const modules = await UserModulePermissions.open(directory, audit);
    grants = await McpGrants.open(directory, modules, audit);
    const backend = new MemoryBackend();
    await backend.init();
    runtime = await createApplicationRuntime({backend, ownerKind: 'tauri', digitalTwinAutoStart: false});
    ({sessionId} = await runtime.superadmin!.createSessionDraft({title: 'Private supervisor title'}));
    const mcp = createMcpEndpoint({grants, modules, audit, runtime: lookup});
    const certificates = {tls: {}, accepts: async () => true, decision: resolveIdentity};
    server = createHttpServer({certificates, mcp, multiUser: true, staticDir: directory, audit});
}, 20000);

afterAll(async () => {
    await server?.stop();
    await grants?.close();
    await runtime?.dispose();
    if (directory) await rm(directory, {recursive: true, force: true});
});

class CapturedResponse extends EventEmitter {
    statusCode = 200;
    writableFinished = false;
    headers = new Headers();
    body = '';
    setHeader(name: string, value: string) {this.headers.set(name, value);}
    getHeader(name: string) {return this.headers.get(name) ?? undefined;}
    writeHead(status: number, headers: Record<string, string>) {
        this.statusCode = status;
        for (const [name, value] of Object.entries(headers ?? {})) this.setHeader(name, String(value));
    }
    end(body?: Buffer) {
        this.body = body?.toString() ?? '';
        this.writableFinished = true;
        this.emit('finish');
    }
    json() {return JSON.parse(this.body);}
}

// Exercise the real host router without binding a network listener or using a user's certificate.
async function post(url: string, input: object, extra: Record<string, string> = {}) {
    const headers = {origin: 'https://localhost', host: 'localhost', 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', ...extra};
    const socket = Object.assign(new EventEmitter(), {end() {}, destroy() {}, authorized: true});
    const request = Object.assign(new EventEmitter(), {method: 'POST', url, headers, socket,
        async *[Symbol.asyncIterator]() {yield Buffer.from(JSON.stringify(input));}});
    const response = new CapturedResponse(), done = once(response, 'finish');
    server.emit('request', request as never, response as never);
    await done;
    return response;
}

const issueBody = () => ({action: 'issue', clientId: 'workstation', ttlSeconds: 120, sessionId, branch: 'main', scopes: ['session.read']});
async function issue() {
    const response = await post('/api/mcp/grants', issueBody());
    expect(response.statusCode).toBe(200);
    expect(response.getHeader('cache-control')).toBe('no-store');
    return response.json() as {token: string; grant: {id: string}};
}

function rpc(token: string, method: string, params: object = {}) {
    return post('/api/mcp', {jsonrpc: '2.0', id: 1, method, params}, {authorization: 'Bearer ' + token});
}

it('checks workbench origin, actor and branch before accepting a scoped delegation', async () => {
    for (const headers of [{origin: 'https://other.test'}, {'x-nestos-user': 'alice'}, {authorization: 'Bearer other'}])
        expect((await post('/api/mcp/grants', issueBody(), headers)).statusCode).toBe(403);
    expect((await post('/api/mcp/grants', {...issueBody(), branch: 'other'})).statusCode).toBe(403);
    expect((await post('/api/mcp/grants', {...issueBody(), userId: 'alice'})).statusCode).toBe(400);
});

it('binds the MCP transport to a certificate and denies another account before opening its runtime', async () => {
    const {token} = await issue();
    lookup.mockClear();
    resolveIdentity.mockResolvedValue(alternate);
    try {
        const outcome = await rpc(token, 'tools/list');
        expect([401, 403]).toContain(outcome.statusCode);
        expect(outcome.body).not.toContain(sessionId);
        expect(lookup).not.toHaveBeenCalled();
    } finally {resolveIdentity.mockResolvedValue(profile);}
});

it('projects only authorized capabilities and rejects further use after revocation', async () => {
    const {token, grant} = await issue();
    const handshake = await rpc(token, 'initialize', {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'}});
    expect(handshake.json()).toMatchObject({id: 1, result: {capabilities: {tools: {}, resources: {}}}});
    const tools = (await rpc(token, 'tools/list')).json().result.tools.map((entry: {name: string}) => entry.name);
    expect(tools).toContain('fs_list');
    expect(tools).not.toContain('fs_delete');
    const list = await rpc(token, 'resources/list');
    expect(list.body).toContain('sessions');
    expect(list.body).not.toContain('/mail');
    const templates = (await rpc(token, 'resources/templates/list')).json().result.resourceTemplates;
    expect(templates.map((t:{uriTemplate:string})=>t.uriTemplate)).toEqual([
        'nestos:///sessions/{id}/metadata.json','nestos:///sessions/{id}/status.json']);
    expect((await rpc(token, 'tools/list')).body).not.toContain('/mail');
    const root = await rpc(token, 'tools/call', {name: 'fs_list', arguments: {path: '/sessions'}});
    expect(root.body).toContain(sessionId);
    expect(root.body).not.toContain('Private supervisor title');
    const revoked = await post('/api/mcp/grants', {action: 'revoke', id: grant.id});
    expect(revoked.json()).toEqual({revoked: true});
    expect([401, 403]).toContain((await rpc(token, 'tools/list')).statusCode);
    expect(JSON.stringify(events)).not.toContain(token);
    expect(events).toContainEqual(expect.objectContaining({event: 'mcp.grant', userId: 'admin', grantId: grant.id, stage: 'commit'}));
});

it('applies identical session and resource boundaries to URI reads and explicit tool calls', async () => {
    const {token} = await issue();
    const metadata = '/sessions/' + sessionId + '/metadata.json';
    const result = await rpc(token, 'resources/read', {uri: 'nestos://' + metadata});
    expect(result.json().result.contents[0].text).toContain(sessionId);
    expect(result.body).not.toContain('Private supervisor title');
    for (const path of ['/mail', '/sessions/unrelated/metadata.json', '/sessions/../mail', '/.nestos', '/sessions/%2e%2e']) {
        const response = await rpc(token, 'resources/read', {uri: 'nestos://' + path});
        expect(response.json()).toMatchObject({id: 1, error: {code: -32002}});
        expect(response.body).not.toContain('Private supervisor title');
        const tool = await rpc(token, 'tools/call', {name: 'fs_read', arguments: {path}});
        expect(tool.json()).toMatchObject({result: {isError: true}});
    }
    for (const args of [{path: metadata, userId: 'admin'}, {path: metadata, sessionId}]) {
        const response = await rpc(token, 'tools/call', {name: 'fs_read', arguments: args});
        expect(response.json()).toMatchObject({result: {isError: true}});
    }
    expect(JSON.stringify(events)).not.toContain('Private supervisor title');
});

it('rejects unsupported protocol versions, non-JSON bodies and missing credentials without runtime access', async () => {
    const {token} = await issue(), authorization = 'Bearer ' + token;
    const ping = {jsonrpc: '2.0', method: 'ping', id: 2};
    lookup.mockClear();
    expect((await post('/api/mcp', ping)).statusCode).toBe(401);
    expect((await post('/api/mcp', ping, {authorization, 'mcp-protocol-version': 'unsupported'})).statusCode).toBe(400);
    expect((await post('/api/mcp', ping, {authorization, 'content-type': 'text/plain'})).statusCode).toBe(415);
    expect((await post('/api/mcp', ping, {authorization, origin: 'https://other.test'})).statusCode).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
});

it('blocks an operation if the admission audit is unavailable', async () => {
    const {token} = await issue();
    const record = vi.spyOn(audit, 'writeBusiness').mockRejectedValueOnce(Error('storage failure'));
    try {
        const response = await rpc(token, 'resources/read', {uri: 'nestos:///sessions/' + sessionId + '/metadata.json'});
        expect(response.json()).toMatchObject({error: {message: 'MCP_AUDIT_UNAVAILABLE'}});
        expect(response.body).not.toMatch(/Private supervisor title|storage failure/);
    } finally {record.mockRestore();}
});

it('withholds material when consent is removed between provider completion and delivery', async () => {
    const {token} = await issue();
    const record = vi.spyOn(audit, 'writeBusiness').mockImplementation(async event => {
        if (event.event === 'mcp.operation' && event.stage === 'complete') grants.invalidate('admin', profile.fingerprint);
    });
    try {
        const response = await rpc(token, 'resources/read', {uri: 'nestos:///sessions/' + sessionId + '/metadata.json'});
        expect(response.statusCode).toBe(403);
        expect(response.body).not.toContain('Private supervisor title');
        expect((await rpc(token, 'ping')).statusCode).toBe(401);
    } finally {record.mockRestore();}
});

it('records malformed identifiers without storing client-supplied text or selecting another user', async () => {
    const {token, grant} = await issue();
    const input = {path: '/sessions', operationId: 'private identifier with spaces'};
    const response = await rpc(token, 'tools/call', {name: 'fs_query', arguments: input});
    expect(response.json().result.isError).toBe(true);
    const details={reasonCode:'INVALID_OPERATION_ID',deniedLayer:'input'};
    expect(JSON.parse(response.json().result.content[0].text)).toMatchObject(details);
    expect(events).toContainEqual(expect.objectContaining({event: 'mcp.operation', grantId: grant.id,
        userId: 'admin', stage: 'validate', code: 'INVALID_OPERATION_ID',...details}));
    expect(JSON.stringify(events)).not.toContain(input.operationId);
});

it('requires domain read consent for each archive capability and exposes no delete permission', async () => {
    const scopes=['session.catalog.read','mail.list','swarm.read'];
    for (const [i,domain] of ['session','mail','swarm'].entries()) {
        const change = domain+'.archive.propose';
        const grant = (scopes:string[]) => post('/api/mcp/grants', {...issueBody(),scopes});
        expect((await grant([change])).statusCode).toBe(403);
        const issued = await grant([scopes[i],change]);
        expect(issued.statusCode).toBe(200);
        const {token}=issued.json();
        const list=await rpc(token,'tools/list');
        const names=list.json().result.tools.map((item:{name:string})=>item.name);
        expect(names).toEqual(expect.arrayContaining(['fs_archive','fs_restore','operation_status','operation_receipt']));
        expect(names).not.toContain('fs_delete');
        const name=domain==='mail'?'fs_query':'fs_list', path=domain==='mail'?'/mail':'/'+domain+'s';
        const result=await rpc(token,'tools/call',{name,arguments:{path,view:'archived',...(domain==='mail'&&{operationId:'archive-selection'})}});
        const reply=result.json().result;
        if (domain==='swarm') expect(JSON.parse(reply.content[0].text)).toEqual({code:'RESOURCE_UNAVAILABLE'});
        else expect(reply.isError).toBeUndefined();
    }
});

it('requires one-time possession of the paired instance key and signs exactly the submitted bytes',async()=>{
    const {generateKeyPairSync,sign}=await import('node:crypto');
    const {publicKey,privateKey}=generateKeyPairSync('ed25519');
    const instanceKey=publicKey.export({format:'jwk'}).x;
    const issued=await post('/api/mcp/grants',{...issueBody(),disclosure:'sensitive',instanceKey});
    const token=issued.json().token;
    const body={jsonrpc:'2.0',id:4,method:'resources/read',params:{uri:'nestos:///sessions/'+sessionId+'/metadata.json'}};
    const send=(proof='')=>post('/api/mcp',body,{authorization:'Bearer '+token+proof});
    const challenge=await send();
    expect(challenge.statusCode).toBe(401);
    const {nonce}=challenge.json();
    const proof=(bytes:string)=>'.'+nonce+'.'+sign(null,Buffer.from('nestos-mcp-v1\n'+nonce+'\n'+bytes),privateKey).toString('base64url');
    const signed=proof(JSON.stringify(body));
    expect((await send(signed)).body).toContain('Private supervisor title');
    expect((await send(signed)).statusCode).toBe(401);
    expect((await send(proof('{}'))).statusCode).toBe(401);
    expect(JSON.stringify(events)).not.toContain(nonce);
});

it('refuses additional actor fields on the JSON-RPC envelope and on closed method parameters',async()=>{
    const {token}=await issue();
    const first=await post('/api/mcp',{jsonrpc:'2.0',id:1,method:'tools/list',userId:'alice'},{authorization:'Bearer '+token});
    expect(first.json().error.code).toBe(-32600);
    expect((await rpc(token,'resources/list',{ownerId:'alice'})).json().error.code).toBe(-32602);
});

it('holds mail body bytes for a separate approval, rejects changed digests and consumes one read',async()=>{
    const {generateKeyPairSync,sign,randomUUID}=await import('node:crypto');
    const {workspaceRoot}=await import('@nestos/app-contracts');
    const archive=await runtime.vfs.openFileSystem(workspaceRoot('emails'));
    await archive.driver.createFile({parentPath:'/test',recursive:true,name:'private.email',content:'Subject: A\n\nprotected text'});
    const keys=generateKeyPairSync('ed25519');
    const instanceKey=keys.publicKey.export({format:'jwk'}).x;
    const issued=await post('/api/mcp/grants',{...issueBody(),scopes:['mail.list','mail.read'],disclosure:'sensitive',instanceKey});
    const {token,grant}=issued.json();
    const send=async(name:string,args:object)=>{
        const body={jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}};
        const {nonce}=(await post('/api/mcp',body,{authorization:'Bearer '+token})).json();
        const signature=sign(null,Buffer.from('nestos-mcp-v1\n'+nonce+'\n'+JSON.stringify(body)),keys.privateKey);
        const out=await post('/api/mcp',body,{authorization:'Bearer '+token+'.'+nonce+'.'+signature.toString('base64url')});
        return JSON.parse(out.json().result.content[0].text);
    };
    const {collectionId}=await send('fs_query',{path:'/mail',limit:1,operationId:'select'});
    const read=()=>send('fs_read',{path:'/mail/collections/'+collectionId+'/0/body'});
    const pending=await read();
    expect(pending.status).toBe('pending_disclosure');
    const list=(await post('/api/mcp/grants',{action:'list'})).json();
    const [review]=list.grants.find((item:{id:string})=>item.id===grant.id).releases;
    expect(JSON.stringify(review)).not.toContain('protected text');
    expect(review.resource).toBe('/mail/collections/'+collectionId+'/0/body');
    const approve=(digest:string)=>post('/api/mcp/grants',{action:'release',operationId:randomUUID(),id:pending.releaseId,grantId:grant.id,digest});
    expect((await approve('0'.repeat(64))).statusCode).toBe(403);
    expect((await approve(review.digest)).statusCode).toBe(200);
    expect(JSON.stringify(await read())).toContain('protected text');
    expect((await approve(review.digest)).statusCode).toBe(403);
    expect((await read()).status).toBe('pending_disclosure');
    expect(JSON.stringify(events)).not.toContain('protected text');
},20000);

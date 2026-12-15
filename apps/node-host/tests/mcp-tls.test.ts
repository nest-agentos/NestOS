import vectors from '../../../shared/resource-protocol/contract-cases.json';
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
    return loadCertificates(root, async () => ({[fingerprint]: {userId: 'admin'}, [other.fingerprint]: {userId: 'admin'}}));
}

async function batchModel(backend: MemoryBackend) {
    for (const folder of ['/etc','/etc/llm','/etc/llm/.providers','/etc/llm/.connections']) await backend.mkdir(folder);
    const write=(name:string,value:object)=>backend.write('/etc/llm/'+name,new TextEncoder().encode(JSON.stringify(value)));
    await write('.providers/test.json',{id:'test',name:'Test',implementation:'openai-compatible',apiKey:'fixture',
        baseURL:'https://model.invalid',models:[{id:'summarizer',name:'Summarizer'}]});
    await write('.connections/default.json',{id:'default',name:'Test',providerId:'test',protocol:'openai-chat',tiers:{optimal:'summarizer'}});
    await write('.connection-settings.json',{defaultConnectionId:'default'});
}

beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'nestos-mcp-mtls-'));
    vi.stubEnv('OPENSSL_CONF', devNull);
    const certificates = await temporaryCredentials(path.join(directory, 'pki')).finally(() => vi.unstubAllEnvs());
    const modules = await UserModulePermissions.open(directory, audit);
    grants = await McpGrants.open(directory, modules, audit, async (user,fp) => user==='admin'&&fp===fingerprint);
    const backend = new MemoryBackend();
    await backend.init();
    if(process.env.NESTOS_TEST_PROXY_FILE)await batchModel(backend);
    const superadminHost: SuperadminHostPort = {
        ...createDefaultSuperadminHostPort({multiUser: true}),
        verifyDelegation: (id, grant) => grants.verifyCurrent('admin', grant.grantId, id, grant.branch, grant.scope),
        recordAudit: entry => audit.writeBusiness({...entry, userId: 'admin'}),
    };
    runtime = await createApplicationRuntime({backend, superadminHost, ownerKind: 'tauri', digitalTwinAutoStart: false});
    ({sessionId} = await runtime.superadmin!.createSessionDraft({title: 'TLS test'}));
    const mcp = createMcpEndpoint({grants, modules, audit, runtime: async () => runtime,
        resolveProxy: process.env.NESTOS_TEST_PROXY_FILE ? proxyFixture : undefined});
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
        return {status: Number(head.split(' ')[1]), body: data ? JSON.parse(data) : undefined};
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

async function proxyFixture(userId:string,localId:string) {
    expect(userId).toBe('admin');
    expect(localId).toBe('demo');
    const node=JSON.parse(await readFile(process.env.NESTOS_TEST_PROXY_FILE!,'utf8'));
    expect(node.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    return {endpoint:node.url,serverId:node.serverId,principalId:node.authorization.principalId,
        authorizationRevision:node.authorization.revision,projectId:node.projectId,revision:node.revision,
        credential:async()=>process.env.NESTOS_TEST_PROXY_SECRET!,tunnelKey:async()=>process.env.NESTOS_TEST_TUNNEL_KEY!,verify:async()=>{},watch:()=>()=>{}};
}

async function proxyCall({token,endpoint}:{token:string;endpoint:string},input:object) {
    const response=await fetch(endpoint,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
        body:JSON.stringify(input),signal:AbortSignal.timeout(5000)});
    return {status:response.status,body:response.status===202?undefined:await response.json()};
}

type ProxyEndpoint={token:string;endpoint:string};
function batchClient(target:ProxyEndpoint|string) {
    return async (name:string,args:object)=>{
        const request={jsonrpc:'2.0',id:9,method:'tools/call',params:{name,arguments:args}};
        const answer=typeof target==='string'?await post(client,'/api/mcp',request,target):await proxyCall(target,request);
        expect(answer.status).toBe(200);
        const result=answer.body.result;
        expect(result.isError,result.content[0].text).not.toBe(true);
        expect(result.content[0].text).not.toMatch(/private-batch|private-model-summary|batch-subject/i);
        return JSON.parse(result.content[0].text);
    };
}

function interceptBatchModel() {
    const network=globalThis.fetch;
    let calls=0;
    const interceptor=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,options)=>{
        const url=new URL(input instanceof Request?input.url:String(input));
        if(url.hostname==='127.0.0.1')return network(input,options);
        expect(url.hostname).toBe('model.invalid');
        expect(JSON.parse(String(options?.body)).tools??[]).toHaveLength(0);
        calls++;
        const frame=(delta:object,finish_reason:string|null)=>'data: '+JSON.stringify({id:'response',choices:[{index:0,delta,finish_reason}]})+'\n\n';
        const data=frame({role:'assistant',content:'private-model-summary'},null)+frame({},'stop')+'data: [DONE]\n\n';
        return new Response(data,{headers:{'content-type':'text/event-stream'}});
    });
    return {count:()=>calls,restore:()=>interceptor.mockRestore()};
}

async function batchFixture() {
    const archive=await runtime.vfs.openFileSystem(workspaceRoot('emails'));
    for(let i=0;i<50;i++)await archive.driver.createFile({parentPath:'/batch',recursive:true,name:'item'+i+'.email',
        content:'Subject: batch-subject '+i+'\n\nprivate-batch '+i});
    const issued=await post(client,'/api/mcp/grants',{action:'issue',clientId:'interop-batch',sessionId,
        branch:'main',scopes:['mail.list','mail.read','analysis.run'],ttlSeconds:120});
    expect(issued.status).toBe(200);
    const {token,grant:{id}}=issued.body;
    const bound=await post(client,'/api/mcp/grants',{action:'bindProxy',operationId:crypto.randomUUID(),grantId:id,projectId:'demo'});
    expect(bound.status).toBe(200);
    return {id,direct:batchClient(token),proxy:batchClient(bound.body)};
}

async function followsOneBatch(direct:ReturnType<typeof batchClient>,proxy:ReturnType<typeof batchClient>) {
    const query={path:'/mail',subject:'batch-subject',limit:50,operationId:'freeze-50'};
    const frozen=await proxy('fs_query',query);
    expect(frozen.selected).toBe(50);
    expect(await direct('fs_query',query)).toEqual(frozen);
    const args={collectionId:frozen.collectionId,prompt:'Summarize',operationId:'run-50',mode:'full',maxConcurrency:5,batchSize:10};
    const accepted=await proxy('session_batch',args);
    expect(accepted).toMatchObject({status:'accepted',operationId:'run-50',total:50,groups:5});
    expect(await direct('session_batch',args)).toEqual(accepted);
    const ref={sourceOperationId:'run-50'};
    const final=await vi.waitFor(async()=>{
        const status=await direct('operation_status',ref);
        expect(status.status).not.toMatch(/^(accepted|running)$/);
        return status;
    },{timeout:18000,interval:300});
    expect(final,JSON.stringify(final.groups)).toMatchObject({status:'completed',completed:50});
    const results=await proxy('session_results',{batchId:accepted.batchId});
    expect(results.groups).toHaveLength(5);
    expect(await direct('session_results',ref)).toEqual(results);
    return args;
}

it.runIf(process.env.NESTOS_TEST_PROXY_FILE)('accepts, retrieves and cancels frozen mail analysis across both entrances',async()=>{
    const {id,direct,proxy}=await batchFixture(),model=interceptBatchModel();
    try {
        const args=await followsOneBatch(direct,proxy);
        expect(model.count()).toBe(5);
        expect(events.filter(e=>e.grantId===id&&e.event==='mcp.delegation')).toHaveLength(5);
        const ref={sourceOperationId:'cancel-50'};
        const receipt=await direct('session_batch',{...args,operationId:ref.sourceOperationId,maxConcurrency:1});
        expect(await proxy('operation_cancel',ref)).toEqual({batchId:receipt.batchId,status:'cancellation_requested'});
        await vi.waitFor(async()=>expect((await direct('operation_status',ref)).status).toMatch(/^(cancelled|unknown)$/),
            {timeout:10000,interval:200});
        expect(await proxy('session_results',ref)).toEqual(await direct('session_results',ref));
        expect(model.count()).toBeLessThanOrEqual(6);
        expect(JSON.stringify(events)).not.toMatch(/private-batch|private-model-summary|batch-subject/i);
    } finally {
        model.restore();
        await post(client,'/api/mcp/grants',{action:'revoke',id});
    }
},40000);

it.runIf(process.env.NESTOS_TEST_PROXY_FILE)('compares one grant through real Cells WS and mutual TLS',async()=>{
    const grant=await post(client,'/api/mcp/grants',{action:'issue',clientId:'interop',sessionId,
        branch:'main',scopes:['session.catalog.read','session.read'],ttlSeconds:120});
    const {token,grant:{id}}=grant.body;
    const binding=await post(client,'/api/mcp/grants',{action:'bindProxy',operationId:crypto.randomUUID(),grantId:id,projectId:'demo'});
    expect(binding.status,JSON.stringify(events.filter(e=>e.event==='mcp.binding'))).toBe(200);
    expect(binding.body.token).not.toBe(token);
    const list=await post(client,'/api/mcp/grants',{action:'list'});
    expect(list.body.grants).toContainEqual(expect.objectContaining({id,proxyActive:true}));
    for(const [method,params] of vectors as [string,object][]) {
        const input={jsonrpc:'2.0',id:method.startsWith('notifications/')?undefined:7,method,params};
        const direct=await post(client,'/api/mcp',input,token);
        expect(await proxyCall(binding.body,input),method).toEqual(direct);
    }
    const input={jsonrpc:'2.0',id:1,method:'ping'};
    const concurrent=await Promise.all(Array.from({length:8},()=>proxyCall(binding.body,input)));
    expect(concurrent.every(reply=>reply.status===200)).toBe(true);
    expect((await proxyCall({...binding.body,token},input)).status).toBe(401);
    await post(client,'/api/mcp/grants',{action:'revoke',id});
    expect((await proxyCall(binding.body,input)).status).toBe(401);
    expect((await post(client,'/api/mcp',input,token)).status).toBe(401);
    expect(JSON.stringify(events)).not.toContain(binding.body.token);
},30000);

it.runIf(process.env.NESTOS_TEST_PROXY_FILE)('shares pending approvals and verified receipts across transports',async()=>{
    const {sessionId:target}=await runtime.superadmin!.createSessionDraft({title:'Review this target'});
    const grant=await post(client,'/api/mcp/grants',{action:'issue',clientId:'interop-review',sessionId,branch:'main',
        scopes:['session.catalog.read','session.archive.propose'],ttlSeconds:120});
    const {token,grant:{id}}=grant.body;
    const binding=await post(client,'/api/mcp/grants',{action:'bindProxy',operationId:crypto.randomUUID(),grantId:id,projectId:'demo'});
    const proxy=batchClient(binding.body),direct=batchClient(token);
    const args={path:'/sessions/'+target,operationId:'archive-once'};
    const pending=await proxy('fs_archive',args);
    expect(pending.status).toBe('pending_confirmation');
    expect(await direct('fs_archive',args)).toEqual(pending);
    expect(await proxy('fs_list',{path:'/sessions',view:'active'})).toMatchObject({items:expect.any(Array)});
    const requestId=pending.requestId;
    expect(pending.confirmationCode).toBe(requestId);
    expect((await runtime.superadmin!.store.getSession(target))?.archivedAt).toBeUndefined();
    const attack=await proxyCall(binding.body,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'operation_approve',arguments:{requestId}}});
    expect(attack.body.result.isError).toBe(true);
    expect((await confirmArchive(requestId)).status).toBe('succeeded');
    expect(await proxy('operation_receipt',{requestId})).toEqual(await direct('operation_receipt',{requestId}));
    await post(client,'/api/mcp/grants',{action:'revoke',id});
},30000);

function sizedPing(length:number) {
    const message={jsonrpc:'2.0',id:12,method:'ping',params:{_meta:{padding:''}}};
    message.params._meta.padding='a'.repeat(length-Buffer.byteLength(JSON.stringify(message)));
    return message;
}

it.runIf(process.env.NESTOS_TEST_PROXY_FILE)('enforces the same exact byte boundaries on both transports',async()=>{
    const grant=await post(client,'/api/mcp/grants',{action:'issue',clientId:'limits',sessionId,
        branch:'main',scopes:['session.read'],ttlSeconds:120});
    const {token,grant:{id}}=grant.body;
    const request={action:'bindProxy',operationId:crypto.randomUUID(),grantId:id,projectId:'demo'};
    expect((await post(client,'/api/mcp/grants',{...request,nativeSessionId:'same-id'})).status).toBe(403);
    const binding=await post(client,'/api/mcp/grants',request);
    expect(binding.status).toBe(200);
    const compare=async(input:object,status:number)=>{
        const direct=await post(client,'/api/mcp',input,token);
        expect(direct.status).toBe(status);
        expect(await proxyCall(binding.body,input)).toEqual(direct);
        return Buffer.byteLength(JSON.stringify(direct.body));
    };
    await compare(sizedPing(32768),200);
    await compare(sizedPing(32769),413);
    // Only the size of the provider result is synthetic. Both delivery paths use the actual gateway.
    const mock=vi.spyOn(await import('../src/http/mcp-protocol'),'processMcpMessage');
    try {
        const output={jsonrpc:'2.0',id:12,result:{text:''}};
        output.result.text='b'.repeat(1048576-Buffer.byteLength(JSON.stringify(output)));
        mock.mockResolvedValue(output as never);
        expect(await compare(sizedPing(100),200)).toBe(1048576);
        output.result.text+='x';
        await compare(sizedPing(100),413);
    } finally {mock.mockRestore();await post(client,'/api/mcp/grants',{action:'revoke',id});}
},30000);

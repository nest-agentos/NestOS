import {afterEach, expect, it, vi} from 'vitest';
import {workspaceRoot} from '@nestos/app-contracts';
import {sha256HexSync} from '@nestos/common';
import {mailLifecycle} from '../src/mail/lifecycle';
import type {ResourceContext} from '../src/resource-gateway/contracts';
import {invokeResource} from '../src/resource-gateway/gateway';
import {operationKey} from '../src/resource-gateway/state';
import {createDefaultSuperadminHostPort, type SuperadminAuditEntry} from '../src/superadmin/host-port';
import {textRuntime} from './helpers/text-runtime';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0)) await close();
});

async function setup() {
    const policy = {allowed:true};
    const verifyDelegation = vi.fn(async () => {if (!policy.allowed) throw new Error('revoked');});
    const recordAudit = vi.fn(async (_entry: SuperadminAuditEntry) => {});
    const connection = {id:'one',type:'google-mail',name:'Test',values:{},configuredSecrets:[]};
    const access = {snapshot:async () => ({types:[],connections:[connection]}), resolve:async () => ({refreshToken:'fixture'}),
        accessToken:async () => 'token', save:async () => {}, remove:async () => {}, register:() => {}};
    const fixture = await textRuntime(false, access, {...createDefaultSuperadminHostPort(),verifyDelegation,recordAudit});
    cleanup.push(fixture.close);
    const runtime = fixture.runtime, service = runtime.superadmin!;
    const {sessionId} = await service.createSessionDraft({title:'Delegated mail'});
    const context: ResourceContext = {runtime,userId:'admin',sessionId,branch:'main',revision:1,clientId:'external',grantId:'grant',
        signal:new AbortController().signal, scopes:['mail.list','mail.delete.propose','mail.trash.propose'],
        verify:verifyDelegation, require:() => {}};
    return {context, service, policy, recordAudit, verifyDelegation, fetch:fixture.fetch};
}

async function proposal(context: ResourceContext, google = false) {
    const query = {path:'/mail',limit:2,operationId:'select',...(google && {connection:'one'})};
    const {collectionId} = await invokeResource(context, operationKey(context,'select'), 'fs_query',query) as {collectionId:string};
    const input = {operationId:'delete',collectionId,action:google ? 'gmail_trash' : 'local_delete'};
    const {requestId} = await invokeResource(context, operationKey(context,'delete'), 'fs_delete',input) as {requestId:string};
    const card = (await context.runtime.superadmin!.getConfirmation(requestId))!;
    expect(card.items).toHaveLength(2);
    return {card, request:{requestId,expectedDigest:card.digest}};
}

async function local() {
    const fixture = await setup(), {vfs} = fixture.context.runtime;
    const files = await vfs.openFileSystem(workspaceRoot('emails'));
    const paths = ['/box/a.email','/box/b.email'];
    for (const path of paths) await files.driver.createFile({parentPath:'/box',name:path.split('/')[2],
        recursive:true,content:'Subject: '+path+'\n\nEvidence'});
    return {...fixture, paths, files, lifecycle:await mailLifecycle(vfs), ...await proposal(fixture.context)};
}

it('rechecks a delegated grant between human approval and background admission', async () => {
    const {service,policy,recordAudit,request,files,paths,lifecycle} = await local();
    recordAudit.mockImplementation(async event => {
        if (event.stage === 'approve' && event.result === 'approved') policy.allowed = false;
    });
    const receipt = await service.confirmAction({...request,background:true});
    expect(receipt).toMatchObject({status:'failed',items:[{code:'MCP_DELEGATION_DENIED'},{code:'MCP_DELEGATION_DENIED'}]});
    expect((await lifecycle.hidden(paths)).size).toBe(0);
    for (const path of paths) expect(await files.driver.exists(path)).toBe(true);
}, 30000);

it('releases the active local reservation if the grant is revoked before physical deletion', async () => {
    const {service,policy,request,files,paths,lifecycle} = await local();
    const remove = vi.spyOn(lifecycle,'remove');
    const unsubscribe = lifecycle.observe(() => {policy.allowed = false;});
    try {
        expect(await service.confirmAction({...request,background:true})).toMatchObject({status:'executing'});
        await service.confirmation.drain();
        const receipt = await service.confirmAction(request);
        expect(receipt).toMatchObject({status:'failed',items:[{code:'MCP_DELEGATION_DENIED'},{code:'MCP_DELEGATION_DENIED'}]});
        expect(remove).toHaveBeenCalledTimes(1);
        expect((await lifecycle.hidden(paths)).size).toBe(0);
        for (const path of paths) {
            expect(await files.driver.exists(path)).toBe(true);
            expect(await lifecycle.suppressed(path)).toBe(false);
        }
    } finally {unsubscribe();}
}, 30000);

it('does not start another local deletion if access is withdrawn after committing the first item', async () => {
    const {service,policy,request,files,paths,lifecycle} = await local();
    const remove = lifecycle.remove.bind(lifecycle);
    vi.spyOn(lifecycle,'remove').mockImplementation(async (input, authorize) => {
        await remove(input, authorize);
        policy.allowed = false;
    });
    const receipt = await service.confirmAction(request);
    expect(receipt).toMatchObject({status:'partial',items:[{status:'succeeded'},{status:'failed',code:'MCP_DELEGATION_DENIED'}]});
    expect(await service.confirmAction(request)).toEqual(receipt);
    expect(lifecycle.remove).toHaveBeenCalledTimes(1);
    expect((await Promise.all(paths.map(path => files.driver.exists(path)))).filter(Boolean)).toHaveLength(1);
}, 30000);

it('preserves a committed result and blocks the next pending operation on restart with revoked access', async () => {
    const {service,policy,request,card,paths,lifecycle,files,context} = await local();
    await service.store.updateConfirmation(request.requestId, row => ({...row!,status:'confirmed',confirmedAt:Date.now(),
        confirmedBy:'admin',background:true,items:card.items.map(item => ({...item,dispatchStarted:true}))}));
    const inputs = card.items.map(item => ({path:paths.find(path => sha256HexSync(path) === item.target.id)!,
        operationId:item.operationId,sessionId:context.sessionId,confirmationId:request.requestId,
        batch:true,delegated:true,revision:String(item.expectedRevisions.controlRevision)}));
    await lifecycle.admitBatch(inputs, card.operationId, async () => {});
    await lifecycle.remove(inputs[0], async () => {});
    policy.allowed = false;
    await service.confirmation.recover();
    await service.confirmation.drain();
    expect(await service.confirmAction(request)).toMatchObject({status:'partial',
        items:[{status:'succeeded'},{status:'failed',code:'MCP_DELEGATION_DENIED'}]});
    expect(await files.driver.exists(inputs[0].path)).toBe(false);
    expect(await files.driver.exists(inputs[1].path)).toBe(true);
    expect((await lifecycle.hidden(paths)).size).toBe(0);
}, 30000);

it('prevents scheduled maintenance from deleting mail after an interrupted write loses authorization', async () => {
    const {service,policy,request,files,paths,lifecycle,verifyDelegation} = await local();
    await service['mailMaintenance'];
    const remove = vi.spyOn(files.driver,'delete').mockRejectedValue(new Error('offline'));
    const receipt = await service.confirmAction(request);
    expect(receipt.items.map(item => item.status)).toEqual(['unknown','unknown']);
    expect((await lifecycle.hidden(paths)).size).toBe(2);
    remove.mockRestore();
    policy.allowed = false;
    verifyDelegation.mockClear();
    service['maintainMail']();
    await service['mailMaintenance'];
    expect(verifyDelegation).toHaveBeenCalledTimes(2);
    expect((await lifecycle.hidden(paths)).size).toBe(0);
    for (const path of paths) expect(await files.driver.exists(path)).toBe(true);
}, 30000);

it.each(['preflight','accepted'])('rechecks every Gmail mutation when access is withdrawn at %s', async stage => {
    const {context,service,policy,fetch} = await setup(), writes:string[] = [];
    fetch.mockImplementation(async (url, options) => {
        const target = new URL(String(url)), path = target.pathname.split('/messages/')[1];
        if (target.pathname.endsWith('/profile')) return Response.json({emailAddress:'me@example.org'});
        if (!path) return Response.json({messages:[{id:'a'},{id:'b'}]});
        const id = path.split('/')[0];
        if (target.searchParams.get('format') === 'minimal' && stage === 'preflight') policy.allowed = false;
        if (options?.method === 'POST') {writes.push(id); policy.allowed = false;}
        return Response.json({id,threadId:id,historyId:'1',internalDate:'123',payload:{headers:[]}});
    });
    const {request} = await proposal(context, true);
    const receipt = await service.confirmAction(request);
    expect(writes).toHaveLength(stage === 'accepted' ? 1 : 0);
    const denied = {status:'failed',code:'MCP_DELEGATION_DENIED'};
    const first = stage === 'accepted' ? {status:'succeeded',resultRef:{id:writes[0]}} : denied;
    expect(receipt.items).toMatchObject([first,denied]);
    expect(await service.confirmAction(request)).toEqual(receipt);
    expect(writes).toHaveLength(stage === 'accepted' ? 1 : 0);
}, 30000);

import {afterEach, expect, it} from 'vitest';
import {workspaceRoot} from '@nestos/app-contracts';
import type {ResourceContext} from '../src/resource-gateway/contracts';
import {invokeResource} from '../src/resource-gateway/gateway';
import {operationKey} from '../src/resource-gateway/state';
import {createDefaultSuperadminHostPort} from '../src/superadmin/host-port';
import {textRuntime} from './helpers/text-runtime';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of cleanup.splice(0)) await close();});

async function setup() {
    const policy = {allowed:true};
    const verify = async () => {if (!policy.allowed) throw new Error('revoked');};
    const connection = {id:'one',type:'google-mail',name:'Test',values:{},configuredSecrets:[]};
    const access = {snapshot:async () => ({types:[],connections:[connection]}), resolve:async () => ({refreshToken:'fixture'}),
        accessToken:async () => 'token', save:async () => {}, remove:async () => {}, register:() => {}};
    const {runtime,close,fetch} = await textRuntime(false,access,
        {...createDefaultSuperadminHostPort(),verifyDelegation:verify,recordAudit:async () => {}});
    cleanup.push(close);
    const service = runtime.superadmin!, {sessionId} = await service.createSessionDraft({title:'Mail archive'});
    const context: ResourceContext = {runtime,userId:'admin',sessionId,branch:'main',revision:1,clientId:'external',grantId:'grant',
        signal:new AbortController().signal,scopes:['mail.list','mail.archive.propose'],verify,require:() => {}};
    let queryId = 0;
    const query = (options:Record<string,unknown>) => {
        const operationId = 'archive-query-' + ++queryId;
        return invokeResource(context,operationKey(context,operationId),'fs_query',
            {path:'/mail',...options,operationId}) as Promise<{collectionId:string;selected:number}>;
    };
    const propose = async (collectionId:string, operationId:string, archived = true) => {
        const action = archived ? 'fs_archive' : 'fs_restore';
        const {requestId} = await invokeResource(context,operationKey(context,operationId),action,
            {path:'/mail/collections/'+collectionId,operationId}) as {requestId:string};
        const card = (await service.getConfirmation(requestId))!;
        return {card,commit:() => service.confirmAction({requestId,expectedDigest:card.digest})};
    };
    return {runtime,policy,query,propose,fetch};
}

it('rejects a partial thread and rechecks the exact frozen membership on approval', async () => {
    const {runtime,query,propose} = await setup();
    const files = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
    const add = (name:string) => files.driver.createFile({parentPath:'/box',name:name+'.email',recursive:true,
        content:'Subject: Status\nFrom: sender@example.test\n\nEvidence '+name});
    await add('first');
    await add('second');
    const partial = await query({limit:1});
    await expect(propose(partial.collectionId,'partial')).rejects.toMatchObject({code:'MAIL_THREAD_INCOMPLETE'});
    const full = await query({limit:2});
    const {card,commit} = await propose(full.collectionId,'complete');
    expect(card.items).toHaveLength(1);
    expect(card.items[0].targetTitle).toContain('×2');
    expect(card.items[0].mailPreview).toMatchObject({action:'archive',source:'local',subject:'Status'});
    await add('late');
    expect(await commit()).toMatchObject({status:'conflict',items:[{code:'MAIL_MESSAGE_CHANGED'}]});
    expect((await query({view:'archived'})).selected).toBe(0);
    expect((await query({view:'active'})).selected).toBe(3);
},30000);

async function gmail() {
    const fixture = await setup();
    const state = {account:'me@example.org',historyId:'7',inbox:true,revoke:false,lose:false,commit:true};
    const writes:unknown[] = [];
    fixture.fetch.mockImplementation(async (url,options) => {
        const target = new URL(String(url));
        if (target.pathname.endsWith('/profile')) return Response.json({emailAddress:state.account});
        if (target.pathname.endsWith('/messages')) return Response.json({messages:[{id:'m'}]});
        if (state.revoke && target.searchParams.get('format') === 'minimal') fixture.policy.allowed = false;
        if (options?.method === 'POST') {
            expect(target.pathname.endsWith('/messages/m/modify')).toBe(true);
            const body = JSON.parse(options.body);
            writes.push(body);
            if (state.commit) {
                state.inbox = !!body.addLabelIds;
                state.historyId = String(Number(state.historyId)+1);
            }
            if (state.lose) throw new Error('offline');
        }
        return Response.json({id:'m',threadId:'t',historyId:state.historyId,internalDate:'123',
            labelIds:state.inbox ? ['INBOX'] : [],payload:{headers:[{name:'Subject',value:'Status'}]}});
    });
    const prepare = async (archived = true) => {
        const row = await fixture.query({connection:'one',view:archived ? 'active' : 'archived'});
        return fixture.propose(row.collectionId,archived ? 'archive' : 'restore',archived);
    };
    return {prepare,state,writes,service:fixture.runtime.superadmin!};
}

it('presents the Gmail mailbox, moves only the selected message and restores only the INBOX label',async () => {
    const {prepare,writes} = await gmail();
    const archive = await prepare();
    expect(archive.card.items[0].mailPreview).toMatchObject({account:'me@example.org',action:'archive',source:'gmail',
        subject:'Status',messageId:'m'});
    expect(writes).toEqual([]);
    expect((await archive.commit()).status).toBe('succeeded');
    const restore = await prepare(false);
    expect(restore.card.items[0].mailPreview?.action).toBe('inbox');
    expect((await restore.commit()).status).toBe('succeeded');
    expect(writes).toEqual([{removeLabelIds:['INBOX']},{addLabelIds:['INBOX']}]);
},30000);

it.each(['account','history','revoked'])('blocks Gmail changes on %s drift after approval',async scenario => {
    const {prepare,state,writes} = await gmail();
    const {commit} = await prepare();
    if (scenario === 'account') state.account = 'other@example.org';
    if (scenario === 'history') state.historyId = '8';
    if (scenario === 'revoked') state.revoke = true;
    const receipt = await commit();
    const codes = {account:'GMAIL_CONNECTION_CHANGED',history:'MAIL_MESSAGE_CHANGED',revoked:'MCP_DELEGATION_DENIED'};
    expect(receipt.items[0].code).toBe(codes[scenario as keyof typeof codes]);
    expect(writes).toEqual([]);
},30000);

it.each([true,false])('only reads after a lost Gmail response with mutation applied=%s',async applied => {
    const {prepare,state,writes} = await gmail();
    const {commit} = await prepare();
    state.lose = true;
    state.commit = applied;
    const receipt = await commit();
    expect(receipt.status).toBe(applied ? 'succeeded' : 'unknown');
    expect(await commit()).toEqual(receipt);
    expect(writes).toHaveLength(1);
},30000);

it.each([true,false])('recovers a dispatched archive by reading the resulting state, applied=%s',async applied => {
    const {prepare,state,writes,service} = await gmail();
    const {card,commit} = await prepare();
    await service.store.updateConfirmation(card.requestId, current => ({...current!, status:'confirmed',
        confirmedAt:Date.now(), confirmedBy:'admin', items:card.items.map(item => ({...item,dispatchStarted:true}))}));
    if (applied) {state.historyId = '8'; state.inbox = false;}
    await service.confirmation.recover();
    expect((await commit()).status).toBe(applied ? 'succeeded' : 'unknown');
    expect(writes).toEqual([]);
},30000);

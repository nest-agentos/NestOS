import {expect,it,vi,afterEach} from 'vitest';
import {workspaceRoot} from '@nestos/app-contracts';
import {checkResourceGrant,invokeResource} from '../src/resource-gateway/gateway';
import {resourceTools} from '../src/resource-gateway/catalog';
import {operationKey} from '../src/resource-gateway/state';
import type {ResourceContext} from '../src/resource-gateway/contracts';
import {createDefaultSuperadminHostPort} from '../src/superadmin/host-port';
import {response,textRuntime} from './helpers/text-runtime';

const releases:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const release of releases.splice(0))await release();});
const scopes=['session.read','files.read','mail.list','mail.read','mail.delete.propose','analysis.run'];
async function setup(google=false) {
    const access={snapshot:async()=>({types:[],connections:[{id:'one',type:'google-mail',name:'Test'}]}),
        accessToken:async()=>'fixture',resolve:async()=>({refreshToken:'test'})};
    const verifyDelegation=vi.fn(async()=>{}), recordAudit=vi.fn(async()=>{});
    const host={...createDefaultSuperadminHostPort(),verifyDelegation,recordAudit};
    const run=await textRuntime(false,google?access as never:undefined,host);
    releases.push(run.close);
    const {runtime}=run;
    const {sessionId}=await runtime.superadmin!.createSessionDraft({title:'Resource test'});
    const filesRevision=await checkResourceGrant(runtime,'admin',sessionId,'main',scopes);
    const revoke=new AbortController(),dispose=vi.fn(),disconnect=new AbortController();
    const retainTask=vi.fn(async()=>({signal:revoke.signal,verify:async()=>revoke.signal.throwIfAborted(),dispose}));
    const ctx:ResourceContext={userId:'admin',clientId:'client',grantId:'grant',runtime,sessionId,branch:'main',
        filesRevision,revision:1,signal:disconnect.signal,retainTask,scopes,verify:async()=>disconnect.signal.throwIfAborted(),require:()=>{}};
    const mail=await runtime.vfs.openFileSystem(workspaceRoot('emails'));
    await mail.driver.createFile({parentPath:'/sample',name:'one.email',recursive:true,content:'Subject: First\n\nalpha'});
    return {run,ctx,verifyDelegation,recordAudit,dispose,revoke,disconnect,retainTask};
}
const call=(ctx:ResourceContext,name:string,args:Record<string,unknown>)=>
    invokeResource(ctx,operationKey(ctx,args.operationId),name,args) as Promise<any>;
const selection={operationId:'select-1',path:'/mail',limit:1};

it('binds snapshots to one grant and approves the exact selection only once',async()=>{
    const {ctx,recordAudit}=await setup();
    const result=await call(ctx,'fs_query',selection);
    expect(result).toMatchObject({selected:1,selectionComplete:true});
    const {collectionId}=result;
    const body={path:'/mail/collections/'+collectionId+'/0/body'};
    expect((await call(ctx,'fs_read',body)).items[0]).toMatchObject({body:'alpha'});
    await expect(call({...ctx,grantId:'other'},'fs_read',body)).rejects.toThrow();
    await expect(call({...ctx,scopes:['mail.list']},'fs_read',body)).rejects.toThrow();
    await expect(call(ctx,'fs_query',{...selection,limit:2})).rejects.toThrow('RESOURCE_OPERATION_CONFLICT');
    const args={action:'local_delete',operationId:'del',collectionId};
    const pending=await call(ctx,'fs_delete',args);
    expect(pending).toMatchObject({status:'pending_confirmation',matched:1});
    expect(await call(ctx,'fs_delete',args)).toEqual(pending);
    const svc=ctx.runtime.superadmin!,requestId=pending.requestId;
    const expectedDigest=(await svc.getConfirmation(requestId))!.digest;
    const confirmed=await svc.confirmAction({requestId,expectedDigest});
    expect(confirmed.status).toBe('succeeded');
    expect(await call(ctx,'fs_delete',args)).toMatchObject({requestId,status:'succeeded'});
    expect(await call(ctx,'operation_status',{sourceOperationId:'del'})).toMatchObject({requestId,status:'succeeded'});
    expect(await svc.confirmAction({requestId,expectedDigest})).toEqual(confirmed);
    expect(await call(ctx,'operation_receipt',{requestId})).toMatchObject({status:'succeeded'});
    await expect(call({...ctx,grantId:'other'},'operation_receipt',{requestId})).rejects.toThrow();
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({event:'mcp.operation',stage:'dispatch'}));
},30000);

it.each(['revoked','audit outage'])('does not delete when approval encounters %s',async reason=>{
    const {ctx,recordAudit,verifyDelegation}=await setup();
    const {collectionId}=await call(ctx,'fs_query',selection);
    const {requestId}=await call(ctx,'fs_delete',{action:'local_delete',operationId:'del',collectionId});
    const svc=ctx.runtime.superadmin!,expectedDigest=(await svc.getConfirmation(requestId))!.digest;
    if(reason==='revoked')verifyDelegation.mockRejectedValue(new Error('revoked'));
    else recordAudit.mockRejectedValue(new Error('audit outage'));
    await expect(svc.confirmAction({requestId,expectedDigest})).rejects.toThrow(reason);
    expect((await svc.getConfirmation(requestId))?.status).toBe('pending');
    expect(await call(ctx,'fs_query',{...selection,operationId:'check'})).toMatchObject({selected:1});
},30000);

it('limits discovery, rejects forged identities, unsafe paths and other principals',async()=>{
    const {ctx}=await setup();
    const remove=resourceTools(ctx).find(tool=>tool.name==='fs_delete');
    expect(remove?.inputSchema.properties.action.enum).toEqual(['local_delete']);
    await expect(call({...ctx,userId:'other'},'fs_list',{path:'/'})).rejects.toThrow();
    const minimal={...ctx,scopes:['session.read']};
    expect(resourceTools(minimal).map(t=>t.name)).not.toContain('fs_delete');
    const catalog=resourceTools({...minimal,scopes:['session.read','session.archive.propose']});
    expect(JSON.stringify(catalog)).not.toMatch(/mail|swarms|sender|subject|batchId/);
    expect(catalog.find(t=>t.name==='fs_archive')?.description).toContain('/sessions/{id}');
    for(const path of ['/mail','/../mail','/sessions/%2e%2e','/sessions//foo','/sessions/other/status.json','/etc'])
        await expect(call(minimal,'fs_list',{path})).rejects.toThrow();
    await expect(call(ctx,'fs_list',{path:'/',userId:'admin'})).rejects.toThrow();
    await expect(checkResourceGrant(ctx.runtime,'other',ctx.sessionId,ctx.branch,scopes)).rejects.toThrow();
    await expect(checkResourceGrant(ctx.runtime,ctx.userId,ctx.sessionId,'other',scopes)).rejects.toThrow();
},30000);

it('freezes an attachment and uses an isolated child, replaying its existing summary',async()=>{
    const {ctx,run,dispose}=await setup();
    const owner=await ctx.runtime.sessionFiles.acquireFiles(ctx.sessionId,'/');
    try {await owner.context.fs.driver.createFile({parentPath:'/attachments',name:'example.txt',content:'private report'});}
    finally {await owner.release();}
    const snapshot=await call(ctx,'collection_create',{path:'/files/attachments',operationId:'files'});
    expect(snapshot.selected).toBe(1);
    const input={operationId:'summarize',collectionId:snapshot.collectionId,prompt:'Summarize'};
    const accepted=await call(ctx,'session_batch',input);
    expect(accepted).toMatchObject({status:'accepted',operationId:input.operationId,total:1,groups:1});
    await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(1),{timeout:12000});
    const result=await call(ctx,'session_results',{batchId:accepted.batchId});
    expect(result).toMatchObject({completed:1,failed:0});
    expect(result.groups[0]).toMatchObject({trust:'untrusted',classification:'sensitive',source:'analysis_child'});
    expect(await call(ctx,'session_batch',input)).toEqual(accepted);
    await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(2),{timeout:12000});
    expect(run.fetch).toHaveBeenCalledTimes(1);
    expect(await call(ctx,'operation_status',{sourceOperationId:'summarize'})).toMatchObject({completed:1});
    await expect(call({...ctx,grantId:'other'},'operation_status',{sourceOperationId:'summarize'})).rejects.toThrow();
    await expect(call(ctx,'operation_cancel',{sourceOperationId:'summarize',batchId:result.batchId})).rejects.toThrow();
    await expect(checkResourceGrant(ctx.runtime,ctx.userId,result.groups[0].childSessionId,'main',scopes)).rejects.toThrow();
},30000);

it('can discover and stop a running mail batch before its first child returns',async()=>{
    const {ctx,run,dispose,retainTask}=await setup();
    const {collectionId}=await call(ctx,'fs_query',selection);
    const operationId='running', lookup={sourceOperationId:operationId};
    let release!:()=>void;
    const latch=new Promise<void>(resolve=>{release=resolve;});
    const auditChild=vi.fn((_task:string,_batch:string,_child:string)=>latch);
    const args={operationId,collectionId,prompt:'Summarize'};
    const job=await call({...ctx,auditChild},'session_batch',args);
    try {
        await vi.waitFor(()=>expect(auditChild).toHaveBeenCalledTimes(1),{timeout:5000});
        const [,batchId]=auditChild.mock.calls[0];
        expect(await call(ctx,'operation_status',lookup)).toMatchObject({batchId,completed:0,total:1});
        expect(await call(ctx,'session_batch',args)).toEqual(job);
        expect(retainTask).toHaveBeenCalledTimes(1);
        await expect(call(ctx,'session_batch',{...args,operationId:'another'})).rejects.toThrow('SESSION_BATCH_BUSY');
        await expect(call(ctx,'session_batch',{...args,prompt:'another'})).rejects.toThrow('RESOURCE_OPERATION_CONFLICT');
        expect(await call(ctx,'operation_cancel',lookup)).toMatchObject({status:'cancellation_requested'});
    } finally {release();}
    await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(1));
    expect(run.fetch).not.toHaveBeenCalled();
    await expect(call(ctx,'session_batch',args)).rejects.toThrow('SESSION_BATCH_CANCELLED');
},30000);

function gmailInbox() {
    const posted:string[]=[], messages=Array.from({length:50},(_,i)=>({id:'m'+i}));
    const handle=async(raw:unknown,init:{method:string;body:string})=>{
        const url=new URL(String(raw));
        if (url.hostname!=='gmail.googleapis.com') {
            expect(JSON.parse(init.body).tools??[]).toHaveLength(0);
            return response('Summary');
        }
        if(url.pathname.endsWith('/profile'))return Response.json({emailAddress:'me@example.org'});
        const target=url.pathname.split('/messages/')[1];
        if (!target) return Response.json({messages});
        const [id,action]=target.split('/');
        if(action==='trash' && init.method==='POST') {
            posted.push(id);
            return Response.json({id,labelIds:['TRASH']});
        }
        return Response.json({id,threadId:id,historyId:'1',internalDate:String(1000-Number(id.slice(1))),
            payload:{headers:[{name:'Subject',value:'Report '+id}],mimeType:'text/plain',body:{data:btoa('Evidence '+id)}}});
    };
    return {handle,posted};
}

it('freezes 50 Gmail messages, records five children and waits for the owner before trashing',async()=>{
    const {ctx,run,dispose}=await setup(true);
    const {handle,posted}=gmailInbox();
    run.fetch.mockImplementation(handle);
    const auditChild=vi.fn(async(_task:string,_batch:string,_child:string)=>{});
    const manager={...ctx,auditChild,scopes:[...scopes,'mail.trash.propose']};
    const {collectionId,selected}=await call(manager,'fs_query',{...selection,connection:'one',limit:50});
    expect(selected).toBe(50);
    const input={collectionId,operationId:'analyze',mode:'full',prompt:'Summarize',batchSize:10,maxConcurrency:5};
    const disconnect=new AbortController();
    const accepted=await call({...manager,signal:disconnect.signal,verify:async()=>disconnect.signal.throwIfAborted()},'session_batch',input);
    expect(accepted).toMatchObject({status:'accepted',operationId:'analyze',total:50,groups:5});
    disconnect.abort();
    await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(1),{timeout:25000});
    const result=await call(manager,'session_results',{sourceOperationId:'analyze'});
    expect(result).toMatchObject({completed:50,failed:0,unknown:0});
    const workbench=await ctx.runtime.superadmin!.readAnalysisProgress(ctx.sessionId,'main');
    expect(workbench).toMatchObject({status:'completed',batchId:accepted.batchId,total:50,completed:50});
    expect(JSON.stringify(workbench)).not.toMatch(/summary|grantId|shardDigest|Subject|Evidence/);
    await expect(ctx.runtime.superadmin!.readAnalysisProgress(ctx.sessionId,'other')).rejects.toThrow();
    expect(new Set(auditChild.mock.calls.map(row=>row[2])).size).toBe(5);
    const deletion={collectionId,operationId:'trash',action:'gmail_trash'};
    await expect(call(ctx,'fs_delete',deletion)).rejects.toThrow();
    const {requestId,status}=await call(manager,'fs_delete',deletion);
    expect(status).toBe('pending_confirmation');
    expect(posted).toHaveLength(0);
    const svc=ctx.runtime.superadmin!,expectedDigest=(await svc.getConfirmation(requestId))!.digest;
    await svc.confirmAction({requestId,expectedDigest});
    expect(await call(manager,'operation_receipt',{requestId})).toMatchObject({matched:50,status:'succeeded'});
    run.fetch.mockClear();
    expect(await call(manager,'fs_delete',deletion)).toMatchObject({requestId,status:'succeeded'});
    expect(run.fetch).not.toHaveBeenCalled();
    expect(posted).toHaveLength(50);
    expect(new Set(posted).size).toBe(50);
},35000);

it('aborts dependent tasks on grant revocation and refuses to retain a missing lease',async()=>{
    const {ctx,run,revoke,dispose}=await setup();
    const {collectionId}=await call(ctx,'fs_query',selection);
    const input={collectionId,operationId:'revoke-test',prompt:'Summarize'};
    await expect(call({...ctx,retainTask:undefined},'session_batch',input)).rejects.toThrow('SESSION_BATCH_LEASE_UNAVAILABLE');
    await call({...ctx,auditChild:async()=>revoke.abort()},'session_batch',input);
    await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(1));
    expect(run.fetch).not.toHaveBeenCalled();
    const progress=await ctx.runtime.superadmin!.readAnalysisProgress(ctx.sessionId,'main');
    expect(progress).toMatchObject({status:'interrupted',completed:0});
},30000);

it('records a changed message by its frozen index and excludes it from the child material',async()=>{
    const {ctx,run,dispose}=await setup(true);
    const {handle}=gmailInbox();
    run.fetch.mockImplementation(async(raw,init)=>{
        if(String(raw).includes('messages/m2?format=full'))return Response.json({id:'m2',historyId:'2'});
        if(!String(raw).includes('gmail.googleapis.com'))expect(init.body).not.toContain('Evidence m2');
        return handle(raw,init);
    });
    const {collectionId}=await call(ctx,'fs_query',{...selection,connection:'one',limit:5});
    const {batchId}=await call(ctx,'session_batch',{collectionId,operationId:'changed',mode:'full',prompt:'Summarize'});
    await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(1),{timeout:12000});
    expect(await call(ctx,'session_results',{batchId})).toMatchObject({total:5,completed:4,failed:1,conflicts:1,status:'partial',
        groups:[{conflicts:[{index:2,code:'MAIL_MESSAGE_CHANGED'}]}]});
},30000);

it('runs identical 50-message snapshots with one and five slots without reselecting mail',async()=>{
    const {ctx,run,dispose}=await setup(true);
    const {handle}=gmailInbox();
    let current=0,peak=0,models=0,searches=0,reads=0;
    run.fetch.mockImplementation(async(raw,init)=>{
        const url=new URL(String(raw));
        if(url.hostname==='gmail.googleapis.com') {
            if(url.pathname.endsWith('/messages'))searches++;
            if(url.searchParams.get('format')==='full')reads++;
            return handle(raw,init);
        }
        peak=Math.max(peak,++current);models++;
        try {await new Promise(resolve=>setTimeout(resolve,160));return await handle(raw,init);}
        finally {current--;}
    });
    const {collectionId}=await call(ctx,'fs_query',{...selection,connection:'one',limit:50});
    for(const slots of [1,5]) {
        current=peak=models=reads=0;dispose.mockClear();
        const started=performance.now(),operationId='width-'+slots;
        const args={collectionId,operationId,mode:'full',prompt:'Summarize',batchSize:10,maxConcurrency:slots};
        const ack=await call(ctx,'session_batch',args),ackMs=performance.now()-started;
        expect(ack).toMatchObject({status:'accepted',total:50,groups:5});
        await vi.waitFor(()=>expect(dispose).toHaveBeenCalledTimes(1),{timeout:13000});
        const result=await call(ctx,'operation_status',{sourceOperationId:operationId});
        expect(result).toMatchObject({status:'completed',total:50,completed:50});
        expect({models,reads,searches}).toEqual({models:5,reads:50,searches:1});
        expect(peak).toBeLessThanOrEqual(slots);
        if(slots>1)expect(peak).toBeGreaterThan(1);
        console.info(JSON.stringify({operation:'mcp.analysis.comparison',slots,peak,models,reads,searches,
            ackMs:Math.round(ackMs),durationMs:Math.round(performance.now()-started)}));
    }
},35000);

async function approve(ctx:ResourceContext,requestId:string) {
    const service=ctx.runtime.superadmin!;
    const expectedDigest=(await service.getConfirmation(requestId))!.digest;
    const receipt=await service.confirmAction({requestId,expectedDigest});
    expect(receipt.status).toBe('succeeded');
    expect(await service.confirmAction({requestId,expectedDigest})).toEqual(receipt);
}
it('keeps the old session grant narrow and makes scoped archive and restore reversible via a separate supervisor',async()=>{
    const {ctx}=await setup(), svc=ctx.runtime.superadmin!;
    const {sessionId}=await svc.createSessionDraft({title:'Another supervisor'});
    const path='/sessions/'+sessionId;
    const manager={...ctx, scopes:['session.catalog.read','session.archive.propose']};
    const list=(view:string)=>call(manager,'fs_list',{path:'/sessions',view});
    const args={path,operationId:'archive-session'};
    expect((await call(ctx,'fs_list',{path:'/sessions'})).items).toHaveLength(1);
    await expect(call(ctx,'fs_archive',args)).rejects.toThrow();
    expect((await list('active')).items).toHaveLength(2);
    await expect(call(manager,'fs_read',{path:path+'/status.json'})).rejects.toThrow();
    const proposal=await call(manager,'fs_archive',args);
    expect(proposal).toMatchObject({archived:true,status:'pending_confirmation',matched:1});
    expect((await list('archived')).items).toHaveLength(0);
    await approve(manager,proposal.requestId);
    expect(await list('archived')).toMatchObject({items:[{path,archived:true}]});
    expect((await call(manager,'fs_archive',args)).status).toBe('succeeded');
    await expect(call(manager,'fs_restore',args)).rejects.toThrow('RESOURCE_OPERATION_CONFLICT');
    const restore=await call(manager,'fs_restore',{path,operationId:'restore-session'});
    await approve(manager,restore.requestId);
    expect((await list('archived')).items).toHaveLength(0);
    expect((await list('all')).items).toHaveLength(2);
    await expect(call(manager,'fs_archive',{...args,path:'/sessions/'+ctx.sessionId,operationId:'self'})).rejects.toThrow();
},30000);

it('archives local mail by exact thread and restores it with a fresh archived selection',async()=>{
    const {ctx}=await setup();
    const manager={...ctx,scopes:['mail.list','mail.archive.propose']};
    await expect(call(manager,'fs_query',{path:'/mail'})).rejects.toMatchObject({code:'INVALID_OPERATION_ID'});
    let next=0;
    const query=(view:string)=>call(manager,'fs_query',{path:'/mail',view,operationId:'select-'+ ++next});
    const {collectionId}=await query('active');
    const path='/mail/collections/'+collectionId;
    const pending=await call(manager,'fs_archive',{path,operationId:'archive-local'});
    expect(pending).toMatchObject({archived:true,status:'pending_confirmation',matched:1});
    expect((await query('archived')).selected).toBe(0);
    await approve(manager,pending.requestId);
    const archived=await query('archived');
    expect(archived.selected).toBe(1);
    expect((await query('active')).selected).toBe(0);
    const restore=await call(manager,'fs_restore',{path:'/mail/collections/'+archived.collectionId,operationId:'restore-local'});
    expect(restore).toMatchObject({archived:false,status:'pending_confirmation',matched:1});
    await approve(manager,restore.requestId);
    expect((await query('active')).selected).toBe(1);
    expect((await query('archived')).selected).toBe(0);
    expect(resourceTools(manager).map(t=>t.name)).not.toContain('fs_delete');
},30000);

it('refuses unbound archive commands, forged generic proposals and post-preview revocation',async()=>{
    const {ctx,verifyDelegation}=await setup(), service=ctx.runtime.superadmin!;
    for(const scope of ['session.archive.propose','swarm.archive.propose','mail.archive.propose']) {
        await expect(checkResourceGrant(ctx.runtime,ctx.userId,ctx.sessionId,ctx.branch,[scope])).rejects.toThrow();
    }
    const {sessionId}=await service.createSessionDraft({title:'Archive target'});
    const manager={...ctx,scopes:['session.catalog.read','session.archive.propose']};
    const target={kind:'session' as const,id:sessionId,scope:'user:admin',parentId:ctx.sessionId};
    await expect(service.proposeAction({sessionId:ctx.sessionId,action:'session.archive',target,params:{archived:true}})).rejects.toThrow();
    const args={operationId:'archive',path:'/sessions/'+sessionId};
    const {requestId}=await call(manager,'fs_archive',args);
    verifyDelegation.mockRejectedValue(new Error('revoked'));
    const expectedDigest=(await service.getConfirmation(requestId))!.digest;
    await expect(service.confirmAction({requestId,expectedDigest})).rejects.toThrow('revoked');
    expect((await service.store.getSession(sessionId))?.archivedAt).toBeUndefined();
    await expect(call(manager,'fs_query',{path:'/sessions',view:'unsupported'})).rejects.toThrow();
    await expect(call(manager,'fs_archive',{...args,path:'/sessions/../private'})).rejects.toThrow();
},30000);

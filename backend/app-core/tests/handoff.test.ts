import {sessionDirectoryStorage} from "@nestos/llm-session";
import {afterEach,expect,it,vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime} from '../src/runtime/create-application-runtime';
import {handoffStore,saveSessionBlackboardDataset} from '../src/session/blackboard';
import {snapshotMaterial} from '../src/rooms/workflow-kanban-handoff';
import {ProposalConfirmationService} from '../src/kanban/proposal-confirmation';

const closes:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of closes.splice(0))await close();});

async function fixture(){
    let writable=true;
    const runtime=await createApplicationRuntime({backend:new MemoryBackend(),moduleAuthorization:action=>{if(!writable&&action==="tools.use")throw new Error("revoked");},startupMode:'interactive',digitalTwinAutoStart:false});
    closes.push(()=>runtime.dispose());
    const sessionId=await runtime.sessionRepository.createSession('handoff'),branch='main',boardId='demo';
    await runtime.kernel.kernel.createSession({id:sessionId,storage:sessionDirectoryStorage(sessionId)});
    const client=runtime.kanban!,api=runtime.sessionHandoffs!;
    await client.create({id:boardId,title:'Demo',scope:{kind:'system'},members:[{kind:'human',id:'admin',responsibility:'Review',roles:['worker','coordinator']}]});
    const publish=(markdown:string)=>saveSessionBlackboardDataset(runtime.kernel.kernel,sessionId,branch,{
        id:'plan',title:'Plan',markdown,kind:'document',view:'document',complete:true,items:[],createdAt:Date.now(),toolId:'session_blackboard_publish'});
    const {revision}=await publish('- [ ] A\n- [ ] B');
    const input={sessionId,branch,boardId,operationId:'op',datasetId:'plan',revision,selectedTaskIndices:[1]};
    return {runtime,client,api,input,publish,projects:runtime.projects,revoke:()=>{writable=false;}};
}

it.each(['decision','task'] as const)('creates one manual %s only after approval',async targetKind=>{
    const {api,client,input}=await fixture();
    const p=await api.proposeHandoff({...input,targetKind});
    expect(p.content).toBe('- [ ] B');
    const req={...input,action:'confirm' as const,requestId:p.requestId,digest:p.digest};
    await expect(api.respondHandoff({...req,digest:'bad'})).rejects.toMatchObject({code:'HANDOFF_CHANGED'});
    expect((await client.read(input.boardId)).items).toHaveLength(0);
    const link=await api.respondHandoff(req);
    expect(await api.respondHandoff(req)).toEqual(link);
    const [row]=await api.linkedStatus(input);
    expect(row.title).toBe('Plan');
    if(targetKind==='task'){
        const summary=await api.linkedBlackboard(input.boardId,link!.id);
        expect(summary).toMatchObject({title:'Plan',review:'proposed'});
        expect(summary).not.toHaveProperty('markdown');
    }
    expect(row.status).toBe(targetKind==='decision'?'draft':'backlog');
    await expect(api.proposeHandoff({...input,targetKind})).rejects.toMatchObject({code:'HANDOFF_ALREADY_LINKED'});
});

it('requires a fresh review after edits and allows dismissal',async()=>{
    const {api,input,publish}=await fixture();
    const p=await api.proposeHandoff(input);
    await publish('Other');
    const req={...input,requestId:p.requestId,digest:p.digest};
    await expect(api.respondHandoff({...req,action:'confirm'})).rejects.toMatchObject({code:'HANDOFF_CHANGED'});
    await api.respondHandoff({...req,action:'dismiss'});
    expect(await api.linkedStatus(input)).toEqual([]);
});

it('binds identity and expiry and skips invalidated claims',()=>{
    const gate=new ProposalConfirmationService(),p=gate.freeze({title:'a'},'alice','op',Date.now()-1);
    expect(()=>gate.check(p,'alice',p.digest)).toThrow();
    expect(()=>gate.check(p,'bob',p.digest)).toThrow();
    const rows=['invalidated','active'].map((status,i)=>({kind:'claim',entryId:'e'+i,status,title:'row'+i}));
    expect(snapshotMaterial(rows as never).content).not.toContain('row0');
});

it('rejects a changed board revision before committing',async()=>{
    const {client,api,input}=await fixture();
    const p=await api.proposeHandoff(input);
    await client.execute(input.boardId,{operationId:'change',expectedRevision:p.boardRevision,command:{type:'append-record',record:{
        id:'other',kind:'log',title:'Existing',content:'Body',sources:[],itemIds:[]}}});
    const req={...input,requestId:p.requestId,digest:p.digest};
    await expect(api.respondHandoff({...req,action:'confirm'})).rejects.toMatchObject({code:'HANDOFF_CHANGED'});
    await api.respondHandoff({...req,action:'dismiss'});
});

it('allows only one winner for confirm and dismiss',async()=>{
    const {api,input}=await fixture();
    const p=await api.proposeHandoff(input),req={...input,requestId:p.requestId,digest:p.digest};
    const [confirm,dismiss]=await Promise.allSettled([api.respondHandoff({...req,action:'confirm'}),api.respondHandoff({...req,action:'dismiss'})]);
    expect([confirm,dismiss].filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(await api.linkedStatus(input)).toHaveLength(confirm.status==='fulfilled'?1:0);
});

it('rechecks authorization and project access after human adjustments',async()=>{
    const {api,input,revoke,projects,client}=await fixture();
    const original=await api.proposeHandoff(input);
    const p=await api.proposeHandoff({...input,revision:input.revision+1,operationId:'adjust',replacesDigest:original.digest,title:'Reviewed'});
    const request={sessionId:input.sessionId,branch:input.branch,action:'confirm' as const,requestId:p.requestId,digest:p.digest};
    await expect(api.respondHandoff({...request,digest:original.digest})).rejects.toMatchObject({code:'HANDOFF_CHANGED'});
    const previous=projects.remoteMounts;
    Object.defineProperty(projects,'remoteMounts',{configurable:true,value:{list:()=>[{at:'/',access:'ro'}]}});
    await expect(api.respondHandoff(request)).rejects.toMatchObject({code:'HANDOFF_PROJECT_READ_ONLY'});
    Object.defineProperty(projects,'remoteMounts',{configurable:true,value:previous});
    revoke();
    await expect(api.respondHandoff(request)).rejects.toThrow('revoked');
    expect((await client.read(input.boardId)).revision).toBe(p.boardRevision);
});

it('rejects read-only members before saving a proposal',async()=>{
    const {client,input,api}=await fixture();
    await client.create({id:'limited',title:'Restricted',scope:{kind:'system'},
        members:[{kind:'human',id:'admin',responsibility:'Check',roles:['reviewer']}]});
    await expect(api.proposeHandoff({...input,boardId:'limited'})).rejects.toMatchObject({code:'HANDOFF_BOARD_UNAUTHORIZED'});
});

it('records a specification without starting it or allowing replay escalation',async()=>{
    const {api,input}=await fixture();
    const p=await api.proposeHandoff({...input,targetKind:'decision'});
    const req={...input,action:'record' as const,requestId:p.requestId,digest:p.digest};
    const link=await api.respondHandoff(req);
    expect(await api.respondHandoff(req)).toEqual(link);
    expect(await api.linkedStatus(input)).toMatchObject([{status:'confirmed'}]);
    await expect(api.respondHandoff({...req,action:'start'})).rejects.toMatchObject({code:'HANDOFF_CHANGED'});
});

it('blocks automatic execution before writing when a local session has no project binding',async()=>{
    const {api,input}=await fixture();
    const p=await api.proposeHandoff(input);
    expect(p.startBlocker).toBe('project');
    await expect(api.respondHandoff({...input,requestId:p.requestId,digest:p.digest,action:'start'}))
        .rejects.toMatchObject({code:'HANDOFF_START_UNAVAILABLE'});
    expect(await api.linkedStatus(input)).toEqual([]);
});

it.each([false,true])('persists the approved run outcome and never launches twice (failure %s)',async fail=>{
    const {runtime,client,input}=await fixture();
    const {sessionGate}=await import('../src/kanban/handoff-proposal');
    const remote={project:{id:'remote',source:{kind:'remote'}}};
    const realGet=runtime.projects.get.bind(runtime.projects);
    vi.spyOn(runtime.projects,'get').mockImplementation(async id=>id==='remote'?remote as never:realGet(id));
    const board=await client.read(input.boardId);
    const runRecord=vi.fn(async()=>{
        if(fail)throw Object.assign(Error('paused'),{code:'AUTOMATION_PAUSED'});
        return {state:'running'};
    });
    const host={actor:'admin',repository:runtime.sessionRepository,store:handoffStore(runtime.kernel.kernel),
        projects:{personal:async()=>remote,get:async()=>remote,remoteMounts:{list:()=>[{at:'/',access:'rw'}]}},
        writable:async()=>{},authorize:async()=>{},client:{...client,runRecord,boardHeader:async()=>({
            ...board,revision:(await client.read(input.boardId)).revision,automation:{enabled:true}})}};
    const api=sessionGate(host as never);
    const p=await api.proposeHandoff(input);
    expect(runRecord).not.toHaveBeenCalled();
    const request={...input,requestId:p.requestId,digest:p.digest,action:'start' as const};
    for(let i=0;i<2;i++){
        if(fail)await expect(api.respondHandoff(request)).rejects.toMatchObject({code:'AUTOMATION_PAUSED'});
        else expect(await api.respondHandoff(request)).toMatchObject({intent:'start'});
    }
    expect(runRecord).toHaveBeenCalledTimes(1);
    expect(runRecord).toHaveBeenCalledWith(input.boardId,expect.objectContaining({expectedRevision:2,operationId:'handoff-'+p.requestId+'-start'}));
    expect((await client.record(input.boardId,'handoff-'+p.requestId)).status).toBe('confirmed');
});

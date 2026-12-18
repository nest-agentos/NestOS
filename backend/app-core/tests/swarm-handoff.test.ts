import {expect,it,vi} from 'vitest';
import {swarmExecutor,controlSwarm,taskDigest,bindingKey,swarmSystem} from '../src/kanban/swarm-executor';
import {swarmHandoffs} from '../src/rooms/workflow-kanban-handoff';
import {handoffTools} from '../src/kanban/handoff-tools';
import type {HandoffHost} from '../src/kanban/handoff-proposal';

function journalFixture(){
    const rows=new Map<string,unknown>();
    return {get:async(key:string)=>rows.get(key),update:async(key:string,change:(old:unknown)=>unknown)=>{
        const next=change(rows.get(key));rows.set(key,next);return next;},
        artifact:vi.fn(async(id:string,value:unknown)=>[{ref:id,value}])};
}

const entries=[{entryId:'e',status:'active',kind:'decision',title:'Pin',body:'Final',citationLines:[12]},
    {entryId:'old',status:'invalidated',kind:'claim',title:'Rejected'}];
const input={projectId:'p',runId:'r',branchId:'b',snapshotId:'snap',invocationId:'i',boardId:'board',confirmDigest:'workflow',operationId:'op'};

function checkpoint(){
    const actor={kind:'human',id:'admin',roles:['coordinator']};
    const client={currentPrincipal:async()=>actor,boardHeader:async()=>({scope:{kind:'system'},members:[actor],id:'board',title:'Board',revision:2}),
        executeReceipt:vi.fn(async()=>({}))};
    const workflows={change:vi.fn(async()=>input),readSnapshot:async()=>({entries}),
        readBranch:async()=>({confirmDigest:'workflow',invocations:[{invocationId:'i',status:'waiting_approval',attemptSeq:2,reviewSnapshotId:'snap'}]})};
    const authorizeWorkflow=vi.fn(async()=>{});
    const api=swarmHandoffs({client,actor:'admin',projects:{get:async()=>({project:{}})},authorizeWorkflow,workflows,
        journal:journalFixture()} as unknown as HandoffHost);
    return {api,client,workflows,authorizeWorkflow};
}

it('pins a checkpoint and retries only the failed Kanban write',async()=>{
    const {api,client,workflows,authorizeWorkflow}=checkpoint();
    const p=await api.previewSwarmHandoff(input);
    expect(client.executeReceipt).not.toHaveBeenCalled();
    authorizeWorkflow.mockRejectedValueOnce(new Error('revoked'));
    await expect(api.confirmSwarmHandoff(input,p)).rejects.toThrow('revoked');
    expect(workflows.change).not.toHaveBeenCalled();
    client.executeReceipt.mockRejectedValueOnce(new Error('retry'));
    await expect(api.confirmSwarmHandoff(input,p)).rejects.toThrow('retry');
    const link=await api.confirmSwarmHandoff(input,{...p,content:'changed'});
    expect(await api.confirmSwarmHandoff(input,p)).toEqual(link);
    expect(workflows.change).toHaveBeenCalledTimes(1);
    expect(client.executeReceipt).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(client.executeReceipt.mock.calls)).toContain('Final');
    expect(JSON.stringify(client.executeReceipt.mock.calls)).not.toMatch(/Rejected|changed/);
});

it('offers only proposal and reads to the model',async()=>{
    const suggest=vi.fn(async()=>({requestId:'x',digest:'private',content:'data'}));
    const tools=handoffTools(()=>({suggest} as never),{getManifest:async()=>({currentBranch:'main'})} as never);
    expect(tools.map(t=>t.meta.id)).toEqual(['kanban_list_targets','kanban_propose_handoff','kanban_read_linked_status']);
    const response=await tools[1].invoke({sessionId:'wrong',operationId:'forged'} as never,{sessionId:'right',taskId:'t',effectId:'e'} as never);
    expect(JSON.parse(String(response))).toEqual({status:'pending_confirmation',requestId:'x'});
    expect(suggest).toHaveBeenCalledWith(expect.objectContaining({sessionId:'right',branch:'main',operationId:expect.not.stringMatching(/forged/)}));
});

async function executor(){
    const item={id:'child',title:'Test',externalRefs:[{system:swarmSystem,id:'binding',revision:'digest'}]};
    const journal=journalFixture(),dispatch={id:'dispatch',itemId:item.id};
    const b={playbook:{stages:[{source:{id:'template'}}]},confirmDigest:'pin',boardId:'board',itemId:item.id,requestId:'binding',digest:'digest',itemDigest:taskDigest(item as never),projectId:'p'};
    await journal.update(bindingKey('binding'),()=>b);
    let status='running';
    const api={change:vi.fn(async (command:{kind:string})=>{if(command.kind==='cancel')status='canceling';return command;}),
        readSnapshot:async()=>({entries}),readBranch:async(branch:unknown)=>({branch,confirmDigest:'pin',plan:{nodes:[{nodeId:'stage'}]},
            invocations:[{nodeId:'stage',status,publishedSnapshotId:'sealed'}]})};
    const create=()=>swarmExecutor(api as never,journal as never,'board',{} as never);
    const handle=await create().prepare(dispatch as never,item as never);
    return {create,handle,item,dispatch,api,journal,set:(s:string)=>{status=s;}};
}

it('observes the original run after restart and returns only sealed evidence',async()=>{
    const {create,handle,item,dispatch,api,journal,set}=await executor();
    expect(await create().prepare(dispatch as never,item as never)).toEqual(handle);
    expect(await create().start(handle)).toMatchObject({outcome:'running'});
    expect(journal.artifact).not.toHaveBeenCalled();
    set('completed');
    const result=await create().inspect(structuredClone(handle));
    expect(api.change).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('succeeded');
    expect(JSON.stringify(result.outputs)).toContain('sealed');
    expect(JSON.stringify(result.outputs)).not.toContain('Rejected');
    await expect(create().prepare(dispatch as never,{...item,title:'drift'} as never)).rejects.toMatchObject({code:'SWARM_TASK_CHANGED'});
});

it('keeps cancellation pending until the workflow acknowledges it',async()=>{
    const {create,handle,api,journal,set}=await executor();
    await create().start(handle);
    const cancel=()=>controlSwarm(api as never,journal as never,'dispatch','cancel');
    expect(await cancel()).toBe('accepted');
    expect(await cancel()).toBe('accepted');
    set('canceled');
    expect(await cancel()).toBe('cancelled');
    expect((await create().inspect(handle)).outcome).toBe('cancelled');
    expect(api.change).toHaveBeenCalledTimes(2);
});

import type {RoomWorkflowOperatorPort,WorkflowPlaybook,SwarmTaskProjection} from '@nestos/app-contracts/services';
import type {KanbanAutomationJournal} from '@nestos/kanban/integration';
import type {KanbanExecutionObservation,KanbanExecutionPort} from '@nestos/kanban/execution';
import type {KanbanItem} from '@nestos/kanban/contracts';
import {randomUUID} from '@nestos/common';
import {requireValue} from './validation';
import {proposalDigest} from './proposal-confirmation';
import {workProjectId} from './task-projects';

export const swarmSystem='nestos-swarm-playbook';
export interface Binding {
    boardId:string;itemId:string;itemDigest:string;projectId:string;confirmDigest:string;
    playbook:WorkflowPlaybook;initialInput:string;group:string;digest:string;requestId:string;
}
interface Handle {
    schema:'nestos.kanban.swarm-handle/1';dispatchId:string;projectId:string;runId:string;branchId:string;
    operationId:string;requestId:string;digest:string;confirmDigest:string;playbookId:string;
}
type API=RoomWorkflowOperatorPort;
type Journal=KanbanAutomationJournal;
type View=Awaited<ReturnType<API['readBranch']>>;
export const bindingKey=(id:string)=>'swarm-binding:'+id;
const handleKey=(id:string)=>'swarm-dispatch:'+id;
const lastKey=(id:string)=>'swarm-current:'+id;
export const taskDigest=(item:KanbanItem)=>proposalDigest([item.id,item.title,item.responsibility,item.acceptance,workProjectId(item),item.planning]);
const isHandle=(value:unknown):value is Handle=>(value as Handle)?.schema==='nestos.kanban.swarm-handle/1';
const scope=(h:Handle)=>({projectId:h.projectId,runId:h.runId,branchId:h.branchId,operationId:randomUUID()});
const node=(view:View)=>view.invocations.filter(i=>i.nodeId===view.plan.nodes[0].nodeId).sort((a,b)=>b.attemptSeq-a.attemptSeq)[0];

export async function readBinding(journal:Journal,boardId:string,item:KanbanItem){
    const refs=item.externalRefs?.filter(ref=>ref.system===swarmSystem)??[];
    requireValue(refs.length===1,'SWARM_BINDING_REQUIRED');
    const b=await journal.get<Binding>(bindingKey(refs[0].id));
    requireValue(b&&b.digest===refs[0].revision&&b.boardId===boardId&&b.itemId===item.id,'SWARM_BINDING_INVALID');
    return b;
}

async function prepare(journal:Journal,b:Binding,dispatchId:string){
    const h=await journal.update<Handle>(handleKey(dispatchId),previous=>previous??{
        schema:'nestos.kanban.swarm-handle/1',dispatchId,requestId:b.requestId,digest:b.digest,projectId:b.projectId,
        confirmDigest:b.confirmDigest,playbookId:b.playbook.stages[0].source.id,operationId:randomUUID(),runId:randomUUID(),branchId:randomUUID()});
    requireValue(h.digest===b.digest&&h.requestId===b.requestId,'SWARM_BINDING_CHANGED');
    await journal.update(lastKey(b.requestId),()=>h);
    return h;
}

async function inspect(api:API,journal:Journal,h:Handle):Promise<KanbanExecutionObservation>{
    const view=await api.readBranch(scope(h)),row=node(view);
    requireValue(view.confirmDigest===h.confirmDigest&&view.plan.nodes.length===1,'SWARM_PLAN_CHANGED');
    if(row?.status==='canceled')return {outcome:'cancelled'};
    if(row?.status!=='completed')return {outcome:'running',controlCapabilities:{pause:'none',resume:false}};
    const snapshotId=row.publishedSnapshotId;
    requireValue(snapshotId&&view.branch.runId===h.runId&&view.branch.branchId===h.branchId,'SWARM_RECEIPT_INVALID');
    const review=await api.readSnapshot({...scope(h),snapshotId});
    const entries=review.entries.filter(entry=>entry.status==='active');
    const planning=view.plan.nodes[0].outputContract?.contractId==='kanban.plan';
    const plan=planning?entries.find(e=>e.slotId==='plan'&&e.kind==='decision'):undefined;
    requireValue(!planning||plan,'SWARM_PLAN_MISSING');
    const planProposal=plan?JSON.parse(plan.body):undefined;
    if(plan)requireValue(planProposal?.schema==='kanban.plan/1'&&planProposal.sealed===false,'SWARM_PLAN_INVALID');
    const outputs=await journal.artifact(h.dispatchId,{schema:'nestos.swarm-snapshot/1',projectId:h.projectId,
        runId:h.runId,branchId:h.branchId,snapshotId,entries,planProposal,evidenceDigest:proposalDigest(entries)});
    return {outcome:'succeeded',outputs};
}

async function start(api:API,journal:Journal,h:Handle){
    const b=await journal.get<Binding>(bindingKey(h.requestId));
    requireValue(b&&b.digest===h.digest&&h.projectId===b.projectId,'SWARM_BINDING_INVALID');
    const receipt=await api.change({...scope(h),operationId:h.operationId,kind:'start',confirmDigest:b.confirmDigest,
        playbook:b.playbook,initialInput:b.initialInput,evidenceEntryIds:[]});
    requireValue(receipt.runId===h.runId&&receipt.branchId===h.branchId,'SWARM_RECEIPT_INVALID');
    return inspect(api,journal,h);
}

export function swarmExecutor(api:API|undefined,journal:Journal,boardId:string,primary:KanbanExecutionPort):KanbanExecutionPort{
    const operator=()=>{requireValue(api,'SWARM_EXECUTION_UNAVAILABLE');return api;};
    return {
        prepare:async(dispatch,item)=>{
            if(!item.externalRefs?.some(ref=>ref.system===swarmSystem))return primary.prepare(dispatch,item);
            operator();
            const binding=await readBinding(journal,boardId,item);
            requireValue(binding.itemDigest===taskDigest(item)&&dispatch.itemId===item.id,'SWARM_TASK_CHANGED');
            return prepare(journal,binding,dispatch.id);
        },
        prepareContinuation:async(dispatch,item,previous)=>{
            requireValue(!isHandle(previous)&&primary.prepareContinuation,'SWARM_CONTINUATION_UNSUPPORTED');
            return primary.prepareContinuation(dispatch,item,previous);
        },
        start:value=>isHandle(value)?start(operator(),journal,value):primary.start(value),
        inspect:value=>isHandle(value)?inspect(operator(),journal,value):primary.inspect(value),
    };
}

export async function controlSwarm(api:API,journal:Journal,id:string,action:string){
    const h=await journal.get<Handle>(handleKey(id));
    if(!h)return;
    requireValue(action==='cancel','SWARM_CONTROL_UNSUPPORTED');
    const before=node(await api.readBranch(scope(h)));
    if(before?.status==='canceled')return 'cancelled' as const;
    if(before?.status!=='canceling'){
        const operationId=await journal.update<string>('swarm-cancel:'+id,old=>old??randomUUID());
        await api.change({...scope(h),operationId,kind:'cancel'});
    }
    const after=node(await api.readBranch(scope(h)));
    return after?.status==='canceled'?'cancelled' as const:'accepted' as const;
}

export async function projectSwarm(api:API,journal:Journal,b:Binding):Promise<SwarmTaskProjection>{
    const h=await journal.get<Handle>(lastKey(b.requestId));
    const result={projectId:b.projectId,group:b.group};
    if(!h)return {...result,status:'pending'};
    const view=await api.readBranch(scope(h)),row=node(view);
    const snapshotId=row?.publishedSnapshotId??row?.reviewSnapshotId;
    const rows=snapshotId?(await api.readSnapshot({...scope(h),snapshotId})).entries:
        row?(await api.readEntries({...scope(h),invocationId:row.invocationId,query:{kind:'search_blackboard',query:'',filters:{}}})).filter(r=>!r.invalidation).map(r=>r.entry):[];
    const entries=['open_question','human_override','decision','claim'].flatMap(kind=>rows.filter(e=>e.status==='active'&&e.kind===kind)
        .map(e=>({kind,title:e.title.slice(0,160)}))).slice(0,8);
    return {...result,invocationId:row?.invocationId,runId:h.runId,branchId:h.branchId,spent:view.budget.spent,limit:view.budget.limit,status:row?.status??'pending',entries};
}

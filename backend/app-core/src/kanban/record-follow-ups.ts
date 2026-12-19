import {currentDeliveryKey} from './delivery-current';
import {developmentDeliveryPolicy} from '@nestos/kanban-development';
import type {KanbanItemSummary,KanbanRecordPage,KanbanTaskProjection} from '@nestos/kanban/contracts';
import {deliveryStatus,recordFinalization,safeCode,type AutomaticDeliveryState,type KanbanAutomationJournal} from '@nestos/kanban/integration';
import {randomUUID} from '@nestos/common';
import {automaticDeliveryStatuses,scanIndependentScopes} from '@nestos/kanban/integration';
import {managementScopeKey,managementScopesKey,supersededManagementScopes,type ManagementScope} from '../presets/kanban-management-scope-catalog';

/** Finalization facts supplement completion; they never reopen a settled task group. */
const awaitingFinalization=(progress:import('@nestos/kanban/contracts').KanbanRecordProgress|undefined)=>
    progress?.state==='completed'||progress?.reason==='GROUP_SETTLEMENT_PENDING';

type Target={boardId:string;itemId:string};
type Status=import('@nestos/kanban/contracts').KanbanItemOperations['automatic'];
type ReadStatus=(board:string,item:string)=>Promise<Status>;
const targetKey=(target:Target)=>JSON.stringify([target.boardId,target.itemId]);
async function primeCurrent(journal:KanbanAutomationJournal,board:string,targets:Target[],operationId:string){
    const keys=targets.filter(t=>t.boardId===board).map(t=>currentDeliveryKey(board,t.itemId));
    const started=Date.now();
    try{await journal.prefetchList?.(keys);}
    catch(error){
        // Individual reads still isolate failures and expose their original diagnostics.
        journal.diagnostic({operationId,boardId:board,stage:'record.current.prefetch',result:'failure',
            durationMs:Date.now()-started,code:safeCode(error,'DELIVERY_PREFETCH_FAILED')});
    }
}
async function readStatuses(journal:KanbanAutomationJournal,board:string,targets:Target[],read?:ReadStatus) {
    const started=Date.now(),operationId=randomUUID(),failures=new Map<string,string>();
    const statuses=new Map<string,Status>();
    try{
        if(read)await primeCurrent(journal,board,targets,operationId);
        if(read)await scanIndependentScopes(targets,async target=>{
            try{statuses.set(targetKey(target),await read(target.boardId,target.itemId));}
            catch(error){failures.set(targetKey(target),safeCode(error,'RECORD_FOLLOW_UPS_FAILED'));}
        });
        else{
            const batch=await automaticDeliveryStatuses(journal,targets,developmentDeliveryPolicy.steps);
            targets.forEach((target,index)=>statuses.set(targetKey(target),batch[index]));
        }
    }catch(error){
        for(const target of targets)failures.set(targetKey(target),safeCode(error,'RECORD_FOLLOW_UPS_FAILED'));
    }
    const metrics={operationId,boardId:board,stage:'record.follow-ups.read',durationMs:Date.now()-started};
    if(!failures.size)journal.diagnostic({...metrics,result:'success',count:targets.length});
    for(const target of targets){
        const code=failures.get(targetKey(target));
        if(code)journal.diagnostic({...metrics,...target,result:'failure',code});
    }
    return {statuses,failures};
}
function followUp(target:Target,status:Status,error?:string):NonNullable<import('@nestos/kanban/contracts').KanbanRecordProgress['followUps']> {
    if(error)return [{...target,state:'unknown',phase:'unknown',code:error}];
    if(!status||status.state==='completed')return [];
    const approval=status.state==='waiting-confirmation';
    return [{...target,state:status.state==='blocked'?'blocked':'pending',phase:status.stage,
        ...(approval?{requiresConfirmation:true,...(status.confirmationId?{confirmationId:status.confirmationId}:{})}:{}),
        ...(status.waitingForTarget?{waitingForTarget:true}:{}),...(status.code?{code:status.code}:{})}];
}
export async function recordFollowUps(journal:KanbanAutomationJournal,board:string,page:KanbanRecordPage,status?:ReadStatus):Promise<KanbanRecordPage> {
    const targets=page.items.map(record=>awaitingFinalization(record.progress)?
        [...new Set(record.progress!.groupIds??[])].map(itemId=>({boardId:record.progress!.boardId??board,itemId})):[]);
    const unique=new Map(targets.flat().map(target=>[targetKey(target),target]));
    if(!unique.size)return page;
    const {statuses,failures}=await readStatuses(journal,board,[...unique.values()],status);
    return {...page,items:page.items.map((record,index)=>{
        const progress=record.progress;
        if(!progress||!awaitingFinalization(progress))return record;
        const followUps=targets[index].flatMap(target=>followUp(target,statuses.get(targetKey(target)),failures.get(targetKey(target))));
        if(progress.reason==='GROUP_SETTLEMENT_PENDING'&&!followUps.some(row=>row.phase!=='cleanup'&&row.phase!=='waiting-dependency'))return record;
        return {...record,progress:recordFinalization(progress,followUps)};
    })};
}
export async function projectManagementFinalization(
    boardId:string,itemId:string,task:import('@nestos/kanban/contracts').KanbanTaskProjection,
    read?: (board:string,item:string)=>Promise<import('@nestos/kanban/contracts').KanbanItemOperations['automatic']>,
):Promise<import('@nestos/kanban/contracts').KanbanTaskProjection> {
    if(!read||task.reason!=='GROUP_SETTLEMENT_PENDING')return task;
    const status=await read(boardId,itemId);
    if(!status||status.stage==='cleanup')return task;
    if(status.state==='blocked')return {...task,phase:'error',reason:status.code??'DELIVERY_BLOCKED'};
    if(status.state==='waiting-confirmation')return {...task,phase:'waiting-input',reason:'DELIVERY_CONFIRMATION_REQUIRED'};
    return task;
}

/** Use the persisted delivery journal for board placement without opening workspaces or Sessions. */
export async function projectClosedDevelopmentGroups(journal:KanbanAutomationJournal,boardId:string,items:readonly KanbanItemSummary[]) {
    const ids=new Set(items.filter(item=>item.externalRefs?.some(ref=>ref.system==='nestos-software-reports')).map(item=>item.id));
    const result=new Map<string,Pick<KanbanTaskProjection,'phase'|'reason'>>();
    if(!ids.size)return result;
    const prefix=deliveryPrefix(boardId,ids);
    const saved=await readDevelopmentDelivery(journal,boardId,prefix,ids);
    if(!saved)return new Map([...ids].map(id=>[id,{phase:'unknown' as const,reason:'DELIVERY_STATUS_UNCONFIRMED'}]));
    const states=new Map<string,AutomaticDeliveryState[]>();
    for(const {value} of saved){
        const rows=states.get(value.itemId)??[];
        rows.push(value);states.set(value.itemId,rows);
    }
    for(const id of ids){
        const rows=states.get(id)??[],scopes=rows.filter(row=>row.scopeId);
        const delivery=developmentDeliveryPhase(scopes.length?scopes:rows);
        if(delivery)result.set(id,delivery);
    }
    return result;
}

function deliveryPrefix(boardId:string,ids:Set<string>) {
    const keys=ids.size===1?[boardId,[...ids][0]]:[boardId];
    return 'automatic-delivery:'+JSON.stringify(keys).slice(0,-1)+(ids.size===1?'':',');
}
async function readDevelopmentDelivery(journal:KanbanAutomationJournal,boardId:string,prefix:string,ids:Set<string>) {
    const started=Date.now(),operationId=randomUUID(),stage='closed-groups.delivery.read';
    try {
        const rows=await journal.find<AutomaticDeliveryState>(prefix,value=>value.boardId===boardId&&ids.has(value.itemId));
        const obsolete=await supersededDeliveryScopes(journal,boardId,rows.map(row=>row.value));
        journal.diagnostic({operationId,boardId,stage,result:'success',count:rows.length,durationMs:Date.now()-started});
        return rows.filter(({value})=>!value.scopeId||!obsolete.has(value.scopeId));
    } catch(error) {
        const code=safeCode(error,'DELIVERY_STATUS_UNCONFIRMED');
        journal.diagnostic({operationId,boardId,stage,result:'failure',code,durationMs:Date.now()-started});
    }
}

async function supersededDeliveryScopes(journal:KanbanAutomationJournal,boardId:string,states:AutomaticDeliveryState[]):Promise<Set<string>> {
    const owners=new Set(states.filter(row=>row.scopeId&&row.code).map(row=>row.itemId));
    if(!owners.size)return new Set();
    const indexes=await journal.getMany<string[]>([...owners].map(owner=>managementScopesKey(boardId,owner)));
    const ids=new Set(indexes.flatMap(rows=>rows??[]));
    if(!ids.size)return new Set();
    const rows=await journal.getMany<ManagementScope>([...ids].map(managementScopeKey));
    return supersededManagementScopes(journal,rows.filter((row):row is ManagementScope=>!!row&&row.boardId===boardId&&owners.has(row.ownerId)),true);
}

function developmentDeliveryPhase(rows:AutomaticDeliveryState[]):Pick<KanbanTaskProjection,'phase'|'reason'>|undefined {
    if(!rows.length)return {phase:'waiting-dependency',reason:'DELIVERY_PENDING'};
    const pending=rows.map(row=>deliveryStatus({...row,steps:row.steps??developmentDeliveryPolicy.steps}))
        .filter(row=>row.state!=='completed'&&row.stage!=='cleanup');
    const blocked=pending.find(row=>row.state==='blocked');
    if(blocked)return {phase:'error',reason:blocked.code??'DELIVERY_BLOCKED'};
    if(pending.some(row=>row.state==='waiting-confirmation'))return {phase:'waiting-input',reason:'DELIVERY_CONFIRMATION_REQUIRED'};
    if(pending.some(row=>row.waitingForTarget))return {phase:'waiting-dependency',reason:'DELIVERY_WAITING_FOR_TARGET'};
    if(pending.length)return {phase:'running',reason:'DELIVERY_IN_PROGRESS'};
}

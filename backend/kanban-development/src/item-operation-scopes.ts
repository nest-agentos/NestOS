import {latestReviewJob} from './item-operation-projection';
import {cleanupReviewStatus} from './cleanup-review';
import {jobKey,reviewKey,reviewCleanupKey,type ReviewCleanup} from '@nestos/kanban/integration';
import {developmentDeliveryPolicy} from './development-operation-policy';
import {sha256HexSync,t} from '@nestos/common';
import {safeCode} from '@nestos/kanban/integration';
import type {KanbanItemOperations,KanbanItemOperationRequest,KanbanItemOperationBinding} from '@nestos/kanban/contracts';
import type {OperationScopeProvider,ReviewJob,ReviewSettings,ReviewOperationsOptions} from './item-operation-types';
import {requireValue} from './validation';
import {automaticDeliveryStatus,automaticDeliveryStatuses} from '@nestos/kanban/integration';

export async function scopedOperationOptions(options:ReviewOperationsOptions,board:string,item:string,scopeId?:string):Promise<ReviewOperationsOptions> {
    if(!scopeId)return options;
    requireValue(options.scopes&&/^[\w-]{1,128}$/.test(scopeId),'OPERATION_SCOPE_INVALID');
    const resolved=await options.scopes.resolve(board,item,scopeId);
    return {...options,...resolved,scopeId,scopes:undefined};
}
/** A repository operation remains owned by the real management task; no synthetic Task is created. */
export async function readOperationScopes(options:ReviewOperationsOptions,board:string,item:string,read:(options:ReviewOperationsOptions)=>Promise<KanbanItemOperations>,snapshot?:Parameters<OperationScopeProvider['describe']>[2]):Promise<KanbanItemOperations> {
    const route=await options.scopes?.describe(board,item,snapshot);
    if(route?.owner)return handoffProjection(await read(options),route.owner);
    if(!route?.scopes)return read(options);
    const scopes=await Promise.all(route.scopes.map(async scope=>{
        const started=Date.now();
        try{
            const view=await read(await scopedOperationOptions(options,board,item,scope.id));
            return {...scope,view:scope.completed?{...view,automatic:{state:'completed' as const,stage:'completed'},
                operations:view.operations.map(operation=>({...operation,enabled:false}))}:view};
        }
        catch(error){const code=safeCode(error,'OPERATION_SCOPE_UNAVAILABLE');options.log({operationId:scope.id,stage:'operation.scope.read',result:'failure',code,durationMs:Date.now()-started});
            return {...scope,view:{revision:sha256HexSync(JSON.stringify([scope.id,code])),operations:[],code}};}
    }));
    return {revision:sha256HexSync(JSON.stringify(scopes.map(scope=>[scope.id,scope.view.revision]))),operations:[],scopes};
}
export async function operationRequestOptions(options:ReviewOperationsOptions,board:string,request:KanbanItemOperationRequest|KanbanItemOperationBinding):Promise<ReviewOperationsOptions> {
    if(request.scopeId)return scopedOperationOptions(options,board,request.itemId,request.scopeId);
    const route=await options.scopes?.describe(board,request.itemId);
    requireValue(!route?.owner&&!route?.scopes||route?.permittedActions?.includes(request.action),'OPERATION_SCOPE_REQUIRED');
    return options;
}

type StatusReads=Pick<ReviewOperationsOptions,'scopes'>&{journal:Pick<ReviewOperationsOptions['journal'],'get'|'getMany'>};

/** Project finalization facts without opening any Session or advancing an operation. */
export async function scopedFinalizationStatus(options:StatusReads,board:string,item:string,describe?:OperationScopeProvider['describe']):Promise<KanbanItemOperations['automatic']> {
    const route=describe?await describe(board,item):await options.scopes?.describe(board,item);
    if(describe&&route?.currentStatus)return route.currentStatus;
    if(!route?.scopes?.length)return cleanupReviewStatus(await options.journal.get<ReviewCleanup>(reviewCleanupKey(board,item)))
        ??automaticDeliveryStatus(options.journal,board,item,undefined,developmentDeliveryPolicy.steps);
    const pending=route.scopes.filter(scope=>!scope.completed);
    const targets=pending.map(scope=>({boardId:board,itemId:item,scopeId:scope.id}));
    const [cleanup,automatic]=await Promise.all([
        options.journal.getMany<ReviewCleanup>(targets.map(target=>reviewCleanupKey(board,item,target.scopeId))),
        automaticDeliveryStatuses(options.journal,targets,developmentDeliveryPolicy.steps),
    ]);
    const statuses=await Promise.all(pending.map(async(scope,index)=>cleanupReviewStatus(cleanup[index])??automatic[index]
        ??await manualDeliveryBlocker(options,board,item,scope.id)??{state:'running' as const,stage:scope.ready===false?'waiting-dependency':'analyze'}));
    return aggregateFinalization(statuses);
}

export function aggregateFinalization(statuses:NonNullable<KanbanItemOperations['automatic']>[]):NonNullable<KanbanItemOperations['automatic']>{
    return statuses.find(row=>row.state==='blocked')??statuses.find(row=>row.state==='waiting-confirmation')
        ??statuses.find(row=>row.state==='running')??{state:'completed',stage:'completed'};
}


async function manualDeliveryBlocker(options:StatusReads,board:string,item:string,scopeId:string):Promise<KanbanItemOperations['automatic']> {
    const settings=await options.journal.get<ReviewSettings>(reviewKey(board,item,scopeId));
    if(!settings?.jobs.length)return;
    const jobs=(await options.journal.getMany<ReviewJob>(settings.jobs.map(jobKey)))
        .filter((job):job is ReviewJob=>!!job&&job.boardId===board&&job.itemId===item&&job.scopeId===scopeId);
    const steps=['analyze','merge','build','deploy','accept'] as const;
    const failure=steps.map(step=>latestReviewJob({jobs},step)).find(job=>job?.state==='failed'&&job.phase==='settled');
    if(failure)return {state:'blocked',stage:failure.action,...(failure.code?{code:failure.code}:{})};
}

/** Normal source handoff is a host receipt, not a user acceptance step. */
function handoffProjection(view:KanbanItemOperations,owner:NonNullable<KanbanItemOperations['owner']>):KanbanItemOperations {
    const operations=view.operations.filter(row=>['failed','unknown','cancelling','cancelled'].includes(row.state)||row.id!=='accept'&&row.runId&&row.state==='running').map(row=>row.id!=='accept'?row:{
        ...row,label:t('kanban.operationHandoff'),group:{id:'handoff',label:t('kanban.operationHandoff')},runLabel:t('kanban.operationRetryHandoff'),confirmation:undefined,skip:undefined});
    return {...view,owner,operations,code:view.code??(view.automatic?.state==='blocked'?view.automatic.code:undefined)};
}

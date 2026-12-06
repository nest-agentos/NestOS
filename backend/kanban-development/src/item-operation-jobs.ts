import {claimIntegrationTarget,releaseIntegrationTarget,waitingIntegrationTarget} from './item-operation-integration-queue';
import {operationRuntimeVersion} from './item-operation-runtime';
import {developmentAnalysisPolicy,developmentDeliveryPolicy} from './development-operation-policy';
import {invalidateReviewAnalysis,revalidateMergeAdmission,settleRejectedMerge} from '@nestos/kanban/integration';
import {cancellationKey,pendingCancellation,blocksOperation,type ReviewCancellation} from '@nestos/kanban/integration';
import {normalizeGitConflictIds,validateOperationResult} from '@nestos/git-delivery/results';
import {indexResourceJob} from '@nestos/kanban/integration';
import {coordinateOperation} from '@nestos/kanban/integration';
import type {KanbanBoard, KanbanItem, KanbanItemOperationRequest} from '@nestos/kanban/contracts';
import {sha256HexSync} from '@nestos/common';
import {automationTarget} from './automation-targets';
import {requireValue} from './validation';
import {journalCommand,safeCode} from '@nestos/kanban/integration';
import { type ReviewJob, type ReviewOperationsOptions, type ReviewSettings, type ReviewAction} from './item-operation-types';
import {jobKey} from '@nestos/kanban/integration';

export async function prepareReviewJob(options: ReviewOperationsOptions, board: KanbanBoard, item: KanbanItem,
    settings: ReviewSettings, request: KanbanItemOperationRequest, context?: unknown,expectedAcceptanceSource?:string,previous?:ReviewJob): Promise<ReviewJob> {
    const action = request.action as ReviewAction;
    const snapshot = await preparationStage(options, request.operationId, 'snapshot', () => options.adapter.snapshot(board, item, action));
    if(action==='analyze'&&expectedAcceptanceSource!==undefined)await preparationStage(options,request.operationId,'acceptance-source',async()=>requireValue(snapshot.sourceVersion===expectedAcceptanceSource,'OPERATION_SOURCE_CHANGED_REBUILD'));
    const base: ReviewJob = {id: request.operationId, boardId: board.id, itemId: item.id, scopeId:options.scopeId, action, snapshot,operationContext:context,
        fingerprint: sha256HexSync(JSON.stringify(request)), phase:'prepared',state:'running',createdAt:Date.now(),...(request.followUp==='deploy'?{followUp:{action:'deploy' as const,state:'queued' as const}}:{})};
    if(previous?.phase==='settled'&&previous.state==='failed'&&previous.action===action&&previous.code)
        base.retry={operationId:previous.id,code:previous.code,sourceVersion:previous.snapshot.sourceVersion,targetVersion:previous.snapshot.targetVersion};
    if (action === 'deploy' || action === 'merge') {
        const evidence=context as {analysisId?:string;sourceVersion?:string;targetVersion?:string};
        const analysis=action==='merge'&&evidence?.analysisId?await options.journal.get<ReviewJob>(jobKey(evidence.analysisId)):undefined;
        if(evidence?.sourceVersion!==snapshot.sourceVersion||evidence.targetVersion!==snapshot.targetVersion||analysis&&analysis.snapshot.version!==snapshot.version){
            const code=evidence?.sourceVersion!==snapshot.sourceVersion?'OPERATION_SOURCE_CHANGED_REANALYZE':'OPERATION_TARGET_CHANGED_REANALYZE';
            if(analysis)await invalidateReviewAnalysis({...options,policy:developmentAnalysisPolicy},board.id,item.id,analysis.id,code,request.operationId);requireValue(false,code);
        }
    }
    if((action==='analyze'||action==='merge')&&options.adapter.prepareOperation){
        base.integrationTarget=options.adapter.integrationTarget?.(snapshot);
        if(base.integrationTarget)return base;
    }
    const prepared = await prepareServiceOrSession(options,base,board,item,context);
    if(prepared)return prepared;
    if (action === 'analyze') {const request = await preparationStage(options, base.id, 'session', () => options.adapter.prepareAnalysis({id: base.id, board, item, snapshot})); return {...base, request, sessionId: request.expectedSessionId};}
    const binding = settings.bindings[action]; requireValue(binding, 'OPERATION_FLOW_REQUIRED');
    const target = automationTarget(binding, await options.catalog()); requireValue(target.kind === 'flow', 'OPERATION_FLOW_REQUIRED');
    return {...base, input: {title: item.title, request: {expectedSessionId: base.id, expectedBranch: 'main', target: {kind: target.kind, id: target.id, version: target.version},
        expectedTarget: target, source: {kind: 'composer', text: '', attachments: [], values: {context: JSON.stringify({schema: 'nestos.kanban.operation/1', operationId: base.id,
            action, boardId: board.id, itemId: item.id, sourceVersion: snapshot.sourceVersion, targetVersion: snapshot.targetVersion, resources: snapshot.context, input: context})}},
        submission: {id: base.id, source: {kind: 'conversation', ownerId: base.id, id: base.id}}}}};
}
const serviceAdmissionCodes=new Set([
    'SERVICE_PROJECT_UNAUTHORIZED','SERVICE_PROJECT_BINDING_REQUIRED','SERVICE_PROJECT_CONFIGURATION_INVALID',
    'SERVICE_TARGET_UNAVAILABLE','SERVICE_TARGET_MISMATCH','SERVICE_SOURCE_BUILD_REQUIRED','SERVICE_PROJECT_SOURCE_CHECKOUT_MISMATCH','OPERATION_INTEGRATED_ARTIFACT_REQUIRED',
]);

async function prepareServiceOrSession(options:ReviewOperationsOptions,base:ReviewJob,board:KanbanBoard,item:KanbanItem,context:unknown):Promise<ReviewJob|undefined> {
    const {adapter}=options,{id,action,snapshot}=base;
    try {
        if(action==='build'&&adapter.managed?.reuseBuild){
            const result=await preparationStage(options,id,'service.artifact',()=>adapter.managed!.reuseBuild!(base,item));
            if(result){await validateReview(options,base,result);return {...base,phase:'settled',state:'succeeded',result};}
        }
        if(action==='deploy'&&adapter.managed){
            const managed=await preparationStage(options,id,'service',()=>adapter.managed!.prepare({id,board,item,snapshot,context}));
            if(managed)return {...base,managed};
        }
        if(!adapter.prepareOperation)return;
        requireValue(action!=='accept','OPERATION_REQUEST_INVALID');
        const request=await preparationStage(options,id,'session',()=>adapter.prepareOperation!({id,action,context,board,item,snapshot,retry:base.retry}));
        return {...base,request,sessionId:request.expectedSessionId};
    }catch(error){
        const code=safeCode(error,'OPERATION_PREPARATION_FAILED');
        if(['build','deploy'].includes(action)&&serviceAdmissionCodes.has(code))return {...base,phase:'settled',state:'failed',code};
        throw error;
    }
}

async function preparationStage<T>(options: ReviewOperationsOptions, operationId: string, stage: string, work: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
        const result = await work();
        options.log({operationId, stage: 'prepare.' + stage, result: 'success', durationMs: Date.now() - started}); return result;
    } catch (cause) {
        const detail=cause as {remoteCode?:string;code?:string;outcome?:string};
        const error=stage==='snapshot'&&['EBUSY','PROCESS_READERS_BUSY'].includes(detail.remoteCode??detail.code??'')&&detail.outcome==='not-committed'
            ?Object.assign(new Error('OPERATION_WORKSPACE_BUSY'),{code:'OPERATION_WORKSPACE_BUSY',outcome:'not-committed',cause}):cause;
        options.log({operationId, stage: 'prepare.' + stage, result: 'failure', code: safeCode(error, 'OPERATION_PREPARATION_FAILED'), durationMs: Date.now() - started}); throw error;
    }
}
export async function advanceReviewJob(options:ReviewOperationsOptions,job:ReviewJob,observeOnly=false,resumeIntegration=false):Promise<ReviewJob> {
    if(pendingCancellation(await options.journal.get<ReviewCancellation>(cancellationKey(job.id))))return (await options.journal.get<ReviewJob>(jobKey(job.id)))??job;
    const rejected=await settleRejectedMerge({...options,policy:developmentAnalysisPolicy},job);
    if(rejected){await releaseIntegrationTarget(options,rejected);return rejected;}
    const resource=(job.snapshot.context as {worktreeId?:string})?.worktreeId;if(resource)await indexResourceJob(options.journal,resource,'review',job.id);
    if(job.action==='accept')return acceptReview(options,job);
    const ready=job.integrationTarget&&job.phase==='prepared'&&!observeOnly?await prepareQueuedIntegration(options,job):job;
    if(ready.phase==='settled'||ready.phase==='prepared'&&ready.integrationTarget&&!ready.request)return ready;
    const next=await coordinateOperation({observeOnly,service:options.service,journal:options.journal,key:jobKey(job.id),record:ready,port:{
        start:async record=>{requireValue(!blocksOperation(await options.journal.get<ReviewCancellation>(cancellationKey(record.id))),'OPERATION_CANCELLING');const board=await options.service.read(record.boardId);
            if(board.executionControl?.paused)throw Object.assign(new Error('Delivery paused before admission'),{code:'AUTOMATIC_DELIVERY_PAUSED',executionOutcome:'not-started',retryable:true});
            requireValue(!board.lifecycle,'BOARD_STOPPING');
            const {item,archive}=await options.service.item(record.boardId,record.itemId);requireValue(!archive,'ITEM_ARCHIVED');requireValue(!item.deletedAt&&item.status!=='cancelled'&&item.control?.action!=='cancel','TASK_CANCELLING');
            await revalidateMergeAdmission({...options,policy:developmentAnalysisPolicy},record);
            if(record.managed){await options.adapter.managed!.submit(record.managed,item);return;}
            if(record.action==='merge'&&record.request&&await startGitIntegration(options,record))return;
            if(record.request)await options.submission.start(record.request);else await options.published.start(record.input!);},
        inspect:async record=>{
            if(blocksOperation(await options.journal.get<ReviewCancellation>(cancellationKey(record.id))))return {state:'unknown' as const,code:'OPERATION_CANCELLING'};
            return inspectReview(options,record,resumeIntegration);
        },validate:(record,output)=>validateReview(options,record,output),classify:reviewFailure,report:options.report}});
    await releaseIntegrationTarget(options,next);
    return next;
}
async function prepareQueuedIntegration(options:ReviewOperationsOptions,job:ReviewJob):Promise<ReviewJob> {
    if(!await claimIntegrationTarget(options,job))return save(options,job,{...job,code:waitingIntegrationTarget});
    if(job.request)return job;
    const started=Date.now();
    try {
        const board=await options.service.read(job.boardId),{item,archive}=await options.service.item(job.boardId,job.itemId);
        if(board.executionControl?.paused)return job;
        requireValue(!board.lifecycle&&!archive&&!item.deletedAt&&item.status!=='cancelled'&&item.control?.action!=='cancel','TASK_CANCELLING');
        if(job.action==='analyze'){
            const actual=await options.adapter.snapshot(board,item);
            requireValue(actual.version===job.snapshot.version,'MERGE_PLAN_SOURCE_CHANGED');
        }else await revalidateMergeAdmission({...options,policy:developmentAnalysisPolicy},job);
        const prepared=await prepareServiceOrSession(options,{...job,code:undefined},board,item,job.operationContext);
        requireValue(prepared?.request,'OPERATION_ORIGINAL_SESSION_UNAVAILABLE');
        return save(options,job,prepared);
    }catch(error){
        const code=safeCode(error,'OPERATION_PREPARATION_FAILED'),retry=developmentDeliveryPolicy.unstartedCodes.includes(code);
        if(job.code!==code)options.log({operationId:job.id,boardId:job.boardId,itemId:job.itemId,stage:'integration.target.prepare',
            result:'failure',code,durationMs:Date.now()-started});
        if(retry)return save(options,job,{...job,code});
        const failed=await save(options,job,{...job,phase:'settled',state:'failed',code});
        await releaseIntegrationTarget(options,failed);return failed;
    }
}
async function startGitIntegration(options: ReviewOperationsOptions, record: ReviewJob): Promise<boolean> {
    try {
        return await options.adapter.gitIntegration?.start(record) === 'applied';
    } catch (error) {
        const code = safeCode(error, 'INTEGRATION_OUTCOME_UNKNOWN');
        if (['INTEGRATION_SOURCE_CHANGED', 'INTEGRATION_TARGET_CHANGED', 'OPERATION_SOURCE_CHANGED_REANALYZE'].includes(code))
            await revalidateMergeAdmission({...options, policy: developmentAnalysisPolicy}, record);
        throw error;
    }
}
export const replacementMismatchCode='OPERATION_RESULT_RUNNING_VERSION_MISMATCH';
export function replacementTarget(job:ReviewJob):string|undefined {
    if(job.action!=='deploy')return;
    if(job.managed)return job.managed.targetVersion;
    if(job.request)return (job.operationContext as {version?:string}|undefined)?.version;
    const source=job.input?.request.source;
    if(source?.kind==='composer'&&typeof source.values.context==='string')return JSON.parse(source.values.context).input?.version;
}
function replacementMismatch(expected:string|undefined,running:string|undefined) {
    return Object.assign(new Error(replacementMismatchCode),{code:replacementMismatchCode,result:{replacementVersions:{expected,running}}});
}
async function validateReview(options:ReviewOperationsOptions,record:ReviewJob,output:unknown):Promise<void> {
    const expectedVersion=replacementTarget(record);
    validateOperationResult({id:record.id,action:record.action,snapshot:record.snapshot,requireStatus:!!record.request,expectedVersion},output);
    if(record.action!=='deploy')return;
    const running=await operationRuntimeVersion(options,record.boardId,record.itemId);
    if(running!==expectedVersion)throw replacementMismatch(expectedVersion,running);
}
async function inspectReview(options:ReviewOperationsOptions,record:ReviewJob,resumeIntegration=false) {
    if(record.managed){
        const managed=options.adapter.managed;requireValue(managed,'OPERATION_RECOVERY_UNAVAILABLE');
        const observed=await managed.inspect(record);
        if(observed.code==='SERVICE_VERSION_MISMATCH'){
            throw replacementMismatch(replacementTarget(record),await operationRuntimeVersion(options,record.boardId,record.itemId));
        }
        return observed;
    }
    if (record.action === 'merge') {
        const integration = await options.adapter.gitIntegration?.inspect(record,resumeIntegration);
        if (integration) return {...integration, executionId: integration.sessionId};
    }
    const observation=await observeReview(options,record);
    const recover=observation.state==='unknown'&&(record.action==='deploy'||record.action==='build');
    const readResult=(observation.state==='succeeded'||recover)&&record.request;
    let output=readResult?await reviewResult(options,record):observation.output;
    if(record.action==='analyze')output=normalizeGitConflictIds(output);
    if(record.action==='merge'&&observation.state==='succeeded'&&(output as {status?:string}|undefined)?.status==='succeeded'
        &&options.adapter.gitIntegration?.publishProposal&&await options.adapter.gitIntegration.requiresProposal?.(record)){
        const board=await options.service.read(record.boardId),{item,archive}=await options.service.item(record.boardId,record.itemId);
        requireValue(!board.lifecycle&&!board.executionControl?.paused&&!archive&&item.deletedAt===undefined&&item.control?.action!=='cancel','OPERATION_RECOVERY_UNAVAILABLE');
        validateOperationResult({id:record.id,action:'merge',snapshot:record.snapshot,requireStatus:true},output);
        await revalidateMergeAdmission({...options,policy:developmentAnalysisPolicy},record);
        output=await options.adapter.gitIntegration.publishProposal(record,output);
        requireValue(output,'INTEGRATION_PUBLICATION_UNKNOWN');
    }
    const receipt=output as {status?:string;version?:string}|undefined;
    const recovered=recover&&record.request&&receipt!==undefined&&(record.action==='build'||
        receipt.status==='succeeded'&&await operationRuntimeVersion(options,record.boardId,record.itemId)===receipt.version);
    return {...observation,...(recovered?{state:'succeeded' as const}:{}),executionId:observation.sessionId,output};
}

async function reviewResult(options:ReviewOperationsOptions,record:ReviewJob):Promise<unknown> {
    const read=options.adapter.readOperation??options.adapter.readAnalysis,reuse=options.adapter.managed?.reuseBuild;
    if(record.action!=='build'||!reuse)return read(record);
    let unavailable:unknown;
    try {
        const receipt=await read(record);if(receipt!==undefined)return receipt;
    }catch(error){
        if(!['ECONNRESET','ECONNREFUSED','ENOTCONN','EHOSTUNREACH','ETIMEDOUT','EPIPE','SERVICE_STOPPING'].includes(safeCode(error,'')))throw error;
        unavailable=error;
    }
    const {item}=await options.service.item(record.boardId,record.itemId);
    const verified=await preparationStage(options,record.id,'service.artifact.recovery',()=>reuse(record,item));
    if(verified===undefined&&unavailable)throw unavailable;
    return verified;
}
/** Revalidate a settled mismatch against the original receipt without submitting a switch. */
export async function recheckReplacement(options:ReviewOperationsOptions,job:ReviewJob):Promise<ReviewJob> {
    requireValue(job.action==='deploy'&&job.phase==='settled'&&job.code===replacementMismatchCode,'OPERATION_RECOVERY_UNAVAILABLE');
    requireValue(!blocksOperation(await options.journal.get<ReviewCancellation>(cancellationKey(job.id))),'OPERATION_CANCELLING');
    let next:ReviewJob;
    try {
        const observation=await inspectReview(options,job);
        requireValue(observation.state==='succeeded'&&observation.output!==undefined,'OPERATION_RESULT_PENDING');
        await validateReview(options,job,observation.output);
        next={...job,state:'succeeded',code:undefined,result:observation.output};
    }catch(error){
        if(safeCode(error,'OPERATION_OBSERVATION_FAILED')!==replacementMismatchCode)throw error;
        next={...job,result:(error as {result:unknown}).result};
    }
    const saved=await options.journal.update<ReviewJob>(jobKey(job.id),current=>{
        requireValue(current?.fingerprint===job.fingerprint,'OPERATION_IDENTITY_CONFLICT');
        return current.code===replacementMismatchCode?next:current;
    });
    await options.report?.(saved);
    return saved;
}
function reviewFailure(error:unknown):import('@nestos/kanban/integration').KanbanOperationFailure {
    const code=safeCode(error,safeCode((error as {cause?:unknown})?.cause,'OPERATION_OBSERVATION_FAILED')),receipt=error as {executionOutcome?:string;retryable?:boolean;result?:unknown};
    const unstarted=receipt?.executionOutcome==='not-started';
    const retry=unstarted&&receipt.retryable===true;
    const terminal=['FILE_EXCHANGE_SCOPE_INVALID','FILE_EXCHANGE_REQUEST_CHANGED','FILE_EXCHANGE_RESPONSE_CHANGED','FILE_EXCHANGE_RESULT_CONFLICT','FILE_EXCHANGE_LIMIT','FILE_EXCHANGE_CONTEXT_CHANGED'].includes(code)
        ||unstarted&&!retry||code.startsWith('OPERATION_RESULT_')||code.startsWith('MERGE_PLAN_')||code.startsWith('OPERATION_SOURCE_CHANGED')||code==='OPERATION_RUNNING_VERSION_MISMATCH';
    return {code,disposition:retry?'retry-unstarted':terminal?'terminal':'unknown',result:receipt?.result};
}
async function observeReview(options: ReviewOperationsOptions, job: ReviewJob) {
    if (!job.request) return options.published.inspect(job.input!);
    let row = await observeStage(options,job,'submission',()=>options.submission.inspect(job.request!));
    if (options.adapter.exchange) row = await observeStage(options,job,'channel',()=>options.adapter.exchange!(job, row));
    return {state: row.outcome === 'cancelled' ? 'failed' as const : row.outcome, sessionId: row.sessionId, code: row.code, output: undefined};
}
async function observeStage<T>(options:ReviewOperationsOptions,job:ReviewJob,stage:string,work:()=>Promise<T>):Promise<T> {
    const started=Date.now();
    try{return await work();}catch(error){
        options.log({operationId:job.id,stage:'operation.observe.'+stage,result:'failure',code:safeCode(error,'OPERATION_OBSERVATION_FAILED'),durationMs:Date.now()-started});throw error;
    }
}
async function acceptReview(options: ReviewOperationsOptions, job: ReviewJob): Promise<ReviewJob> {
    const {item} = await options.service.item(job.boardId, job.itemId), command = job.command;
    requireValue(command?.type === 'accept-execution'||job.scopeId&&Array.isArray(job.commands), 'OPERATION_REQUEST_INVALID');
    const accepted = command?.type==='accept-execution'&& (await options.service.workflow(job.boardId)).dispatches[command.dispatchId]?.outcome === 'accepted';
    if (!(item.status === 'completed' && accepted)) {
        const current = await options.adapter.snapshot(await options.service.read(job.boardId), item, 'accept', job.snapshot);
        const code = current.version !== job.snapshot.version ? 'OPERATION_SOURCE_CHANGED_REBUILD'
            : job.acceptanceScope!=='source'&&await operationRuntimeVersion(options,job.boardId,job.itemId) !== job.acceptanceVersion ? 'OPERATION_RUNNING_VERSION_MISMATCH' : undefined;
        if (code) return save(options, job, {...job, phase: 'settled', state: 'failed', code});
        // Acceptance evidence is committed with delivery only after the submission stage settles.
    }
    if(job.manualAcceptance)await recordManualAcceptance(options,job,job.manualAcceptance.comment);
    return save(options, job, {...job, phase: 'settled', state: 'succeeded'});
}
async function recordManualAcceptance(options:ReviewOperationsOptions,job:ReviewJob,comment:string):Promise<void> {
    const started=Date.now(),{boardId,itemId}=job,stage='operation.accept.comment';
    try{
        await journalCommand(options.journal,options.service,boardId,'review-accept-comment:'+job.id,
            {type:'message',itemId,message:comment,recipientSessionIds:[]});
        options.log({operationId:job.id,boardId,itemId,stage,result:'success',durationMs:Date.now()-started});
    }catch(error){
        options.log({operationId:job.id,boardId,itemId,stage,result:'failure',code:safeCode(error,'OPERATION_ACCEPTANCE_COMMENT_FAILED'),durationMs:Date.now()-started});
        throw error;
    }
}

async function save(options: ReviewOperationsOptions, previous: ReviewJob, next: ReviewJob): Promise<ReviewJob> {
    if (JSON.stringify(previous) === JSON.stringify(next)) return previous;
    const saved = await options.journal.update<ReviewJob>(jobKey(previous.id), current => {
        requireValue(current?.fingerprint === previous.fingerprint, 'OPERATION_IDENTITY_CONFLICT');
        return current.phase === 'settled' ? current : next;
    });
    await options.report?.(saved); return saved;
}

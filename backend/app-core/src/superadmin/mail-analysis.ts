import type {MailExecution} from './mail-execution';
import {t} from '@nestos/common';
import {failure,mailMembers,operation,parseBatch,prepareMailAnalysis,readMailEvidence,sessionTools,validate,type Scope} from '@nestos/mail-tools';

import {verifyShard} from '../session/analysis-boundary';
import {batchGroups,observedBatch,inspectBatch,runAnalysisBatch,type AnalysisHost,type BatchPlan} from '../session/analysis-batch';
import {collectionAccess,mailScope,type CollectionHost} from './mail-collections';

type Execution=MailExecution & {onProgress?(value:{message:string;output:string}):Promise<void>};
type Access=Awaited<ReturnType<typeof collectionAccess>>;
type Request=ReturnType<typeof parseBatch>;
interface Host extends CollectionHost,Pick<AnalysisHost,'services'|'bindChild'> {
    active:Map<string,AbortController>;
}
async function lookup(scope:Scope,id:string) {
    return inspectBatch(scope,id,scope.actor,scope.sessionId,scope.branch);
}
async function retryGroups(scope:Scope,plan:BatchPlan) {
    if(!plan.retryOf)return;
    const prior=await lookup(scope,plan.retryOf);
    if(prior.digest!==plan.digest||prior.total!==plan.total)throw failure('SESSION_BATCH_CONFLICT');
    const groups=await batchGroups(scope,prior);
    if(groups.some(g=>!['failed','unknown','completed'].includes(g.state)))throw failure('SESSION_BATCH_BUSY');
    if(!groups.some(g=>g.state==='failed'))throw failure('SESSION_BATCH_NO_FAILED_GROUP');
    return groups;
}
const cancelKey=(id:string)=>'session.batch.'+id+'.cancel';
function analysisHost(host:Host,scope:Scope,access:Access,execution:Execution,
    analysis:ReturnType<typeof prepareMailAnalysis>,mode:Request['mode'],signal:AbortSignal):AnalysisHost {
    return {...scope,signal,onPlan:execution.onPlan,onChild:execution.onChild,onBatchProgress:execution.onBatchProgress,
        waitForObservation:execution.waitForObservation,services:host.services,bindChild:host.bindChild,authorize:access.verify,
        title: analysis.title,
        material: (group, signal) => {
            verifyShard({snapshotDigest:access.snapshot.membersDigest, members:mailMembers(scope,access.snapshot)}, group);
            return readMailEvidence(access.snapshot.items, access.read, group, signal, mode);
        },
        presentResult: execution.onProgress ? analysis.presentResult : undefined,
        progress:async (view,presentation)=>{
            const output={...view,goal:analysis.goal,...presentation};
            await execution.onProgress?.({message:t('superadmin.mail.progress',{
                completed:view.completed,total:view.total,failed:view.failed+view.unknown}),output:JSON.stringify(output)});
        }};
}
async function execute(host:Host,execution:Execution,request:Request,signal:AbortSignal) {
    const scope=mailScope(host,execution);
    const access=await collectionAccess(host,execution,request.collectionId);
    const analysis = prepareMailAnalysis(scope, access.snapshot, request);
    const plan: BatchPlan = {...analysis.plan, batchId:'sb-'+operation(scope), owner:scope.actor,
        sessionId:scope.sessionId, branch:scope.branch, taskId:scope.taskId};
    const previous = await retryGroups(scope, plan);
    const stop=new AbortController();
    if(host.active.has(plan.batchId))throw failure('SESSION_BATCH_BUSY');
    host.active.set(plan.batchId,stop);
    try {
        if(await scope.load(cancelKey(plan.batchId)))throw failure('SESSION_BATCH_CANCELLED');
        const controller=analysisHost(host,scope,access,execution,analysis,request.mode,AbortSignal.any([signal,stop.signal]));
        const result=await runAnalysisBatch(controller,plan,analysis.prompt,previous);
        return {...result,mode:request.mode};
    } finally {host.active.delete(plan.batchId);}
}
async function interrupted(host:Host,scope:Scope,plan:BatchPlan) {
    if(host.active.has(plan.batchId))return false;
    if(await scope.load(cancelKey(plan.batchId)))return true;
    const tasks=await host.services.kernel.kernel.listSessionTasks(plan.sessionId);
    const task=tasks.find(row=>row.id===plan.taskId);
    return !task||['cancelled','failed','succeeded'].includes(task.status);
}
async function control(host:Host,execution:Execution,name:string,batchId:string) {
    const scope=mailScope(host,execution),plan=await lookup(scope,batchId);
    if(name==='session_cancel') {
        if(!host.active.has(batchId))throw failure('SESSION_BATCH_NOT_ACTIVE');
        await scope.create(cancelKey(batchId),'1');
        host.active.get(batchId)?.abort(failure('SESSION_BATCH_CANCELLED'));
        return {batchId,status:'cancellation_requested'};
    }
    const access=await collectionAccess(host,execution,plan.sourceId);
    const groups=await batchGroups(scope,plan);
    const unsettled=groups.some(g=>g.state==='pending'||g.state==='analyzing');
    const inactive=unsettled&&await interrupted(host,scope,plan);
    const cancelled=inactive&&!!await scope.load(cancelKey(batchId));
    await access.verify();
    return observedBatch(plan,groups,name==='session_results',inactive,cancelled);
}
export async function mailAnalysis(host:Host,execution:Execution,name:string,args:Record<string,unknown>) {
    const schema=sessionTools.find(tool=>tool.id===name);
    if(!schema)throw failure('SESSION_BATCH_INVALID');
    validate(schema,args);
    if(name!=='session_batch')return control(host,execution,name,String(args.batchId));
    const request=parseBatch(args);
    return execute(host,execution,request,execution.abortSignal);
}

import {createModuleLogger} from '@nestos/common';
import type {AnalysisTracking,BatchPlan,batchView} from '../session/analysis-batch';
import {deny,requireScope,type ResourceContext} from './contracts';
import {analyzeFiles} from './files';
import {mailAnalysis} from './mail';
import type {Input} from './state';
import {finishAnalysis,noteAnalysis,updateAnalysis} from '../superadmin/analysis-progress';

type Acceptance={status:'accepted';operationId:string;batchId:string;total:number;groups:number};
type Progress=ReturnType<typeof batchView>;
type Running={taskId:string;accepted:Promise<Acceptance>;progress?:Progress;lastProgressAt?:number};
const active=new WeakMap<ResourceContext['runtime'],Running>();
const log=createModuleLogger('mcp.analysis');

function track(context:ResourceContext,job:Running,operationId:string,accept:(receipt:Acceptance)=>void):AnalysisTracking {
    return {
        async onPlan(plan) {
            const {batchId,total,batchSize}=plan;
            await noteAnalysis(context.runtime.kernel.kernel,plan,context.grantId);
            accept({status:'accepted',operationId,batchId,total,groups:Math.ceil(total/batchSize)});
        },
        onBatchProgress(view) {
            job.progress=view;
            job.lastProgressAt=Date.now();
            updateAnalysis(context.runtime.kernel.kernel,view);
            context.runtime.superadmin?.notifyAnalysisProgress(context.sessionId);
        },
    };
}

async function execute(context:ResourceContext,job:Running,input:Input,accept:(receipt:Acceptance)=>void) {
    const lease=await context.retainTask?.();
    if(!lease)deny('SESSION_BATCH_LEASE_UNAVAILABLE');
    try {
        const task={...context,...track(context,job,String(input.operationId),accept),
            signal:lease.signal,verify:()=>lease.verify()};
        await task.verify();
        const analyze=String(input.collectionId).startsWith('fc-')?analyzeFiles:mailAnalysis;
        await analyze(task,job.taskId,input);
    } finally {
        finishAnalysis(context.runtime.kernel.kernel);
        lease.dispose();
        if(job.progress)context.runtime.superadmin?.notifyAnalysisProgress(context.sessionId);
    }
}

/** Only acknowledgement is request-scoped. The existing batch runner owns all work and recovery. */
export function startAnalysis(context:ResourceContext,id:string,input:Input) {
    requireScope(context,'analysis.run');
    const current=active.get(context.runtime);
    if(current?.taskId===id)return current.accepted;
    if(current)deny('SESSION_BATCH_BUSY');
    const started=Date.now();
    let accept!:(receipt:Acceptance)=>void,reject!:(cause:unknown)=>void;
    const accepted=new Promise<Acceptance>((resolve,fail)=>{accept=resolve;reject=fail;});
    const job:Running={taskId:id,accepted};
    active.set(context.runtime,job);
    const entry={operation:'mcp.analysis',operationId:id,sessionId:context.sessionId,stage:'settle'};
    void execute(context,job,input,accept).then(()=>{
        log.info('mcp.analysis',{...entry,result:'settled',durationMs:Date.now()-started});
    },error=>{
        const code=typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)?error.code:'SESSION_BATCH_FAILED';
        log.warn('mcp.analysis',{...entry,result:'failure',code,durationMs:Date.now()-started});
        reject(error);
    }).finally(()=>active.delete(context.runtime));
    return accepted;
}

/** Pending rows after process loss can be reattached with the same operation, never a fresh ID. */
export function liveProgress(context:ResourceContext,plan:BatchPlan) {
    const job=active.get(context.runtime);
    if(job?.taskId!==plan.taskId||job.progress?.batchId!==plan.batchId)return;
    return {...job.progress,lastProgressAt:job.lastProgressAt,retryAfterMs:1000};
}

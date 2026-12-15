import type {SuperadminAnalysisProgress} from '@nestos/app-contracts/superadmin';
import {sha256HexSync} from '@nestos/common';
import {KernelErrorCode,type Kernel} from '@nestos/durable-kernel';
import {batchGroups,batchView,inspectBatch,observedBatch,type BatchPlan} from '../session/analysis-batch';

const keyFor=(owner:string,branch:string)=>'mcp.analysis.latest.'+sha256HexSync(JSON.stringify([owner,branch]));
type Position={grantId:string;batchId:string;updatedAt:number};
type Live={sessionId:string;key:string;progress?:SuperadminAnalysisProgress};
const live=new WeakMap<Kernel,Live>();

function summary(view:ReturnType<typeof batchView>,updatedAt:number):SuperadminAnalysisProgress {
    const {batchId,status,total,completed,failed,cancelled,unknown,truncated,conflicts}=view;
    const groups=view.groups.map(({index,offset,count,state,childSessionId})=>({index,offset,count,state,childSessionId}));
    return {batchId,status,total,completed,failed,cancelled,unknown,truncated,conflicts,groups,updatedAt};
}

/** Only persist a locator. Query existing group receipts after restart instead of maintaining a second journal. */
export async function noteAnalysis(kernel:Kernel,plan:BatchPlan,grantId:string) {
    const {sessionId,batchId,owner,branch}=plan,key=keyFor(owner,branch);
    await kernel.setShared(sessionId,key,{grantId,batchId,updatedAt:Date.now()},{history:'latest'});
    live.set(kernel,{sessionId,key});
}
export function updateAnalysis(kernel:Kernel,view:ReturnType<typeof batchView>) {
    const row=live.get(kernel);
    if(row)row.progress=summary(view,Date.now());
}
export function finishAnalysis(kernel:Kernel) {live.delete(kernel);}

async function persisted(kernel:Kernel,sessionId:string,key:string,owner:string,branch:string) {
    const session=await kernel.inspectSession(sessionId);
    const pointer=(await session.getShared<Position>(key))?.value;
    if(!pointer)return;
    const load=async(name:string)=>(await session.getShared<string>('mcp.'+pointer.grantId+'.'+name))?.value;
    const store={load,authorize:async()=>{}};
    const plan=await inspectBatch(store,pointer.batchId,owner,sessionId,branch);
    const [groups,cancelled]=await Promise.all([batchGroups(store,plan),load('session.batch.'+plan.batchId+'.cancel')]);
    const updatedAt=Math.max(pointer.updatedAt,...groups.map(g=>g.updatedAt??0));
    return summary(observedBatch(plan,groups,false,true,!!cancelled),updatedAt);
}

export async function latestAnalysis(kernel:Kernel,sessionId:string,owner:string,branch:string) {
    const key=keyFor(owner,branch),row=live.get(kernel);
    if(row?.key===key&&row.sessionId===sessionId)return row.progress;
    try {return await persisted(kernel,sessionId,key,owner,branch);}
    catch(error) {
        if((error as {code?:string}).code!==KernelErrorCode.SESSION_NOT_FOUND)throw error;
    }
}

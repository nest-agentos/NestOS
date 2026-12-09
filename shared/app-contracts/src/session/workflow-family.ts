import type {RoomWorkflowOperatorPort,WorkflowRunSummary} from '../ports/room-chains';
import {roomChainPath,roomPath} from './room-route';

type View=Awaited<ReturnType<RoomWorkflowOperatorPort['readBranch']>>;
export interface WorkflowFamilyItem {path:string;title:string;at:number;hasChildren:boolean;progress?:string;archived?:boolean}
export function workflowRoot(project:string,run:WorkflowRunSummary):WorkflowFamilyItem {
    const path=run.roomId && !run.hasChildren?roomPath(project,run.roomId):roomChainPath(project,run.runId,run.branchId);
    const progress=run.stageCount && run.stageCount>1?`${run.completedStages ?? 0}/${run.stageCount}`:undefined;
    return {path,title:run.title,at:run.createdAt,hasChildren:!!run.hasChildren,progress,...(run.archivedAt!==undefined && {archived:true})};
}

/** Project and tag navigation share the same branch cut, scope grouping, and attempt identities. */
export function workflowChildren(project:string,view:View,parent?:string):WorkflowFamilyItem[] {
    const {branchId,runId}=view.branch,path=(i?:string)=>roomChainPath(project,runId,branchId,i);
    const single=view.plan.nodes.length===1 && view.plan.nodes[0]?.lifecycleMode==='interactive';
    const stages=single?[]:view.invocations.filter(i=>i.nodeId!=='$input');
    const heads=new Map<string,string>(),specs=new Map(view.plan.nodes.map(n=>[n.nodeId,n]));
    for(const row of [...stages].sort((a,b)=>a.attemptSeq-b.attemptSeq)) if(!row.scopeTag) heads.set(row.nodeId,row.invocationId);
    const rows=stages.map(r=>{
        const head=heads.get(r.nodeId),spec=specs.get(r.nodeId),name=spec?.executor.nodeKind==='swarm_room'?spec.executor.settings.title:r.nodeId;
        return {id:r.invocationId,parent:head===r.invocationId?undefined:head,path:path(r.invocationId),
            title:[name,r.scopeTag,r.attemptSeq>1?'#'+r.attemptSeq:undefined].filter(Boolean).join(' · '),at:r.statusSince ?? 0};
    });
    const parents=new Set(rows.map(r=>r.parent));
    const children=rows.filter(r=>r.parent===parent).map(r=>({path:r.path,title:r.title,at:r.at,hasChildren:parents.has(r.id)}));
    if(!parent) for(const branch of view.branches ?? []) if(branch.forkPoint?.branchId===branchId)
        children.push({path:roomChainPath(project,runId,branch.branchId),title:'⑂ '+branch.branchId.slice(0,8),at:0,hasChildren:true});
    return children;
}

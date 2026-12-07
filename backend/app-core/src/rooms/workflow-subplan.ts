import {sha256HexSync} from '@nestos/common';
import type {SubPlanSpec,RunnableNode} from '@nestos/app-contracts/services';
import {permittedSubplan,validateWorkflowGraph} from './workflow-routing';
import {fail} from './rules';

export function insertWorkflowSubplan(plan:SubPlanSpec,parent:RunnableNode,child:SubPlanSpec,identity:string) {
    const depth=(parent.nestingDepth ?? 0)+1;
    if (depth>plan.policy.maxDepth) return fail('SUBPLAN_DEPTH_EXCEEDED');
    if (!permittedSubplan(plan,child)) return fail('SUBPLAN_SWARM_NOT_ALLOWED');
    if (child.nodes.some(n=>n.nestingDepth!==undefined && (!Number.isSafeInteger(n.nestingDepth) || n.nestingDepth<0))) return fail('SUBPLAN_DEPTH_EXCEEDED');
    validateWorkflowGraph(child);
    const id=(s:string)=>'nested-'+sha256HexSync(JSON.stringify([parent.nodeId,identity,s])).slice(0,40);
    const leaves=child.nodes.filter(n=>!child.nodes.some(other=>other.dependsOn.includes(n.nodeId))).map(n=>id(n.nodeId));
    const nested=child.nodes.map(n=>({...n,nodeId:id(n.nodeId),nestingDepth:depth+(n.nestingDepth ?? 0),
        dependsOn:n.dependsOn.length?n.dependsOn.map(id):[parent.nodeId],
        onSignal:n.onSignal.map(edge=>({...edge,targetNodeId:id(edge.targetNodeId)})),
        ...(n.scatterBy?{scatterBy:{...n.scatterBy,sourceNodeId:id(n.scatterBy.sourceNodeId),reducerNodeId:id(n.scatterBy.reducerNodeId)}}:{})}));
    if (nested.some(n=>n.nestingDepth>plan.policy.maxDepth)) return fail('SUBPLAN_DEPTH_EXCEEDED');
    const nodes=plan.nodes.map(n=>n.nodeId===parent.nodeId?parent:{...n,
        dependsOn:n.dependsOn.flatMap(dep=>dep===parent.nodeId?leaves:[dep])});
    const result={...plan,nodes:[...nodes,...nested]};
    validateWorkflowGraph(result);
    return result;
}

export function expandSavedSubplans(plan:SubPlanSpec,lookup:(revision:string)=>SubPlanSpec) {
    if (!Number.isSafeInteger(plan.policy?.maxDepth) || plan.policy.maxDepth<1) return fail('INVALID_WORKFLOW_POLICY');
    let current=plan;
    for (;;) {
        const next=current.nodes.find(n=>n.executor.nodeKind==='sub_chain');
        if (!next || next.executor.nodeKind!=='sub_chain') return current;
        const key=next.executor.playbookRevisionId,child=lookup(key);
        const node:RunnableNode={...next,executor:{nodeKind:'deterministic_gate',registeredGateId:'subplan-entry'}};
        current=insertWorkflowSubplan(current,node,child,key);
    }
}

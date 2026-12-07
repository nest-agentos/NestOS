import type {BlackboardSnapshot, ControlPlaneSignal, NodeInvocation, NodeStatus, RunnableNode, SubPlanSpec} from '@nestos/app-contracts/services';
import {fail} from './rules';

export interface RoutingView {
    plan: SubPlanSpec;
    invocations: readonly NodeInvocation[];
    snapshots: readonly BlackboardSnapshot[];
}

export interface WorkflowAllocation {
    nodeId: string;
    pinnedSnapshotIds: string[];
    pinnedEntryIds: string[];
    status: 'queued' | 'waiting_approval';
}

function ancestors(nodes: readonly RunnableNode[], id: string): Set<string> {
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    const found = new Set<string>(), pending = [...(byId.get(id)?.dependsOn ?? [])];
    while (pending.length) {
        const next = pending.pop()!;
        if (found.has(next)) continue;
        const node = byId.get(next) ?? fail('UNKNOWN_DEPENDENCY');
        found.add(next);
        pending.push(...node.dependsOn);
    }
    return found;
}

export function workflowDescendants(plan: SubPlanSpec, target: string): string[] {
    return plan.nodes.filter(node => node.nodeId===target || ancestors(plan.nodes,node.nodeId).has(target)).map(node=>node.nodeId);
}

export function validateWorkflowGraph(plan: SubPlanSpec): void {
    if (!Array.isArray(plan.nodes) || plan.nodes.some(node=>typeof node?.nodeId!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(node.nodeId)
        || !Array.isArray(node.dependsOn) || !Array.isArray(node.onSignal))) fail('INVALID_WORKFLOW_NODE');
    if (!plan.nodes.length || new Set(plan.nodes.map(node => node.nodeId)).size !== plan.nodes.length) fail('INVALID_WORKFLOW_GRAPH');
    for (const node of plan.nodes) {
        const upstream = ancestors(plan.nodes, node.nodeId);
        if (upstream.has(node.nodeId)) fail('CYCLIC_WORKFLOW_GRAPH');
        if (node.scatterBy) validateScatter(plan,node);
        const targets = new Set<string>();
        for (const edge of node.onSignal) {
            if (edge.signal !== 'REVISE' || !upstream.has(edge.targetNodeId) || targets.has(edge.targetNodeId)
                || !Number.isSafeInteger(edge.maxIterations) || edge.maxIterations < 1) fail('INVALID_REVISION_EDGE');
            targets.add(edge.targetNodeId);
        }
    }
}

function validateScatter(plan:SubPlanSpec,node:RunnableNode) {
    const spec=node.scatterBy!,policy=spec.failurePolicy,reducer=plan.nodes.find(n=>n.nodeId===spec.reducerNodeId);
    if (!node.dependsOn.includes(spec.sourceNodeId) || !spec.entryId || !reducer?.dependsOn.includes(node.nodeId)
        || plan.nodes.some(n=>n.dependsOn.includes(node.nodeId) && n!==reducer)
        || !policy || !['all_must_succeed','best_effort_with_warning','quorum'].includes(policy.kind)) fail('INVALID_SCATTER_PLAN');
    if (policy.kind==='quorum' && (!Number.isSafeInteger(policy.minimumSucceeded) || policy.minimumSucceeded<1)) fail('INVALID_SCATTER_QUORUM');
}

function latestAttempts(view: RoutingView) {
    const attempts = new Map<string,NodeInvocation>();
    for (const row of view.invocations) {
        if (!row.scopeTag && row.attemptSeq > (attempts.get(row.nodeId)?.attemptSeq ?? 0)) attempts.set(row.nodeId, row);
    }
    return attempts;
}

export function allocateWorkflowNode(view: RoutingView, node: RunnableNode, sources: readonly NodeInvocation[]): WorkflowAllocation {
    const pins = new Set(sources.flatMap(source => [...source.pinnedSnapshotIds]));
    for (const source of sources) if (source.publishedSnapshotId) pins.add(source.publishedSnapshotId);
    const entries = new Set(view.snapshots.filter(snapshot => pins.has(snapshot.snapshotId)).flatMap(snapshot => snapshot.entryIds));
    return {nodeId:node.nodeId, pinnedSnapshotIds:[...pins], pinnedEntryIds:[...entries],
        status:node.checkpointBeforeStart ? 'waiting_approval' : 'queued'};
}

/** A rerun supersedes consumers of the old cut even when the node is several edges upstream. */
export function readyWorkflowNodes(view: RoutingView): WorkflowAllocation[] {
    const latest = latestAttempts(view);
    const satisfied = new Set<string>(), waiting = new Set(view.plan.nodes);
    const ready: WorkflowAllocation[] = [];
    for (let progress = true; progress;) {
        progress = false;
        for (const node of waiting) {
            if (!node.dependsOn.every(id => satisfied.has(id))) continue;
            const sources = node.dependsOn.map(id => latest.get(id)!);
            const row = latest.get(node.nodeId);
            const allocation = allocateWorkflowNode(view, node, sources);
            if (!row || !allocation.pinnedSnapshotIds.every(id => row.pinnedSnapshotIds.includes(id))) ready.push(allocation);
            else if (row.status === 'completed' || row.status === 'partial_completed') satisfied.add(node.nodeId);
            waiting.delete(node);
            progress = true;
        }
    }
    return ready;
}

export function routeWorkflowSignal(view: RoutingView, sender: NodeInvocation, control: ControlPlaneSignal, revisions: number):
    {status: NodeStatus; code?: string; allocation?: WorkflowAllocation} {
    if (control.signal === 'PASS') return {status:'completed'};
    if (control.signal === 'BLOCKED') return {status:'blocked',code:control.blockerReasonCode};
    if (control.signal==='PROPOSE_SUBPLAN') {
        const parent=view.plan.nodes.find(n=>n.nodeId===sender.nodeId);
        if ((parent?.nestingDepth ?? 0)>=view.plan.policy.maxDepth) return {status:'blocked',code:'SUBPLAN_DEPTH_EXCEEDED'};
        if (!control.subPlanDraft?.policy) return fail('INVALID_WORKFLOW_PLAN');
        validateWorkflowGraph(control.subPlanDraft);
        return {status:'waiting_approval',code:'SUBPLAN_CONFIRMATION_REQUIRED'};
    }
    const source = view.plan.nodes.find(node => node.nodeId === sender.nodeId);
    const edge = source?.onSignal.find(item => item.targetNodeId === control.targetNodeId);
    const target = view.plan.nodes.find(node => node.nodeId === control.targetNodeId);
    if (!edge || !target) return fail('INVALID_REVISION_EDGE');
    if (revisions >= edge.maxIterations) return {status:'waiting_approval',code:'REVISION_LIMIT'};
    const allocation = allocateWorkflowNode(view, target, [sender]);
    return {status:'completed',allocation};
}

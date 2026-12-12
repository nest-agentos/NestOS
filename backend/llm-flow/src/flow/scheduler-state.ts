import type { TaskHandle, SessionHandle } from '@nestos/durable-kernel';
import type { DagRunSpec } from '../contracts';
import type { DelegationGroup, EdgeState } from './delegation-runtime';
import type { SchedulerCheckpoint } from './scheduler-checkpoint';
import { withDispatchWorkspace } from './structured/limits';
import { restoreFlowSkips, serializeFlowSkips } from './skip-state';
import { FlowVariableStore } from './variables';

/** Reconstruct collections from durable data; never select new host policy on resume. */
export function createSchedulerCollections(spec: DagRunSpec, saved: SchedulerCheckpoint | undefined,
    routeEdgeIds: Set<string>, workspaceDirectory?: string) {
    const nodes = saved ? saved.startedAt === 0 ? saved.nodes.map(node => withDispatchWorkspace(node, workspaceDirectory)) : [...saved.nodes]
        : spec.nodes.map(node => withDispatchWorkspace(node, workspaceDirectory));
    const edges = [...(saved?.edges ?? spec.edges)];
    return {
        nodes, edges,
        delegationDepth: new Map(saved?.delegationDepth ?? nodes.map(node => [String(node.id), 0] as [string, number])),
        delegationGroups: restoreDelegationGroups(saved),
        delegationGroupByChild: new Map<string, string>(saved?.delegationGroupByChild),
        skipped: new Set<string>(saved?.skipped),
        skipRecords: restoreFlowSkips(saved?.skipRecords),
        detachedNodes: new Set<string>(saved?.detachedNodes),
        appliedPatches: new Map<string, string>(saved?.appliedPatches),
        appliedGraphRetries: new Set<string>(saved?.appliedGraphRetries),
        completionOrder: [...(saved?.completionOrder ?? [])],
        dispatchOrder: [...(saved?.dispatchOrder ?? [])],
        nodeGenerations: new Map<string, number>(saved?.nodeGenerations ?? []),
        edgeState: new Map<string, EdgeState>(saved?.edgeState
            ?? edges.map(edge => [edge.id, routeEdgeIds.has(edge.id) ? 'pending' : 'active'])),
        variableStore: new FlowVariableStore(spec, saved?.variables),
    };
}

export type SchedulerCollections = ReturnType<typeof createSchedulerCollections>;
type SnapshotHeader = Pick<SchedulerCheckpoint, 'controlTreeVersion' | 'invocationIdentityVersion' | 'contextProgramVersion' | 'spec' | 'parameters' | 'sessionContext'
    | 'catalog' | 'consumedTokens' | 'startedAt' | 'nodeDefaults' | 'nodeConnections'>;

/** Preserve the existing version-1 wire format; transient handles serialize as ids. */
export function snapshotSchedulerCollections(state: SchedulerCollections, instances: Map<string, TaskHandle[]>,
    completed: Set<string>, header: SnapshotHeader): SchedulerCheckpoint {
    return {
        ...header, version: 1, variables: state.variableStore.state,
        instances: [...instances].map(([id, handles]) => [id, handles.map(handle => handle.id)]),
        appliedGraphRetries: [...state.appliedGraphRetries],
        completed: [...completed], nodes: state.nodes, edges: state.edges, edgeState: [...state.edgeState],
        delegationDepth: [...state.delegationDepth], delegationGroupByChild: [...state.delegationGroupByChild],
        delegationGroups: [...state.delegationGroups].map(([id, group]) => [id, { ...group,
            children: [...group.children], completed: [...group.completed], succeeded: [...group.succeeded] }]),
        skipped: [...state.skipped], skipRecords: serializeFlowSkips(state.skipRecords),
        detachedNodes: [...state.detachedNodes], appliedPatches: [...state.appliedPatches],
        completionOrder: state.completionOrder, dispatchOrder: state.dispatchOrder, nodeGenerations: [...state.nodeGenerations],
    };
}

export async function attachSchedulerInstances(session: Pick<SessionHandle, 'attachTask'>,
    saved: SchedulerCheckpoint | undefined, instances: Map<string, TaskHandle[]>): Promise<void> {
    if (!saved) return;
    // Batch across nodes and iterations. Do not expose a partially restored scheduler on failure.
    const staged = new Map<string, TaskHandle[]>();
    let batch: Promise<void>[] = [];
    for (const [id, taskIds] of saved.instances) {
        const handles: TaskHandle[] = [];
        staged.set(id, handles);
        for (const [index, taskId] of taskIds.entries()) {
            batch.push(session.attachTask(taskId).then(handle => {
                if (handle.id !== taskId) throw new TypeError('Invalid Flow scheduler checkpoint: task identity');
                handles[index] = handle;
            }));
            if (batch.length === 32) {
                await finishBatch(batch);
                batch = [];
            }
        }
    }
    if (batch.length) await finishBatch(batch);
    for (const [id, handles] of staged) instances.set(id, handles);
}

async function finishBatch(batch: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(batch);
    const error = results.find(result => result.status === 'rejected');
    if (error?.status === 'rejected') throw error.reason;
}

function restoreDelegationGroups(saved: SchedulerCheckpoint | undefined): Map<string, DelegationGroup> {
    return new Map(saved?.delegationGroups.map(([id, group]) => [id, { ...group,
        children: new Set(group.children), completed: new Set(group.completed), succeeded: new Set(group.succeeded) }]));
}

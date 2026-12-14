import type {NodeInvocation, NodeStatus, RunnableNode, SubPlanSpec} from '@nestos/app-contracts/services';
import type {SwarmTone} from '@nestos/workbench-ui';

export type DisplayStatus = NodeStatus | 'upstream_blocked' | 'stale';

export interface StageState {
    node: RunnableNode;
    index: number;
    layer: number;
    latest?: NodeInvocation;
    history: NodeInvocation[];
    scoped: NodeInvocation[];
    displayStatus: DisplayStatus;
    muted: boolean;
}

const ACTIVE_UPSTREAM = new Set<DisplayStatus>([
    'pending', 'queued', 'running', 'waiting_approval', 'paused_human', 'paused_auth', 'stale',
]);
const HALTED_UPSTREAM = new Set<DisplayStatus>(['blocked', 'upstream_blocked', 'canceled', 'canceling']);

export function displayStatusTone(status?: DisplayStatus): SwarmTone {
    if (status === 'completed') return 'success';
    if (status === 'partial_completed') return 'warning';
    if (status === 'blocked') return 'danger';
    if (status === 'waiting_approval' || status === 'paused_human' || status === 'paused_auth') return 'warning';
    if (status === 'running' || status === 'queued') return 'info';
    return 'neutral';
}

function computeLayers(nodes: readonly RunnableNode[]): Map<string, number> {
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    const depth = new Map<string, number>();
    const visit = (id: string, seen: Set<string>): number => {
        if (depth.has(id)) return depth.get(id)!;
        if (seen.has(id)) return 0;
        seen.add(id);
        const node = byId.get(id);
        const level = node?.dependsOn.length
            ? 1 + Math.max(...node.dependsOn.map(dep => visit(dep, seen)))
            : 0;
        depth.set(id, level);
        return level;
    };
    nodes.forEach(node => visit(node.nodeId, new Set()));
    return depth;
}

function resolveDisplayStatus(
    latest: NodeInvocation | undefined,
    upstreams: readonly StageState[],
): {displayStatus: DisplayStatus; muted: boolean} {
    if (upstreams.some(up => HALTED_UPSTREAM.has(up.displayStatus))) {
        return {displayStatus: 'upstream_blocked', muted: true};
    }
    const upstreamPending = upstreams.some(up => ACTIVE_UPSTREAM.has(up.displayStatus));
    if (upstreamPending) {
        return latest ? {displayStatus: 'stale', muted: true} : {displayStatus: 'pending', muted: false};
    }
    const superseded = !!latest && upstreams.some(
        up => up.latest?.publishedSnapshotId && !latest.pinnedSnapshotIds.includes(up.latest.publishedSnapshotId),
    );
    if (superseded) return {displayStatus: 'stale', muted: true};
    return {displayStatus: latest?.status ?? 'pending', muted: false};
}

export function computeStageStates(
    plan: SubPlanSpec,
    invocations: readonly NodeInvocation[],
): {stages: StageState[]; layers: StageState[][]} {
    const depths = computeLayers(plan.nodes);
    const primaryByNode = new Map<string, NodeInvocation[]>();
    const scopedByNode = new Map<string, NodeInvocation[]>();
    for (const row of invocations) {
        const target = row.scopeTag ? scopedByNode : primaryByNode;
        const list = target.get(row.nodeId) ?? [];
        list.push(row);
        target.set(row.nodeId, list);
    }
    const ordered = plan.nodes
        .map((node, idx) => ({node, idx, layer: depths.get(node.nodeId) ?? 0}))
        .sort((a, b) => a.layer - b.layer || a.idx - b.idx);
    const byId = new Map<string, StageState>();
    const stages: StageState[] = [];
    const layers: StageState[][] = [];
    ordered.forEach(({node, layer}, position) => {
        const primary = [...(primaryByNode.get(node.nodeId) ?? [])].sort((a, b) => a.attemptSeq - b.attemptSeq);
        const latest = primary.at(-1);
        const history = primary.slice(0, -1).reverse();
        const upstreams = node.dependsOn.map(id => byId.get(id)).filter((s): s is StageState => !!s);
        const {displayStatus, muted} = resolveDisplayStatus(latest, upstreams);
        const stage: StageState = {
            node, index: position + 1, layer, latest, history,
            scoped: scopedByNode.get(node.nodeId) ?? [], displayStatus, muted,
        };
        byId.set(node.nodeId, stage);
        stages.push(stage);
        (layers[layer] ??= []).push(stage);
    });
    return {stages, layers};
}

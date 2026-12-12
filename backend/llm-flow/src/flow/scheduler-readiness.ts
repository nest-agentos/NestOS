import type { TaskHandle } from '@nestos/durable-kernel';
import type { DagNodeDefinition, DagEdgeDefinition, DagRunSpec } from '../contracts';
import type { EdgeState } from './delegation-runtime';
import { recordFlowSkip, type FlowSkipCause, type FlowSkipReason, type FlowSkipRecords } from './skip-state';

/** Live scheduler state; skipping a non-loop node is an explicit state transition. */
export interface SchedulerReadiness {
    spec: Pick<DagRunSpec, 'parameterScopes'>;
    nodes: DagNodeDefinition[];
    edges: DagEdgeDefinition[];
    callInputs: Record<string, unknown>;
    instances: Map<string, TaskHandle[]>;
    skipped: Set<string>;
    detachedNodes: Set<string>;
    loopNodes: Set<string>;
    backEdges: Set<string>;
    routeEdgeIds: Set<string>;
    edgeState: Map<string, EdgeState>;
    dispatchOrder: string[];
    /** Optional so readiness tests without a scheduler ledger keep working. */
    skipRecords?: FlowSkipRecords;
    maxIterations(node: DagNodeDefinition): number;
    doneAt(nodeId: string, iteration: number): boolean;
    latestDone(nodeId: string): boolean;
}

/** Build from the current graph on each pass so patches and graph retries need no cache invalidation. */
function readinessIndex(state: SchedulerReadiness) {
    const incoming = new Map<string, DagEdgeDefinition[]>(), next = new Map<string, string[]>();
    const sources = new Map<string, string[]>();
    for (const edge of state.edges) {
        append(incoming, edge.to, edge);
        append(next, edge.from, edge.to);
    }
    const scopes = state.spec.parameterScopes ?? {};
    const prefixes = Object.keys(scopes).filter(prefix => scopes[prefix].source);
    const custom = prefixes.filter(prefix => !prefix.endsWith('/'));
    if (prefixes.length) for (const {id} of state.nodes) {
        const matches = custom.filter(prefix => id.startsWith(prefix));
        for (let i = id.indexOf('/'); i >= 0; i = id.indexOf('/', i + 1)) {
            const prefix = id.slice(0, i + 1);
            if (scopes[prefix]?.source) matches.push(prefix);
        }
        for (const prefix of matches) {
            const source = scopes[prefix].source!;
            append(sources, id, source);
            append(next, source, id);
        }
    }
    return {incoming, next, sources};
}

function append<T>(index: Map<string, T[]>, key: string, value: T) {
    const list = index.get(key);
    if (list) list.push(value);
    else index.set(key, [value]);
}

export function readyFlowNodes(state: SchedulerReadiness): DagNodeDefinition[] {
    const {incoming, next, sources} = readinessIndex(state);
    const nodes = new Map(state.nodes.map(node => [node.id, node]));
    const pending = new Set(nodes.keys()), ready = new Set<string>();
    // Revisit only consumers whose dependency became inactive, including function input barriers.
    for (const id of pending) {
        pending.delete(id);
        const node = nodes.get(id);
        if (!node || state.skipped.has(id)) continue;
        if (nodeReady(state, node, incoming.get(id) ?? [], sources.get(id) ?? [])) ready.add(id);
        else ready.delete(id);
        if (!state.skipped.has(id)) continue;
        for (const target of next.get(id) ?? []) pending.add(target);
    }
    const candidates = state.nodes.filter(node => ready.has(node.id));
    if (!candidates.some(node => node.plugin === 'builtin.return')) return candidates;
    const busy = busyScopes(state, ready);
    return candidates.filter(node => {
        if (node.plugin !== 'builtin.return') return true;
        const prefix = node.id.slice(0, node.id.lastIndexOf('/') + 1);
        return (busy.get(prefix) ?? 0) <= (state.detachedNodes.has(node.id) ? 0 : 1);
    });
}

/** Each active member blocks returns in its own scope and all of its ancestors. */
function busyScopes(state: SchedulerReadiness, ready: Set<string>) {
    const counts = new Map<string, number>();
    const increment = (prefix: string) => counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    for (const {id} of state.nodes) {
        if (state.detachedNodes.has(id)) continue;
        if (!ready.has(id) && !state.instances.get(id)?.some((_, index) => !state.doneAt(id, index + 1))) continue;
        increment('');
        for (let i = id.indexOf('/'); i >= 0; i = id.indexOf('/', i + 1)) increment(id.slice(0, i + 1));
    }
    return counts;
}

function nodeReady(state: SchedulerReadiness, node: DagNodeDefinition, incoming: DagEdgeDefinition[], sources: string[]): boolean {
    const iteration = (state.instances.get(node.id)?.length ?? 0) + 1;
    const skippedSource = sources.find(id => state.skipped.has(id));
    if (skippedSource) return skipNode(state, node, iteration, 'call-source-skipped', { nodeId: skippedSource });
    if (sources.some(id => !Object.hasOwn(state.callInputs, id))) return false;
    if (iteration > state.maxIterations(node)) return false;
    if (iteration > 1 && !state.doneAt(node.id, iteration - 1)) return false;
    if (node.plugin === 'builtin.loop' && iteration > 1 && loopMembers(node).some(id =>
        (state.instances.get(id)?.length ?? 0) >= iteration - 1 && !state.doneAt(id, iteration - 1))) return false;
    return incomingReady(state, node, iteration, incoming, sources);
}

function incomingReady(state: SchedulerReadiness, node: DagNodeDefinition, iteration: number,
    incoming: DagEdgeDefinition[], sources: string[]): boolean {
    if (!incoming.length) return true;
    const gates = incoming.filter(edge => state.routeEdgeIds.has(edge.id));
    if (gates.length && gates.every(edge => edgeStatus(state, edge) === 'inactive')) {
        return skipNode(state, node, iteration, 'branch-not-selected', edgeCause(gates[0]));
    }
    // Reference and function input barriers cannot reactivate a disabled branch.
    const branchEdges = incoming.filter(edge => !edge.dependencyOnly && !(edge.kind === 'control' && sources.includes(edge.from)));
    if (branchEdges.length && branchEdges.every(edge => edgeStatus(state, edge) === 'inactive')) {
        // A deselected route edge differs from a branch whose producer was itself skipped.
        const deciding = branchEdges[0];
        const reason: FlowSkipReason = state.skipped.has(deciding.from) ? 'upstream-skipped' : 'branch-not-selected';
        return skipNode(state, node, iteration, reason, edgeCause(deciding));
    }
    const active = incoming.filter(edge => !state.backEdges.has(edge.id) && edgeStatus(state, edge) === 'active');
    const pending = incoming.filter(edge => !state.backEdges.has(edge.id) && edgeStatus(state, edge) === 'pending');
    const backActive = incoming.filter(edge => state.backEdges.has(edge.id) && edgeStatus(state, edge) === 'active');
    const backPending = incoming.filter(edge => state.backEdges.has(edge.id) && edgeStatus(state, edge) === 'pending');
    if (!active.length && !pending.length && !backActive.length && !backPending.length) {
        return skipNode(state, node, iteration, 'upstream-skipped', incoming[0] ? edgeCause(incoming[0]) : undefined);
    }
    if (pending.length || (iteration > 1 && backPending.length)) return false;
    return active.every(edge => forwardReady(state, node, edge, iteration))
        && backReady(state, backActive, iteration);
}

function forwardReady(state: SchedulerReadiness, node: DagNodeDefinition, edge: DagEdgeDefinition, iteration: number): boolean {
    if (state.skipped.has(edge.from)) return true;
    const sameLoop = state.loopNodes.has(node.id) && state.loopNodes.has(edge.from);
    if (node.plugin === 'builtin.join' && edge.kind !== 'control') {
        return sameLoop ? (state.instances.get(edge.from)?.length ?? 0) >= iteration : state.instances.has(edge.from);
    }
    return sameLoop ? state.doneAt(edge.from, iteration) : state.latestDone(edge.from);
}

function backReady(state: SchedulerReadiness, edges: DagEdgeDefinition[], iteration: number): boolean {
    if (iteration <= 1 || !edges.length) return true;
    if (state.dispatchOrder.length) return state.dispatchOrder.length >= iteration - 1
        && state.latestDone(state.dispatchOrder[iteration - 2]);
    return edges.every(edge => state.doneAt(edge.from, iteration - 1));
}

/** Loop members re-enter instead of terminating; everything else records why it never ran. */
function skipNode(state: SchedulerReadiness, node: DagNodeDefinition, iteration: number,
    reason: FlowSkipReason, cause?: FlowSkipCause): false {
    if (state.loopNodes.has(node.id)) return false;
    state.skipped.add(node.id);
    if (state.skipRecords) {
        recordFlowSkip(state.skipRecords, String(node.id), { reason, iteration, ...(cause ? { cause } : {}) });
    }
    return false;
}

function edgeCause(edge: DagEdgeDefinition): FlowSkipCause {
    return { nodeId: String(edge.from), edgeId: String(edge.id) };
}

function edgeStatus(state: SchedulerReadiness, edge: DagEdgeDefinition): EdgeState {
    return state.skipped.has(edge.from) ? 'inactive' : state.edgeState.get(edge.id) ?? 'active';
}

function loopMembers(node: DagNodeDefinition): string[] {
    const config = node.config;
    const members = config && typeof config === 'object' && !Array.isArray(config) && 'members' in config ? config.members : undefined;
    return members as string[];
}

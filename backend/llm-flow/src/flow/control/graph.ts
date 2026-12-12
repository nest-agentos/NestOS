import { componentOrder, edgeIndex } from '../graph';
import type { DagNodeDefinition, DagEdgeDefinition } from '../../contracts';
import { object } from '../structured/value';

type Graph = { nodes: DagNodeDefinition[]; edges: Array<Omit<DagEdgeDefinition, 'input' | 'output'> & { input?: string; output?: string }> };

/** Annotate ownership without collapsing ordinary graph nodes into a controller. */
export function compileControlGraph<T extends Graph>(source: T): T {
    const graph = structuredClone(source);
    const groups = graph.nodes.filter(node => node.plugin === 'builtin.taskGroup');
    if (groups.length) annotateGroups(graph, groups);
    const loops = graph.nodes.filter(node => node.plugin === 'builtin.loop');
    if (loops.length) annotateLoops(graph, loops);
    const joins = graph.nodes.filter(node => node.plugin === 'builtin.join');
    if (!joins.length) return graph;
    const incoming = edgeIndex(graph.edges, 'to');
    for (const join of joins) {
        const inputs = incoming.get(join.id)?.filter(edge => edge.kind !== 'control') ?? [];
        const keys = object(object(join.config).keys);
        if (!inputs.length || new Set(inputs.map(edge => keys[edge.from] ?? edge.from)).size !== inputs.length) throw new Error(`Join requires distinct result keys: ${join.id}`);
        for (const edge of inputs) edge.onFailure = 'continue';
    }
    return graph;
}

function annotateGroups(graph: Graph, groups: DagNodeDefinition[]): void {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const outgoing = edgeIndex(graph.edges, 'from'), owned = new Set<string>();
    const targets = (id: string) => (outgoing.get(id) ?? []).map(edge => nodes.get(edge.to)!);
    for (const group of groups) {
        const members = targets(group.id);
        if (!members.length || members.some(node => !node || ['builtin.taskGroup', 'builtin.loop', 'builtin.join'].includes(node.plugin)))
            throw new Error(`Task group requires ordinary worker nodes: ${group.id}`);
        const join = groupJoin(group, members, targets, owned);
        group.config = { ...object(group.config), members: members.map(node => node.id), joinId: join.id };
        join.config = { ...object(join.config), groupId: group.id };
    }
}

function groupJoin(group: DagNodeDefinition, members: DagNodeDefinition[], targets: (id: string) => DagNodeDefinition[], owned: Set<string>): DagNodeDefinition {
    let join: DagNodeDefinition | undefined;
    for (const worker of members) {
        if (owned.has(worker.id)) throw new Error('Task group member belongs to multiple groups/edges');
        owned.add(worker.id);
        const joins = targets(worker.id).filter(node => node?.plugin === 'builtin.join');
        if (joins.length !== 1 || join && join.id !== joins[0].id) throw new Error(`Task group workers require a common join: ${group.id}`);
        join = joins[0];
    }
    return join!;
}

function annotateLoops(graph: Graph, loops: DagNodeDefinition[]): void {
    const order = componentOrder(graph.nodes, graph.edges);
    const groups = new Map(loops.map(node => [order.get(node.id), [] as DagNodeDefinition[]]));
    for (const node of graph.nodes) groups.get(order.get(node.id))?.push(node);
    for (const loop of loops) annotateLoop(groups.get(order.get(loop.id))!, loop);
}

function annotateLoop(members: DagNodeDefinition[], loop: DagNodeDefinition): void {
    if (members.length < 2) throw new Error(`Loop requires a feedback cycle: ${loop.id}`);
    if (members.some(node => node.plugin === 'builtin.loop' && node.id !== loop.id)) throw new Error('Nested/overlapping loop cycles require separate scopes');
    const rounds = object(loop.config).maxRounds;
    if (!(typeof rounds === 'string' && /^\$\{(?:param|params)\.[\w.-]+\}$/.test(rounds)) && (!Number.isSafeInteger(rounds) || Number(rounds) < 1 || Number(rounds) > 1000)) throw new Error('Loop maxRounds must be between 1 and 1000');
    for (const node of members) {
        const config = object(node.config);
        if (config.maxIterations !== undefined && config.maxIterations !== rounds) throw new Error(`Conflicting loop iteration limit: ${node.id}`);
        node.config = { ...config, maxIterations: rounds };
    }
    loop.config = { ...object(loop.config), members: members.map(node => node.id) };
}

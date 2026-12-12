export interface GraphNode { id: string }
export interface GraphEdge { id: string; from: string; to: string }
export interface GraphCycles {
    /** DFS back edges in original node and edge order. */
    backEdges: Set<string>;
    /** All members of cyclic strongly connected components. */
    loopNodes: Set<string>;
}

export function edgeIndex<E extends GraphEdge>(edges: E[], key: 'from' | 'to'): Map<string, E[]> {
    const index = new Map<string, E[]>();
    for (const edge of edges) {
        const group = index.get(edge[key]);
        if (group) group.push(edge);
        else index.set(edge[key], [edge]);
    }
    return index;
}

interface Vertex {
    id: string;
    index: number;
    low: number;
    cursor: number;
    outgoing: GraphEdge[];
    active: boolean;
    onPath: boolean;
    self: boolean;
}

/** One iterative Tarjan traversal. Components, when requested, are numbered sinks first. */
function traverse(nodes: GraphNode[], edges: GraphEdge[], components?: Map<string, number>): GraphCycles {
    const cycles: GraphCycles = { backEdges: new Set(), loopNodes: new Set() };
    const outgoing = edgeIndex(edges, 'from'), visited = new Map<string, Vertex>();
    const path: Vertex[] = [], stack: Vertex[] = [];
    const enter = (id: string) => {
        const vertex = { id, index: visited.size, low: visited.size, cursor: 0, outgoing: outgoing.get(id) ?? [],
            active: true, onPath: true, self: false };
        visited.set(id, vertex);
        path.push(vertex);
        stack.push(vertex);
    };
    for (const node of nodes) {
        if (visited.has(node.id)) continue;
        enter(node.id);
        while (path.length) {
            const current = path[path.length - 1], edge = current.outgoing[current.cursor++];
            if (!edge) {
                finish(path, stack, cycles, components);
                continue;
            }
            const target = visited.get(edge.to);
            if (!target) enter(edge.to);
            else link(current, target, edge.id, cycles);
        }
    }
    return cycles;
}

function link(vertex: Vertex, target: Vertex, edge: string, cycles: GraphCycles): void {
    if (target.onPath) cycles.backEdges.add(edge);
    if (vertex === target) vertex.self = true;
    if (target.active) vertex.low = Math.min(vertex.low, target.index);
}

function finish(path: Vertex[], stack: Vertex[], cycles: GraphCycles, components?: Map<string, number>): void {
    const vertex = path.pop()!;
    vertex.onPath = false;
    const parent = path[path.length - 1];
    if (parent) parent.low = Math.min(parent.low, vertex.low);
    if (vertex.low !== vertex.index) return;
    const cyclic = vertex.self || stack[stack.length - 1] !== vertex, order = components?.size ?? 0;
    let member: Vertex;
    do {
        member = stack.pop()!;
        member.active = false;
        if (cyclic) cycles.loopNodes.add(member.id);
        components?.set(member.id, order);
    } while (member !== vertex);
}

export function findCycles(nodes: GraphNode[], edges: GraphEdge[]): GraphCycles {
    return traverse(nodes, edges);
}

export function componentOrder(nodes: GraphNode[], edges: GraphEdge[]): Map<string, number> {
    const components = new Map<string, number>();
    traverse(nodes, edges, components);
    return components;
}

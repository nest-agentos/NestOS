import { expect, it } from 'vitest';
import type { DagEdgeDefinition, DagNodeDefinition, DagRunSpec, FlowRevision } from '../src/contracts';
import { findCycles } from '../src/flow/graph';
import { compileControlGraph } from '../src/flow/control/graph';
import { validateFlowRevision } from '../src/flow/validation';
import { validateVariableGraph } from '../src/flow/variables';

function node(id: string, plugin = 'transform'): DagNodeDefinition {
    return { id, name: id, plugin: `builtin.${plugin}`, pluginVersion: '1.0.0', inputs: {}, config: {} };
}
function edge(from: string, to: string): DagEdgeDefinition {
    return { id: `${from}-${to}`, from, to, kind: 'data', output: 'result', input: 'input' };
}
function chain(count: number): DagRunSpec {
    const nodes = Array.from({length: count}, (_, i) => node(String(i)));
    return {nodes, edges: nodes.slice(1).map((next, i) => edge(nodes[i].id, next.id))};
}

it('traverses a 100,000-node path and finds its feedback component without recursion', () => {
    const {nodes, edges} = chain(100_000);
    edges.push(edge('99999', '1'));
    const cycles = findCycles(nodes, edges);
    expect([...cycles.backEdges]).toEqual(['99999-1']);
    expect(cycles.loopNodes.size).toBe(99_999);
    expect(cycles.loopNodes.has('0')).toBe(false);
}, 15000);

it('distinguishes DFS back edges from cross edges to an open parallel component', () => {
    const nodes = ['a', 'b', 'c', 'd', 'e'].map(id => node(id));
    const edges = [edge('a', 'b'), edge('a', 'c'), edge('b', 'a'), edge('c', 'b'), edge('d', 'd'), edge('e', 'b')];
    const cycles = findCycles(nodes, edges);
    expect([...cycles.backEdges]).toEqual(['b-a', 'd-d']);
    expect(cycles.loopNodes).toEqual(new Set(['a', 'b', 'c', 'd']));
});

it('compiles a 10,000-way task group and keeps original worker order and join wiring', () => {
    const workers = Array.from({length: 10_000}, (_, i) => node(String(i)));
    const graph = {nodes: [node('group', 'taskGroup'), ...workers, node('join', 'join')],
        edges: workers.flatMap(worker => [edge('group', worker.id), edge(worker.id, 'join')])};
    const result = compileControlGraph(graph);
    expect(result.nodes[0].config).toEqual({members: workers.map(worker => worker.id), joinId: 'join'});
    expect(result.edges.at(-1)?.onFailure).toBe('continue');
    expect(graph.edges.at(-1)?.onFailure).toBeUndefined();
}, 15000);

it('validates a deep variable dependency and rejects unordered readers without requiring read-read order', () => {
    const spec = chain(12_000);
    spec.variables = {x: {type: 'number', initial: 0}};
    spec.nodes[0].assign = {x: 1};
    spec.nodes.at(-1)!.config = {value: '${vars.x}'};
    const flow = {...spec, id: 'scale', name: 'scale', revision: 1, createdAt: 0, digest: ''} as FlowRevision;
    expect(validateFlowRevision(flow)).toEqual([]);
    spec.nodes.push({...node('reader'), config: {value: '${vars.x}'}});
    expect(() => validateVariableGraph(spec)).toThrow('Unordered Flow variable access');
    spec.edges.push(edge('0', 'reader'));
    expect(() => validateVariableGraph(spec)).not.toThrow();
}, 15000);

it('checks shared writes in a single large loop and keeps the declaration order of loop members', () => {
    const spec = chain(12_000);
    spec.nodes[0] = {...node('0', 'loop'), config: {maxRounds: 4}};
    spec.variables = {x: {type: 'number', initial: 0}};
    for (const worker of spec.nodes.slice(1)) worker.assign = {x: 1};
    spec.edges.push(edge('11999', '0'));
    expect(() => validateVariableGraph(spec)).not.toThrow();
    const compiled = compileControlGraph(spec);
    expect(compiled.nodes[0].config).toEqual({members: spec.nodes.map(worker => worker.id), maxRounds: 4, maxIterations: 4});
}, 15000);

it('agrees with exhaustive reachability for readers, writers and feedback edges', () => {
    let seed = 42;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let sample = 0; sample < 250; sample++) {
        const spec = chain(8), size = spec.nodes.length;
        spec.variables = {x: {type: 'number', initial: 0}};
        const links = spec.nodes.map(() => spec.nodes.map(() => random() < 0.19));
        spec.edges = links.flatMap((row, i) => row.flatMap((linked, j) => linked ? [edge(String(i), String(j))] : []));
        const writes = spec.nodes.map(() => random() < 0.3);
        spec.nodes.forEach((node, i) => {
            if (writes[i]) node.assign = {x: 1};
            else node.config = {value: '${vars.x}'};
        });
        for (let k = 0; k < size; ++k) for (let i = 0; i < size; ++i) for (let j = 0; j < size; ++j)
            links[i][j] ||= links[i][k] && links[k][j];
        const conflict = writes.some((writer, i) => writer && links[i].some((reachable, j) => i !== j && !reachable && !links[j][i]));
        const validate = () => validateVariableGraph(spec);
        if (conflict) expect(validate).toThrow('Unordered Flow variable access');
        else expect(validate).not.toThrow();
        const cyclic = spec.nodes.filter((_, i) => links[i][i]).map(node => node.id);
        expect(findCycles(spec.nodes, spec.edges).loopNodes).toEqual(new Set(cyclic));
    }
});

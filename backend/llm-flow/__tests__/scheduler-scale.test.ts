import {expect, it} from 'vitest';
import type {TaskInputEvent} from '@nestos/durable-kernel';
import type {DagNodeDefinition} from '../src/contracts';
import {readyFlowNodes, type SchedulerReadiness} from '../src/flow/scheduler-readiness';
import {downstreamNodes} from '../src/flow/graph-retry';
import {FlowJoinProgram} from '../src/flow/control/join-program';

const node = (id: string, plugin = 'builtin.transform'): DagNodeDefinition =>
    ({id, name: id, plugin, pluginVersion: '1.0.0', config: {}, inputs: {}});
function fixture(nodes: DagNodeDefinition[]): SchedulerReadiness {
    return {spec: {}, nodes, edges: [], instances: new Map(), skipped: new Set(), callInputs: {},
        detachedNodes: new Set(), loopNodes: new Set(), routeEdgeIds: new Set(), backEdges: new Set(), edgeState: new Map(),
        dispatchOrder: [], maxIterations: () => 1, doneAt: () => false, latestDone: () => false};
}

it('propagates a disabled branch through a reverse chain and computes graph retries without rescanning all edges', () => {
    const nodes = Array.from({length: 20000}, (_, i) => node(String(i)));
    const state = fixture([...nodes].reverse());
    state.edges = nodes.slice(1).map(({id}, index) => ({id, from: String(index), to: id, input: 'in', output: 'result'}));
    let checks = 0;
    state.maxIterations = () => {checks++; return 1;};
    state.skipped.add('0');
    expect(readyFlowNodes(state)).toEqual([]);
    expect(state.skipped.size).toBe(nodes.length);
    expect(checks).toBeLessThanOrEqual(nodes.length * 2);
    expect(downstreamNodes('0', nodes, state.edges)).toHaveLength(nodes.length - 1);
});

it('keeps declared order and gates nested returns only on active members of their own scope', () => {
    const state = fixture([node('a/out', 'builtin.return'), node('b/out', 'builtin.return'),
        node('a/nested/worker'), node('b/detached'), node('other')]);
    state.detachedNodes.add('b/detached');
    expect(readyFlowNodes(state).map(item => item.id)).toEqual(['b/out', 'a/nested/worker', 'b/detached', 'other']);
});

it('consumes all-join receipts across serialized batches without retaining discarded output', () => {
    const join = new FlowJoinProgram();
    const dependencies = Array.from({length: 129}, (_, index) => ({taskId: 't' + index, input: 'k' + index, nodeId: String(index)}));
    let step = join.init({policy: {mode: 'all', result: 'discard'}, dependencies});
    expect(step.next).toMatchObject({type: 'wait', on: {type: 'all'}});
    const exits: Extract<TaskInputEvent, {type: 'task-exited'}>[] = dependencies.map(({taskId}) => ({
        type: 'task-exited', taskId, exit: {taskId, completedAt: 1, status: 'succeeded', output: 'unused payload'},
    }));
    for (let index = 0; index < 128; index += 64) {
        step = join.reduceExits(JSON.parse(JSON.stringify(step.state)), exits.slice(index, index + 64))!;
        expect(step.next.type).toBe('continue');
    }
    step = join.reduce(step.state, exits.at(-1)!);
    expect(step.next).toMatchObject({type: 'complete', output: {outputs: {result: {content: {results: {}, failures: {}}}}}});
    expect(JSON.stringify(step.state)).not.toContain('unused payload');
    const early = join.init({policy: {mode: 'any'}, dependencies});
    expect(join.reduceExits(early.state, exits)).toBeUndefined();
    expect(join.reduce(early.state, exits[0]).next.type).toEqual('complete');
});

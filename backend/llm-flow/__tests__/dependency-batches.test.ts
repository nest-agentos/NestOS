import { expect, it } from 'vitest';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { Kernel, type TaskInputEvent } from '@nestos/durable-kernel';
import type { DagTaskDependencyBinding } from '../src/contracts';
import { FlowTaskFactory } from '../src/flow/task-factory';
import { createBuiltinDagPluginRegistry } from '../src/flow/builtin-plugins';
import { FlowAggregateProgram, FlowHumanProgram, FlowValueProgram } from '../src/flow/programs';
import { FlowInputProgram } from '../src/flow/structured/input';

const factory = new FlowTaskFactory({sessionId: 's', plugins: createBuiltinDagPluginRegistry(), contextProgramVersion: '1'});
const node = {id: 'v', name: 'v', plugin: 'builtin.transform', pluginVersion: '1.0.0', inputs: {}, config: {}};
const spec = (dependencies: DagTaskDependencyBinding[], kind = 'flow.value') => factory.create(node, {
    programKind: kind, programVersion: '1', input: {operation: 'transform', config: {}, inputs: {}, dependencies},
}, dependencies);

type Exit = Extract<TaskInputEvent, { type: 'task-exited' }>;
const success = (taskId: string, output: unknown): Exit => ({
    type: 'task-exited', taskId, exit: {taskId, status: 'succeeded', completedAt: 1, output},
});

it('admits one scheduling dependency for multiple control and data edges and preserves both outputs', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const kernel = new Kernel({catalog: {fs}, pollMs: 0});
    try {
        kernel.registerStorageResolver({kind: 'test', resolve: async () => ({fs, rootPath: '/s'})});
        kernel.registerProgram(new FlowValueProgram());
        const echo = {kind: 'test.echo', version: '1'};
        kernel.registerProgram({manifest: echo, init: input => ({state: null, next: {type: 'complete', output: input}}),
            reduce() {throw new Error('Unexpected input');}});
        await kernel.initialize();
        const session = await kernel.createSession({id: 's', storage: {kind: 'test', locator: null}});
        const source = await session.submit({program: echo, input: {outputs: {x: {content: [1]}, y: {content: 2}}}});
        await source.wait({timeoutMs: 2000});
        const taskId = source.id;
        const task = await session.submit(await spec([
            {taskId, edgeId: 'order', input: 'control', injectOutput: false},
            {taskId, edgeId: 'left', input: 'items', output: 'x'},
            {taskId, edgeId: 'right', input: 'items', output: 'y'},
        ]));
        expect((await task.wait({timeoutMs: 2000})).output).toMatchObject({outputs: {result: {content: [[1], 2]}}});
        expect((await task.status()).task.dependencies).toEqual([{task: taskId}]);
    } finally {
        kernel.dispose(); await kernel.waitIdle(); await manager.dispose();
    }
});

it('merges failure policies in strictest order, with join data waits left to the program', async () => {
    const bindings: DagTaskDependencyBinding[] = [
        {taskId: 't', input: 'data', onFailure: 'continue'},
        {taskId: 't', input: 'gate', injectOutput: false, onFailure: 'skip'},
        {taskId: 'next', input: 'data', onFailure: 'continue'},
    ];
    expect((await spec(bindings)).dependsOn).toEqual([{task: 't', onFailure: 'skip'}, {task: 'next', onFailure: 'continue'}]);
    bindings.push({taskId: 't', input: 'other'});
    expect((await spec(bindings)).dependsOn).toEqual([{task: 't'}, {task: 'next', onFailure: 'continue'}]);
    expect((await spec(bindings, 'flow.join')).dependsOn).toEqual([{task: 't', onFailure: 'skip'}]);
});

it('stages a single interaction after a complete batch and declines batching during approval', () => {
    const dependencies = ['a', 'b'].map(taskId => ({taskId, input: taskId}));
    const program = new FlowHumanProgram();
    const initial = program.init({requestId: 'ask', prompt: 'Review', dependencies});
    const page = [success('a', 1), success('b', 2)];
    const step = program.reduceExits(initial.state, page)!;
    expect(step.actions).toHaveLength(1);
    expect(step.next).toEqual({type: 'wait', on: {type: 'interaction', id: 'ask'}});
    expect(program.reduceExits(step.state, page)).toBeUndefined();
    expect(initial.state.resolvedDependencyIds).toEqual([]);
});

it('re-registers only missing form inputs and rejects untolerated aggregate failures in a batch', () => {
    const dependencies = ['a', 'b', 'c'].map(taskId => ({taskId, input: taskId, nodeId: taskId}));
    const form = new FlowInputProgram();
    const initial = form.init({fields: {a: {type: 'number'}}, values: {}, dependencies});
    const page = [success('a', 1), success('b', 2)];
    const step = form.reduceExits(initial.state, page)!;
    expect(step.next).toEqual({type: 'wait', on: {type: 'all', waits: [{type: 'task', id: 'c'}]}});
    expect(form.reduce(step.state, success('c', 3)).next.type).toBe('complete');
    const aggregate = new FlowAggregateProgram();
    const failure: Exit = {type: 'task-exited', taskId: 'c', exit: {taskId: 'c', status: 'failed', completedAt: 2, error: {message: 'failed c'}}};
    const result = aggregate.reduceExits(aggregate.init({dependencies}).state, [...page, failure]);
    expect(result?.next).toMatchObject({type: 'fail', error: {message: 'Flow node c failed: failed c'}});
});

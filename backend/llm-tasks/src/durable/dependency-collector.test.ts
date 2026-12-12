import { expect, it } from 'vitest';
import type { JsonValue, TaskInputEvent } from '@nestos/durable-kernel';
import { collectDependency, compileDependencies, dependenciesReady, dependencyWait } from './dependency-collector';

const exited = (taskId: string, output: unknown): TaskInputEvent => ({
    type: 'task-exited', taskId, exit: { taskId, status: 'succeeded', completedAt: 1, output },
});

it('preserves every port of an upstream task and never waits on an already consumed exit', () => {
    const bindings = [
        { taskId: 'a', input: 'control', injectOutput: false },
        { taskId: 'a', input: 'summary', output: 'x' },
        { taskId: 'a', input: 'details', output: 'y' },
        { taskId: 'b', input: 'last' },
    ];
    const ids: string[] = [], outputs = {};
    const first = exited('a', { outputs: { x: { content: 1 }, y: { content: 2 } } });
    expect(dependencyWait(bindings).on.waits.map(wait => wait.id)).toEqual(['a', 'b']);
    expect(collectDependency(bindings, outputs, ids, [first, exited('irrelevant', 10), first])).toBe(false);
    expect(ids).toEqual(['a']);
    expect(outputs).toEqual({ summary: 1, details: 2 });
    expect(dependencyWait(bindings, ids).on.waits).toEqual([{ type: 'task', id: 'b' }]);
    expect(collectDependency(bindings, outputs, ids, [first, exited('b', 'ok')])).toBe(true);
    expect(dependenciesReady(bindings, ids)).toBe(true);
    expect(outputs).toEqual({ summary: 1, details: 2, last: 'ok' });
});

it.each([1, 2, 3, 4])('preserves array-valued inputs across replay and batches of %i', size => {
    const bindings = ['a', 'b', 'c', 'd'].map(taskId => ({ taskId, input: 'payload' }));
    const events = [exited('a', [1, 2]), exited('b', []), exited('a', [3]), exited('c', 'data'), exited('d', null)];
    let outputs: Record<string, JsonValue> = {}, ids: string[] = [];
    for (let i = 0; i < events.length; i += size) {
        const page = events.slice(i, i + size);
        collectDependency(bindings, outputs, ids, size === 1 ? page[0] : page);
        [outputs, ids] = JSON.parse(JSON.stringify([outputs, ids]));
    }
    expect(ids).toEqual(['a', 'b', 'c', 'd']);
    expect(outputs).toEqual({ payload: [[1, 2], [], 'data', null] });
});

it('keeps arbitrary input keys as data properties', () => {
    const outputs = {};
    collectDependency([{taskId: 't', input: '__proto__'}], outputs, [], exited('t', {ok: true}));
    expect(Object.getPrototypeOf(outputs)).toBe(Object.prototype);
    expect(Object.hasOwn(outputs, '__proto__')).toBe(true);
    expect(JSON.stringify(outputs)).toBe('{"__proto__":{"ok":true}}');
});

it('retains multi-port positions and distinct task count after restoring the compiled index', () => {
    const bindings = [
        { taskId: '__proto__', input: 'control', injectOutput: false },
        { taskId: 'constructor', input: 'v' },
        { taskId: '__proto__', input: 'x', output: 'a' },
        { taskId: '__proto__', input: 'y', output: 'b' },
    ];
    const index = JSON.parse(JSON.stringify(compileDependencies(bindings)));
    const ids: string[] = [], outputs = {};
    const data = { outputs: { a: { content: 1 }, b: { content: 2 } } };
    expect(index.count).toBe(2);
    expect(collectDependency(bindings, outputs, ids, exited('__proto__', data), undefined, index)).toBe(false);
    expect(collectDependency(bindings, outputs, ids, exited('constructor', 'value'), undefined, index)).toBe(true);
    expect(outputs).toEqual({ x: 1, y: 2, v: 'value' });
});

it('processes 10,000 upstream tasks in bounded exit batches, including duplicate deliveries', () => {
    const bindings = Array.from({length: 10_000}, (_, index) => ({taskId: String(index), input: 'items'}));
    const index = compileDependencies(bindings);
    const outputs: Record<string, JsonValue> = {}, ids: string[] = [];
    for (let i = 0; i < bindings.length; i += 64) {
        const page = bindings.slice(i, i + 64).map(({taskId}) => exited(taskId, taskId));
        const done = collectDependency(bindings, outputs, ids, page, undefined, index);
        expect(done).toBe(i + 64 >= bindings.length);
        expect(collectDependency(bindings, outputs, ids, page, undefined, index)).toBe(done);
    }
    expect(ids).toEqual(bindings.map(({taskId}) => taskId));
    expect(outputs.items).toEqual(ids);
});

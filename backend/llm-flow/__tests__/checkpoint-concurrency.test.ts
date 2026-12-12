import {expect, it} from 'vitest';
import type {JsonValue, SessionHandle, TaskHandle} from '@nestos/durable-kernel';
import {decodeSchedulerCheckpoint} from '../src/flow/checkpoint-decoder';
import {readFlowSchedulerCheckpoint, SchedulerCheckpointWriter} from '../src/flow/checkpoint-store';
import {attachSchedulerInstances, createSchedulerCollections, snapshotSchedulerCollections} from '../src/flow/scheduler-state';

function snapshot() {
    const spec = {nodes: [], edges: []};
    return snapshotSchedulerCollections(createSchedulerCollections(spec, undefined, new Set()), new Map(), new Set(),
        {spec, nodeDefaults: [], nodeConnections: [], consumedTokens: 0, startedAt: 1});
}

function memoryStore() {
    const pointers: JsonValue[] = [], data = new Map<string, JsonValue>();
    const session = {
        async setShared(key: string, value: JsonValue) {
            await Promise.resolve();
            if (key.endsWith('.scheduler')) pointers.push(value);
            data.set(key, value);
        },
        async getShared(key: string) {
            return data.has(key) ? {key, version: 1, value: data.get(key), updatedAt: 1} : undefined;
        },
    } as unknown as Pick<SessionHandle, 'setShared' | 'getShared'>;
    return {session, pointers, data};
}

it('pairs each frozen graph with its original retry receipts across 128 overlapping saves', async () => {
    const writer = new SchedulerCheckpointWriter(), {session, pointers, data} = memoryStore();
    const saved = snapshot(), pending: Promise<void>[] = [];
    for (let index = 0; index < 128; index++) {
        if (index % 32 === 0) saved.appliedPatches.push(['patch' + index, 'digest']);
        saved.appliedGraphRetries!.push('request' + index);
        saved.dispatchOrder.push('node' + index);
        pending.push(writer.save(session, 'root', 1, saved));
    }
    await Promise.all(pending);
    expect(data.size).toBe(5);
    expect(pointers).toHaveLength(128);
    for (const [index, value] of pointers.entries()) {
        const pointer = value as {state: {appliedGraphRetries: string[]; dispatchOrder: string[]}; frozenKey: string};
        expect(pointer.frozenKey).toBe('flow.run.root.scheduler.frozen.1.' + (Math.floor(index / 32) + 1));
        expect(pointer.state.appliedGraphRetries).toHaveLength(index + 1);
        expect(pointer.state.dispatchOrder.at(-1)).toBe('node' + index);
    }
    expect(await readFlowSchedulerCheckpoint(session, 'root')).toEqual(saved);
});

it('isolates graph references across roots, lease epochs and Sessions', async () => {
    const writer = new SchedulerCheckpointWriter(), a = memoryStore(), b = memoryStore();
    const saved = snapshot();
    await writer.save(a.session, 'first', 1, saved);
    await writer.save(a.session, 'second', 1, saved);
    await writer.save(a.session, 'second', 2, saved);
    await writer.save(b.session, 'second', 2, saved);
    expect(a.pointers[2]).toMatchObject({frozenKey: 'flow.run.second.scheduler.frozen.2.3'});
    expect(await readFlowSchedulerCheckpoint(a.session, 'first')).toEqual(saved);
    expect(await readFlowSchedulerCheckpoint(a.session, 'second')).toEqual(saved);
    expect(await readFlowSchedulerCheckpoint(b.session, 'second')).toEqual(saved);
});

it('restores 10000 task handles in order with bounded I/O across wide and deep histories', async () => {
    const saved = snapshot(), restored = new Map<string, TaskHandle[]>();
    for (let i = 0; i < 5000; i++) saved.instances.push(['n' + i, ['t' + i]]);
    saved.instances.push(['loop', Array.from({length: 5000}, (_, i) => 'l' + i)]);
    let live = 0, peak = 0;
    const session = {attachTask: async (id: string) => {
        peak = Math.max(peak, ++live);
        if (id.endsWith('0')) await Promise.resolve();
        await Promise.resolve();
        live--;
        return {id};
    }} as Pick<SessionHandle, 'attachTask'>;
    await attachSchedulerInstances(session, decodeSchedulerCheckpoint(saved), restored);
    expect(peak).toBe(32);
    expect(restored.size).toBe(5001);
    expect(restored.get('loop')!.map(handle => handle.id)).toEqual(saved.instances.at(-1)![1]);
    expect(restored.get('n4999')![0].id).toBe('t4999');
});

it('drains an incomplete attachment batch without publishing a partial scheduler', async () => {
    const saved = snapshot(), restored = new Map<string, TaskHandle[]>();
    for (let i = 0; i < 100; i++) saved.instances.push(['n' + i, ['t' + i]]);
    let completed = 0;
    const session = {attachTask: async (id: string) => {
        if (id === 't37') throw new Error('missing');
        await Promise.resolve();
        completed++;
        return {id};
    }} as Pick<SessionHandle, 'attachTask'>;
    await expect(attachSchedulerInstances(session, saved, restored)).rejects.toThrow('missing');
    expect(completed).toBe(63);
    expect(restored.size).toBe(0);
});

it.each([
    {instances: [['a', ['task']], ['b', ['task']]]},
    {instances: [['a', ['task']], ['a', ['different']]]},
    {appliedPatches: [['key', 'a'], ['key', 'b']]},
    {nodeGenerations: [['node', 1.5]]},
    {nodeGenerations: [['node', Number.MAX_SAFE_INTEGER + 1]]},
    {delegationDepth: [['node', 0.1]]},
])('rejects ambiguous or invalid recovery fields before attachment', invalid => {
    expect(() => decodeSchedulerCheckpoint({...snapshot(), ...invalid})).toThrow(
        'Invalid Flow scheduler checkpoint: ' + Object.keys(invalid)[0]);
});

it('rejects duplicate graph identities and delegated success outside the completed members', () => {
    const node = {id: 'a', name: 'A', plugin: 'example', pluginVersion: '1', inputs: {}, config: {}};
    const edge = {id: 'e', from: 'a', to: 'b'};
    const group = {children: ['a'], completed: [], succeeded: ['a'], detached: false, policy: 'continue',
        resultOrder: 'declared', waitMode: 'all', quorum: 1};
    expect(() => decodeSchedulerCheckpoint({...snapshot(), nodes: [node, node]})).toThrow('checkpoint: nodes');
    expect(() => decodeSchedulerCheckpoint({...snapshot(), edges: [edge, edge]})).toThrow('checkpoint: edges');
    expect(() => decodeSchedulerCheckpoint({...snapshot(), delegationGroups: [['a#1', group]]})).toThrow('checkpoint: delegationGroups');
});

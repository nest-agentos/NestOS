import {expect, it, vi} from 'vitest';
import type {SessionHandle, TaskHandle, TaskRecord} from '@nestos/durable-kernel';
import type {DagNodeDefinition} from '../src/contracts';
import {memberGroups, startReservedWorkers} from '../src/flow/control/scheduling';
import {reconcileDispatchChildren} from '../src/flow/structured/reconcile';

function task(id: string, status = 'created', kind = 'flow.value', extra: object = {}) {
    return {id, status, program: {kind}, ...extra} as TaskRecord;
}
function handle(id: string, started: string[] = []) {
    return {id, start: async () => { started.push(id); }} as TaskHandle;
}
function node(id: string, plugin = 'builtin.transform', config = {}): DagNodeDefinition {
    return {id, name: id, plugin, pluginVersion: '1', inputs: {}, config};
}

it('indexes 10000 group workers once and applies the persisted group limit and holds in node order', async () => {
    const members = Array.from({length: 10000}, (_, i) => 'n' + i);
    let membershipReads = 0;
    const group = node('group', 'builtin.taskGroup', {maxConcurrency: 1, get members() {membershipReads++; return members;}});
    const nodes = [group, ...members.map(id => node(id))], started: string[] = [];
    const records = members.map((id, i) => task(id, i < 5000 ? 'running' : 'created'));
    records[5000].sessionPaused = true;
    records.push(task('group', 'succeeded', 'flow.value', {input: {config: {maxConcurrency: 5002}}}));
    const listTasks = vi.fn(async () => records);
    const instances = new Map(nodes.map(item => [item.id, [handle(item.id, started)]]));
    expect(memberGroups(nodes).size).toBe(10000);
    const session = {listTasks} as unknown as SessionHandle;
    expect(await startReservedWorkers(session, nodes, instances, 10000)).toBe(5002);
    expect(started).toEqual(['n5001', 'n5002']);
    expect(membershipReads).toBe(2);
    expect(listTasks).toHaveBeenCalledTimes(1);
});

it('counts active nested workers across groups but excludes detached nodes and waiting joins', async () => {
    const nodes = [node('g1', 'builtin.taskGroup', {maxConcurrency: 1, members: ['a', 'b']}),
        node('g2', 'builtin.taskGroup', {maxConcurrency: 2, members: ['c', 'd']}),
        ...['a', 'b', 'c', 'd', 'dispatch', 'join', 'detached'].map(id => node(id))];
    const started: string[] = [], records = [task('a', 'running'), task('b'), task('c'), task('d'),
        task('dispatch', 'waiting', 'flow.dispatch'), task('child', 'running', 'flow.value', {parentTaskId: 'dispatch'}),
        task('detached', 'running'), task('join', 'waiting', 'flow.join')];
    const instances = new Map(nodes.map(item => [item.id, [handle(item.id, started)]]));
    const session = {listTasks: async () => records} as SessionHandle;
    expect(await startReservedWorkers(session, nodes, instances, 3, new Set(['detached']))).toBe(3);
    expect(started).toEqual(['c']);
});

it('uses one snapshot for 5000 owners, bounded cold attachment and no repeated warm attachment', async () => {
    const owners = Array.from({length: 5000}, (_, i) => handle('o' + i));
    const records = owners.flatMap(owner => [task(owner.id, 'waiting', 'flow.dispatch'),
        task('c' + owner.id, 'succeeded', 'flow.value', {parentTaskId: owner.id})]);
    const attached = new Map<string, TaskHandle>();
    let reads = 0, active = 0, peak = 0, visits = 0;
    const session = {attachTask: async (id: string) => {
        reads++;
        peak = Math.max(++active, peak);
        await Promise.resolve();
        active--;
        return handle(id);
    }} as SessionHandle;
    for (let i = 0; i < 2; i++) {
        expect(await reconcileDispatchChildren(session, owners, () => visits++, 1, records, attached)).toBe(0);
    }
    expect({reads, visits, peak}).toEqual({reads: 5000, visits: 10000, peak: 32});
    expect(attached.size).toBe(5000);
});

it('starts selected branches and revisions once in owner order, respecting holds and existing activity', async () => {
    const input = {branches: [{key: 'regular', target: {}}], revision: {invocation: {key: 'revision', target: {}}}};
    const child = (id: string, parentTaskId: string, key: string, paused = false) => task(id, 'created', 'flow.value',
        {parentTaskId, labels: {dispatchKey: key}, sessionPaused: paused});
    const records = [task('a', 'waiting', 'flow.dispatch', {input}), task('b', 'waiting', 'flow.dispatch', {input}),
        task('c', 'cancelled', 'flow.dispatch'), child('a1', 'a', 'regular'), child('b1', 'b', 'regular', true),
        child('b2', 'b', 'revision'), child('a2', 'a', 'regular'), child('c1', 'c', 'unknown'),
        task('running', 'running'), child('outside', 'other', 'unknown')];
    const started: string[] = [], visited: string[] = [];
    const session = {attachTask: async (id: string) => handle(id, started)} as SessionHandle;
    const owners = ['b', 'b', 'a', 'c', 'running'].map(id => handle(id));
    expect(await reconcileDispatchChildren(session, owners, child => visited.push(child.id), 3, records)).toBe(3);
    expect(started).toEqual(['b2', 'a1']);
    expect(visited).toEqual(['b1', 'b2', 'a1', 'a2', 'c1']);
});

it('does not let a waiting join consume the only slot needed by its dispatched dependency', async () => {
    const input = {branches: [{key: 'branch', target: {}}]};
    const records = [task('join', 'waiting', 'flow.join'), task('owner', 'waiting', 'flow.dispatch', {input}),
        task('child', 'created', 'flow.value', {parentTaskId: 'owner', labels: {dispatchKey: 'branch'}})];
    const started: string[] = [];
    const session = {attachTask: async (id: string) => handle(id, started)} as SessionHandle;
    expect(await reconcileDispatchChildren(session, [handle('join'), handle('owner')], () => {}, 1, records)).toBe(1);
    expect(started).toEqual(['child']);
});

import {expect, it, vi} from 'vitest';
import type {SessionHandle, TaskHandle, TaskRecord} from '@nestos/durable-kernel';
import {FlowRunAggregation, runMembers} from '../src/flow/run-aggregation';
import {prepareFlowTaskRetry, readFlowRunMembers, waitForFlowRunTasks} from '../src/flow/run-members';
import {resolveFlowRunForTask} from '../src/flow/task-run';

const task = (id: string, kind = 'flow.value') => ({
    id, sessionId: 's', program: {kind}, status: 'succeeded', effects: {},
} as TaskRecord);

const root = (id: string, member: string) => ({...task(id, 'flow.aggregate'), labels: {kind: 'flow-root'},
    input: {runTasks: [{nodeId: 'dispatch', taskId: member, iteration: 1, detached: true}]}});

it('resolves 10,000 reverse-ordered descendants and drains from one shared and one task snapshot', async () => {
    const run = root('root', '0');
    const children = Array.from({length: 10_000}, (_, index) => ({...task(String(index + 1)), parentTaskId: String(index)}));
    const tasks = [...children.reverse(), run, task('0', 'flow.dispatch'), task('other')];
    const getSharedMany = vi.fn(async () => ({})), listTasks = vi.fn(async () => tasks);
    const session = {listTasks, getSharedMany, attachTask: async () => ({status: async () => ({task: run})})} as unknown as SessionHandle;
    const result = await readFlowRunMembers(session, run);
    expect(result).toHaveLength(10_001);
    expect(result.at(-1)).toMatchObject({taskId: '10000', detached: true});
    await waitForFlowRunTasks(session, run.id);
    expect(getSharedMany).toHaveBeenCalledTimes(2);
    expect(listTasks).toHaveBeenCalledTimes(2);
});

it('bounds wait fan-out and checks for new members after draining', async () => {
    const run = root('root', '0');
    const tasks = Array.from({length: 256}, (_, i) => ({...task(String(i)), parentTaskId: 'root', status: 'running'} as TaskRecord));
    let active = 0, peak = 0;
    const session = {listTasks: async () => [run, ...tasks], getSharedMany: async () => ({}),
        attachTask: async (id: string) => ({status: async () => ({task: run}), wait: async () => {
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            tasks[Number(id)].status = 'succeeded';
            active--;
        }})} as unknown as SessionHandle;
    await waitForFlowRunTasks(session, run.id);
    expect(peak).toBe(16);
});

it('selects the nearest owner even if two distant ancestors would tie', async () => {
    const tasks = [task('parent'), {...task('child'), parentTaskId: 'parent'}, root('a', 'parent'), root('b', 'parent'), root('c', 'child')];
    const getSharedMany = vi.fn(async () => ({}));
    const session = {id: 's', listTasks: async () => tasks, getSharedMany} as unknown as SessionHandle;
    expect((await resolveFlowRunForTask(session, 'child'))?.id).toBe('c');
    expect(getSharedMany).toHaveBeenCalledTimes(1);
});

it('indexes node budgets once for 50,000 distinct members', () => {
    const nodes = Array.from({length: 50_000}, (_, index) => ({id: String(index), budget: {tokens: index + 1}}));
    const instances = new Map(nodes.map(({id}) => [id, [{id} as TaskHandle]]));
    const result = runMembers(instances, nodes as never, new Set());
    expect(result).toHaveLength(nodes.length);
    expect(result.at(-1)).toMatchObject({nodeId: '49999', iteration: 1, budget: {tokens: 50000}});
});

function retrySession() {
    const run = {...root('root', 'src'), status: 'running'};
    run.input.runTasks.push({...run.input.runTasks[0], taskId: 'second'});
    const cancelled: string[] = [];
    let shared: {value: unknown[]; version: number} | undefined;
    const session = {
        getShared: async (key: string) => key.endsWith('.retries') ? shared : undefined,
        setShared: async (_key: string, value: unknown[], options: {expectedVersion: number | null}) => {
            if ((shared?.version ?? null) !== options.expectedVersion) throw Object.assign(new Error('CAS'), {code: 'CONFLICT'});
            shared = {value, version: (shared?.version ?? 0) + 1};
        },
        attachTask: async (id: string) => ({status: async () => ({task: run}), retry: async ({requestId}: {requestId: string}) => ({
            id: id + requestId, cancel: async () => {cancelled.push(id);},
        })}),
    } as unknown as SessionHandle;
    return {session, cancelled, retries: () => shared?.value};
}

it('publishes all 32 simultaneous retries as long as conflicting writes keep advancing the version', async () => {
    const {session, retries} = retrySession();
    await Promise.all(Array.from({length: 32}, (_, i) => prepareFlowTaskRetry(session, 'root', 'src', String(i))));
    expect(retries()).toHaveLength(32);
    expect(retries()?.at(-1)).toMatchObject({iteration: 33});
});

it('refuses concurrent reuse of an identity for a different source and cancels only the losing deferred task', async () => {
    const {session, retries, cancelled} = retrySession();
    const outcomes = await Promise.allSettled(['src', 'second'].map(id => prepareFlowTaskRetry(session, 'root', id, 'same')));
    expect(outcomes.find(result => result.status === 'rejected')).toMatchObject({reason: {code: 'FLOW_RETRY_IDENTITY_CONFLICT'}});
    expect(retries()).toHaveLength(1);
    expect(cancelled).toHaveLength(1);
    expect(retries()?.[0]).not.toMatchObject({retryOfTaskId: cancelled[0]});
});

it('writes only the latest final membership while keeping completion-order slots and unrelated nodes', async () => {
    const setShared = vi.fn(), signal = vi.fn();
    const session = {setShared, signal, getShared: async () => undefined} as unknown as SessionHandle;
    const nodes = ['a', 'unrelated', 'b'].map(id => ({id}));
    const groups = new Map([['g', {children: new Set(['a', 'b']), resultOrder: 'completion'}]]);
    const instances = new Map(nodes.map(({id}) => [id, [{id}]]));
    const aggregate = new FlowRunAggregation(session, {nodes, groups, instances, detachedNodes: new Set(),
        completionOrder: ['b', 'a']} as never);
    await aggregate.finish({existing: {root: {id: 'root'}}, toleratedFailures: new Set(), usage: {}} as never);
    expect(setShared).toHaveBeenCalledWith('flow.run.root.members', expect.any(Array), {history: 'latest'});
    expect(signal.mock.calls[0][1].payload.dependencies.map((item: {nodeId: string}) => item.nodeId)).toEqual(['b', 'unrelated', 'a']);
});

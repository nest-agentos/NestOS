import { afterEach, expect, it, vi } from 'vitest';
import type { Kernel } from '@nestos/durable-kernel';
import { restoreFlowHistory } from '../src/persistence/restore-flow-history';
import { SessionRegistry } from '../src/session/session-registry';
import { RoundLog } from '../src/persistence/round-log';
import type { PersistedRound } from '../src/persistence/round-types';

afterEach(() => vi.restoreAllMocks());

function fixture() {
    const round = { id: 'r', sessionId: 's', status: 'running', createdAt: 1, historyParentIds: [], origin: 'user',
        input: [{ role: 'user', content: 'Review' }], output: [], flow: { flowId: 'essay', revision: 1 },
        executions: [{ taskId: 'root', role: 'primary' }] } as PersistedRound;
    const root = { id: 'root', program: { kind: 'flow.aggregate' }, labels: { kind: 'flow-root' }, input: { runTasks: [{ nodeId: 'check', taskId: 'check', iteration: 1, detached: false }] } };
    const tasks = [root, { id: 'check', program: { kind: 'llm.agent' }, status: 'running', createdAt: 2, interactions: {} },
        { id: 'other-branch', program: { kind: 'llm.agent' }, status: 'succeeded', createdAt: 3, output: 'Other branch' }];
    const taskEventPage = vi.fn(async (_session: string, _task: string, query: { afterIndex: number }) => query.afterIndex === 0
        ? { items: [{ type: 'agent.event', payload: { type: 'stream:thinking', delta: 'Thinking so far' } }], nextAfterIndex: 1, throughIndex: 2 }
        : { items: [{ type: 'agent.event', payload: { type: 'stream:content', delta: 'Partial answer' } }], throughIndex: 2 });
    const kernel = { inspectSession: async () => ({ listTasks: async () => tasks, getShared: async () => undefined }), taskEventPage } as unknown as Kernel;
    return { round, kernel, taskEventPage };
}

it('rebuilds an unfinished Flow in a fresh registry from Task pages and isolates branches', async () => {
    const { round, kernel, taskEventPage } = fixture();
    const manifest = { currentHead: 'r', currentBranch: 'branch-8', branches: { main: null, 'branch-8': 'r' } };
    vi.spyOn(RoundLog.prototype, 'loadManifest').mockResolvedValue(manifest as never);
    vi.spyOn(RoundLog.prototype, 'readRound').mockResolvedValue(round);
    const write = vi.fn(() => { throw new Error('Recovery must be read-only'); });
    const registry = new SessionRegistry({ getManifest: async () => manifest, writeDocument: write, updateManifest: write } as never, value => restoreFlowHistory(kernel, value));
    const snapshot = await registry.bindSession('s');
    const assistant = snapshot.sessions.find(group => group.role === 'assistant');
    expect(assistant?.executionRoot?.children).toHaveLength(1);
    expect(assistant?.executionRoot?.children[0]).toMatchObject({ id: 'flow-check', data: { output: 'Partial answer', thought: 'Thinking so far' } });
    expect(taskEventPage.mock.calls.map(call => call[1])).toEqual(['check', 'check']);
    expect(round.result).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
});

it('preserves a completed persisted transcript without requiring Task journals', async () => {
    const { round } = fixture();
    round.status = 'completed';
    round.result = { assistantBlocks: [], toolResults: [], flowInteractions: [{ id: 'saved', taskId: 'check', role: 'assistant', name: 'Check', status: 'success', content: 'Saved', createdAt: 1 }] };
    expect(await restoreFlowHistory({} as Kernel, round)).toBe(round);
});

it('pins the run member journal, discards stale fragments on retention gaps and stops reading terminal tasks', async () => {
    const {FlowEventPages} = await import('../src/persistence/flow-events');
    const pages = new FlowEventPages();
    const delta = (value: string) => ({type: 'agent.event', payload: {type: 'stream:content', delta: value}});
    const taskEventPage = vi.fn().mockResolvedValueOnce({items: [delta('stale')], throughIndex: 2, nextAfterIndex: 1})
        .mockResolvedValueOnce({items: [{type: 'task.waiting'}], throughIndex: 2})
        .mockResolvedValueOnce({items: [delta('retained')], throughIndex: 7, firstAvailableIndex: 7});
    const kernel = {taskEventPage} as unknown as Kernel;
    await pages.sync(kernel, 's', [{id: 'a', status: 'waiting'} as never]);
    expect(taskEventPage.mock.calls[1][2]).toMatchObject({afterIndex: 1, throughIndex: 2});
    expect(pages.get('a')).toEqual([delta('stale')]);
    await pages.sync(kernel, 's', [{id: 'a', status: 'succeeded'} as never]);
    expect(taskEventPage.mock.calls[2][2]).toMatchObject({afterIndex: 2});
    expect(pages.get('a')).toEqual([delta('retained')]);
    await pages.sync(kernel, 's', [{id: 'a', status: 'succeeded'} as never]);
    expect(taskEventPage).toHaveBeenCalledTimes(3);
});

it('serializes a terminal projection with active writes and releases the finished reader', async () => {
    const {FlowRunProjection} = await import('../src/persistence/flow-run-projection');
    const {round, kernel, taskEventPage} = fixture();
    const [root, member] = await (await kernel.inspectSession('s')).listTasks();
    const projection = new FlowRunProjection({} as never, kernel);
    const options = {sessionId: 's', rootTaskId: root.id, input: 'input'};
    const writes: string[] = [];
    vi.spyOn(RoundLog.prototype, 'readRound').mockResolvedValue(round);
    vi.spyOn(RoundLog.prototype, 'setConversationStatus').mockImplementation(async () => {
        await Promise.resolve();
        writes.push('running');
    });
    vi.spyOn(RoundLog.prototype, 'setAssistantInRound').mockImplementation(async () => {writes.push('final');});
    const final = [{...root, status: 'succeeded' as const, output: 'ok', version: 2}, {...member, status: 'succeeded' as const, version: 2}];
    await Promise.all([projection.sync(options, [root, member]), projection.sync(options, final), projection.sync(options, final)]);
    expect(writes).toEqual(['running', 'final']);
    expect(taskEventPage).toHaveBeenCalledTimes(3);
});

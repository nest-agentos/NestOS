import {afterEach, expect, it, vi} from 'vitest';
import {harnessObservation, type HarnessEvents, type HarnessStatusRow} from '@nestos/cells-driver';
import type {DecisionConversationOptions} from '../src/kanban/decision-conversation-ports';
import {decisionConversationWatches} from '../src/kanban/decision-conversation-watches';
import {RemoteSessionStatus} from '../src/session/remote-session-status';

afterEach(() => {vi.useRealTimers(); vi.restoreAllMocks();});

function saved(index: number, retainedPlanning = true) {
    const id = 'decision-' + index;
    return {id, sessionId: 'session-' + index, boardId: 'board', createdAt: 0, phase: 'submitting' as const, state: 'confirmed' as const,
        binding: {id, boardId: 'board', channelId: 'channel-' + index, retainedPlanning, projectId: 'project', workspaceId: 'workspace', profileId: 'profile'}};
}

function row(index: number, state: Partial<HarnessStatusRow['observation']> = {}): HarnessStatusRow {
    return {profileId: 'profile', sessionId: 'session-' + index,
        observation: harnessObservation(undefined, [], {execution: 'idle', source: 'list', ...state})};
}

function turns(index: number, offset = 0) {
    return ['turn/started', 'turn/completed'].map((method, i) => ({seq: offset + i + 1,
        message: {method, params: {threadId: 'session-' + index, turn: {id: 'turn-' + offset}}}}));
}

function fixture(size = 2) {
    vi.useFakeTimers();
    const rows = Array.from({length: size}, (_, index) => row(index));
    const channels = new Map<string, () => void>(), feeds = new Set<() => void>();
    const port = {subscribe: vi.fn(() => () => {}), close: vi.fn(async () => {}), refresh: vi.fn(async () => [...rows])};
    const revision = {value: 1}, open = vi.fn(async () => port);
    const sessionStatus = new RemoteSessionStatus(() => String(revision.value), open);
    const page: HarnessEvents = {cursor: 0, epoch: 'epoch', gap: false, events: [], requests: []};
    const client = {
        profiles: vi.fn(async () => ({profiles: [{id: 'profile', aliases: ['alias'], projectRuntime: true, workspaces: [{id: 'workspace'}]}]})),
        inspect: vi.fn(async (_profile: string, id: string) => ({session: {id, status: 'idle'}})),
        subscribeChannel: vi.fn((id: string, wake: () => void) => {channels.set(id, wake); return () => channels.delete(id);}),
        subscribe: vi.fn((_id: string, callback: () => void) => {feeds.add(callback); return () => feeds.delete(callback);}),
        eventSnapshot: vi.fn(async () => page), close: vi.fn(async () => {}),
    };
    const emit = async (events: HarnessEvents['events'] = [], gap = false) => {
        Object.assign(page, {events, gap, cursor: events.at(-1)?.seq ?? page.cursor});
        for (const callback of feeds) callback();
        await vi.advanceTimersByTimeAsync(0);
    };
    const projectHarness = vi.fn(async () => client), projectConversation = vi.fn(), log = vi.fn();
    const remote = {projectHarness, projectConversation, sessionStatus, list: () => [{revision: revision.value}]};
    const watches = decisionConversationWatches({remote, log} as unknown as DecisionConversationOptions);
    return {...watches, rows, revision, open, sessionStatus, port, channels, feeds, emit, client, projectHarness, projectConversation, log};
}

it.each([24, 100])('shares the existing status observer for %i idle planning sessions across four intervals', async count => {
    const f = fixture(count), wakes = f.rows.map(() => vi.fn());
    const release = await Promise.all(wakes.map((wake, index) => f.watch(saved(index), wake)));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.port.refresh).toHaveBeenCalledTimes(5);
    expect(f.projectHarness).toHaveBeenCalledOnce();
    expect(f.client.profiles).toHaveBeenCalledOnce();
    expect(f.client.subscribe).toHaveBeenCalledOnce();
    expect(f.client.subscribeChannel).toHaveBeenCalledTimes(count);
    expect(f.client.eventSnapshot).not.toHaveBeenCalled();
    expect(f.client.inspect).not.toHaveBeenCalled();
    expect(f.projectConversation).not.toHaveBeenCalled();
    f.channels.get('channel-2')!();
    await f.emit(turns(1));
    expect(f.client.eventSnapshot).toHaveBeenCalledOnce();
    expect(wakes.map(wake => wake.mock.calls.length)).toEqual(wakes.map((_, i) => Number(i === 1 || i === 2)));
    await Promise.all(release.slice(1).map(stop => stop()));
    expect(f.channels.size).toBe(1);
    expect(f.client.close).not.toHaveBeenCalled();
    await release[0](); await release[0]();
    expect(f.feeds.size + f.channels.size).toBe(0);
    expect(f.client.close).toHaveBeenCalledOnce();
    expect(f.port.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.port.refresh).toHaveBeenCalledTimes(5);
});

it('coalesces a long initial replay and inspects only a missing active target on a cursor gap', async () => {
    const f = fixture(1), wake = vi.fn(), missing = vi.fn();
    const close = await f.watch(saved(0), wake), closeMissing = await f.watch(saved(1), missing);
    const closeIdle = await f.watch(saved(2), vi.fn());
    await f.emit(Array.from({length: 100}, (_, index) => turns(0, index * 2)).flat());
    expect(wake).toHaveBeenCalledOnce();
    await f.emit([turns(1, 200)[0]]);
    expect(f.client.inspect).not.toHaveBeenCalled();
    await f.emit([], true);
    expect(f.client.inspect).toHaveBeenCalledExactlyOnceWith('profile', 'session-1', expect.anything());
    expect(missing).toHaveBeenCalledOnce();
    expect(f.projectConversation).not.toHaveBeenCalled();
    await close(); await closeMissing(); await closeIdle();
});

it('reads a warm busy baseline and waits for fresh status, preserving pending and disconnected evidence', async () => {
    const f = fixture(), wake = vi.fn();
    f.rows[0] = row(0, {execution: 'running', activeTurnId: 'turn-0'});
    const off = f.sessionStatus.subscribe('project', () => {});
    await vi.advanceTimersByTimeAsync(0);
    const close = await f.watch(saved(0), wake);
    for (const observation of [{receiptUnknown: true}, {connection: 'offline' as const}, {stale: true}, {execution: 'unknown' as const}]) {
        f.rows[0] = row(0, observation);
        await f.sessionStatus.refresh('project');
        expect(wake).not.toHaveBeenCalled();
    }
    f.rows[0] = row(0);
    await f.sessionStatus.refresh('project');
    expect(wake).toHaveBeenCalledOnce();
    await close(); off();
});

it('keeps different turns distinct, ignores late completions and reconciles event gaps through the project', async () => {
    const f = fixture(), wake = vi.fn(), close = await f.watch(saved(0), wake);
    await f.emit(turns(0));
    await f.emit([turns(0, 2)[0], {...turns(0)[1], seq: 4}]);
    expect(wake).toHaveBeenCalledOnce();
    const reads = f.port.refresh.mock.calls.length;
    await f.emit([], true);
    expect(f.port.refresh).toHaveBeenCalledTimes(reads + 1);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({result: 'success', stage: 'coordination.watch.reconcile'}));
    expect(f.client.eventSnapshot).toHaveBeenLastCalledWith('profile', {after: 4, eventEpoch: 'epoch'}, expect.anything());
    await close();
});

it('separates project grants, replaces channel bindings and never adds native watches for ordinary decisions', async () => {
    const f = fixture(), initial = f.watchKey!(saved(0)), oldWake = vi.fn();
    const first = await f.watch(saved(0), oldWake);
    f.revision.value++;
    f.channels.get('channel-0')!();
    expect(oldWake).not.toHaveBeenCalled();
    expect(f.watchKey!(saved(0))).not.toBe(initial);
    const second = await f.watch(saved(1), vi.fn()), ordinary = await f.watch(saved(2, false), vi.fn());
    expect(f.projectHarness).toHaveBeenCalledTimes(3);
    expect(f.feeds.size).toBe(2);
    await first(); await second(); await ordinary();
    expect(f.client.close).toHaveBeenCalledTimes(3);
    expect(f.channels.size).toBe(0);
});

it('checks the authorized workspace once and subscribes with the canonical profile', async () => {
    const f = fixture(), value = saved(0);
    value.binding.workspaceId = 'other-workspace';
    await expect(f.watch(value, vi.fn())).rejects.toMatchObject({code: 'KANBAN_HARNESS_WORKSPACE_MISMATCH'});
    expect(f.client.subscribe).not.toHaveBeenCalled();
    expect(f.projectConversation).not.toHaveBeenCalled();
    expect(f.channels.size).toBe(0);
    value.binding.workspaceId = 'workspace';
    value.binding.profileId = 'alias';
    const close = await f.watch(value, vi.fn());
    expect(f.client.subscribe).toHaveBeenCalledWith('profile', expect.any(Function));
    await close();
});

it('coalesces notifications during a failed read and drains the next page after reconciliation', async () => {
    const f = fixture(), wake = vi.fn(), close = await f.watch(saved(0), wake);
    await vi.advanceTimersByTimeAsync(0);
    f.client.eventSnapshot.mockRejectedValueOnce(Object.assign(new Error(), {code: 'EIO'}));
    for (const notify of f.feeds) {notify(); notify(); notify();}
    await f.emit(turns(0));
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({stage: 'coordination.watch.reconcile', result: 'failure', code: 'EIO'}));
    expect(f.client.eventSnapshot).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledOnce();
    await close();
});

it('releases failed attachments and drops late events after closing', async () => {
    const f = fixture(), wake = vi.fn();
    f.client.subscribe.mockImplementationOnce(() => {throw Object.assign(new Error(), {code: 'EACCES'});});
    await expect(f.watch(saved(0), wake)).rejects.toMatchObject({code: 'EACCES'});
    expect(f.channels.size).toBe(0);
    expect(f.client.close).toHaveBeenCalledOnce();
    const close = await f.watch(saved(0), wake);
    const pending = f.emit(turns(0));
    await close(); await pending;
    expect(wake).not.toHaveBeenCalled();
    expect(f.projectHarness).toHaveBeenCalledTimes(2);
});

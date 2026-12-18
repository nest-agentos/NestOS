import { expect, it, vi } from 'vitest';
import { SessionRegistry } from '../src/session/session-registry';
import { BranchService } from '../src/session/branch-service';
import { SessionState } from '../src/session/session-state';
import { roundToProjection } from '../src/persistence/round-log';
import type { PersistedRound } from '../src/persistence/round-types';
import type { ISessionRepository } from '../src/persistence/types';

it.each([false, true])('isolates projected input and target without deep cloning plain text (rich=%s)', rich => {
    const target = {kind: 'agent' as const, id: 'agent', version: '1', digest: 'digest'};
    const record: PersistedRound = {id: 'round', sessionId: 'session', historyParentIds: [], executions: [], origin: 'user',
        target, status: 'completed', createdAt: 10, input: [{role: 'user', content: 'question', ...(rich ? {tags: ['tag']} : {})}],
        output: [{role: 'assistant', content: 'answer'}]};
    const state = new SessionState('session');
    const copy = vi.spyOn(globalThis, 'structuredClone');
    try {
        state.loadFromProjection(roundToProjection(record, record.id));
        const [user, assistant] = state.getSessions();
        user.target!.id = 'edited';
        user.inputMessages![0].content = 'changed';
        user.inputMessages![0].tags?.push('private');
        expect(assistant.target).toEqual(target);
        expect(record.input[0].content).toBe('question');
        expect(record.input[0].tags).toEqual(rich ? ['tag'] : undefined);
        expect(state.getSessions()[0]).toMatchObject({target, inputMessages: record.input});
        if (!rich) expect(copy).not.toHaveBeenCalled();
    } finally {copy.mockRestore();}
});

function fixture(count: number) {
    const records = new Map(Array.from({ length: count }, (_, index) => {
        const id = `r${index}`;
        return [`round-${id}.json`, { id, sessionId: 's', kind: 'chat', status: 'completed',
            historyParentIds: index ? [`r${index - 1}`] : [], createdAt: index,
            input: [{ role: 'user', content: `question ${index}` }], output: [{ role: 'assistant', content: `answer ${index}` }] }];
    }));
    const manifest = { children: {}, rootRoundId: count ? 'r0' : null, currentHead: count ? `r${count - 1}` : null,
        currentBranch: 'main', branches: { main: count ? `r${count - 1}` : null, empty: null }, branchMeta: {} };
    const engine = { getManifest: vi.fn(async () => structuredClone(manifest)),
        updateManifest: vi.fn(async (_id, updates) => Object.assign(manifest, updates)),
        readDocument: vi.fn(async (_id, name: string) => JSON.stringify(records.get(name))) };
    const restore = vi.fn(async round => round);
    const registry = new SessionRegistry(engine as unknown as ISessionRepository, restore);
    return { engine, registry, records, manifest, restore, branches: new BranchService(registry) };
}

it.each([0, 100])('loads %i rounds once each and preserves chronological messages', async count => {
    const f = fixture(count);
    const snapshot = await f.registry.bindSession('s');
    expect(f.engine.getManifest).toHaveBeenCalledTimes(1);
    expect(f.engine.readDocument).toHaveBeenCalledTimes(count);
    expect(f.restore).toHaveBeenCalledTimes(count);
    expect(snapshot.sessions.filter(item => item.role === 'user').map(item => item.content))
        .toEqual(Array.from({ length: count }, (_, index) => `question ${index}`));
});

it('projects only verified submission sources using the same atomic history read', async () => {
    const f = fixture(7), chain = [...f.records.values()].map(record => record.id);
    const rounds = [...f.records.values()].map(record => ({...record, executions: [{role: 'primary', taskId: 'task'}],
        submission: {id: record.id, source: {kind: 'conversation', ownerId: 's', id: record.id}}}));
    rounds[2].executions = [];
    rounds[3].submission.id = 'other';
    rounds[4].sessionId = 'other';
    const manifest = {...f.manifest, id: 's', branches: {main: null}, children: {r0: ['r1'], r1: ['r2'], r2: ['r3'], r3: ['r4'], r4: ['r5']},
        branchMeta: {main: {roundOverrides: {r5: 'local-copy'}}}};
    const loadView = vi.fn(async () => ({manifest, settings: {}, chain: {branch: 'main', rounds, chain}}));
    Object.assign(f.engine, {loadView});
    const snapshot = await f.registry.bindSession('s');
    expect(snapshot.sessions.filter(group => group.committedSource).map(group => group.committedSource))
        .toEqual([rounds[0].submission.source, rounds[1].submission.source]);
    expect(loadView).toHaveBeenCalledOnce();
    expect(f.engine.readDocument).not.toHaveBeenCalled();
    expect(f.engine.getManifest).not.toHaveBeenCalled();
});

it('reuses the traversed rounds on branch reload and removes the old projection on an empty branch', async () => {
    const f = fixture(50); await f.registry.bindSession('s');
    await f.branches.switchBranch('empty'); expect(f.registry.getSessions()).toEqual([]);
    f.engine.getManifest.mockClear(); f.engine.readDocument.mockClear();
    await f.branches.switchBranch('main');
    expect(f.engine.getManifest).toHaveBeenCalledTimes(2);
    expect(f.engine.readDocument).toHaveBeenCalledTimes(50);
    expect(f.registry.getSessions()).toHaveLength(100);
});

it('bounds cycles and tolerates a missing ancestor without duplicating messages', async () => {
    const f = fixture(3);
    f.records.get('round-r0.json')!.historyParentIds = ['r2'];
    expect((await f.registry.bindSession('s')).sessions).toHaveLength(6);
    expect(f.engine.readDocument).toHaveBeenCalledTimes(3);
    const missing = fixture(3); missing.records.delete('round-r1.json');
    expect((await missing.registry.bindSession('s')).sessions).toHaveLength(2);
    expect(missing.engine.readDocument).toHaveBeenCalledTimes(2);
});

it('coalesces a thousand overlapping registrations and commits only the most recent binding', async () => {
    const f = fixture(10);
    const bindings = await Promise.allSettled(Array.from({length: 1000}, () => f.registry.bindSession('same')));
    expect(bindings.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(bindings.at(-1)?.status).toBe('fulfilled');
    expect(f.engine.getManifest).toHaveBeenCalledOnce();
    expect(f.restore).toHaveBeenCalledTimes(10);
});

it('detaches a long branch in one notification without descending recursively', async () => {
    const f = fixture(10000);
    await f.registry.bindSession('s');
    const deleted: string[][] = [];
    f.registry.onEvent(event => { if (event.type === 'messages:deleted') deleted.push(event.payload.deletedIds); });
    await f.branches.switchBranch('empty');
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toHaveLength(10000);
    expect(f.registry.getSessions()).toEqual([]);
});

it('terminates cyclic cascades and drops every live index when its pending messages leave', async () => {
    const f = fixture(3);
    f.records.get('round-r0.json')!.historyParentIds = ['r2'];
    await f.registry.bindSession('s');
    const state = f.registry.ensureBound().state;
    const events = state.apply({type: 'round:deleted', roundId: 'r0'});
    expect(events).toEqual([{type: 'messages:deleted', payload: {deletedIds: ['r0', 'r1', 'r2']}}]);
    const group = {id: 'g', role: 'assistant', timestamp: 1, executionRoot: {id: 'n', data: {}, children: []}} as const;
    state.addPendingAssistantMessage(group as never);
    const history = vi.spyOn(state, 'getSessions');
    for (let i = 0; i < 10000; i++) state.appendToNode('n', 'x', 'output');
    expect(history).not.toHaveBeenCalled();
    expect(group.executionRoot.data).toEqual({output: 'x'.repeat(10000)});
    state.removeTransientMessages(['g']);
    expect(state.hasNode('n')).toBe(false);
});

it('retries a committed switch without losing history or issuing another mutation after a projection failure', async () => {
    const f = fixture(2);
    const branches: Record<string,string|null> = f.manifest.branches;
    branches.alternate = 'r0';
    await f.registry.bindSession('s');
    const before = f.registry.getSessions(), events: string[] = [];
    f.registry.onEvent(event => events.push(event.type));
    f.restore.mockRejectedValueOnce(Object.assign(new Error('temporary failure'), {code: 'EIO'}));
    await expect(f.branches.switchBranch('alternate')).rejects.toMatchObject({code: 'EIO'});
    expect(f.manifest.currentBranch).toBe('alternate');
    expect(f.registry.getSessions()).toEqual(before);
    expect(events).toEqual([]);
    f.records.get('round-r0.json')!.output[0]!.content = 'alternate answer';
    await f.branches.switchBranch('alternate');
    expect(f.engine.updateManifest).toHaveBeenCalledOnce();
    expect(f.registry.getSessions().map(group => group.content)).toEqual(['question 0', 'alternate answer']);
    expect(events).toEqual(['messages:deleted', 'history:refreshed', 'branch:switched']);
});

it('does not publish an older branch or its editor metadata after a newer restore', async () => {
    const f = fixture(1), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let branch = 'main';
    const engine = {...f.engine, loadView: async () => ({
        manifest: {title: branch}, settings: {},
        chain: {branch, chain: ['r0'], rounds: [{...f.records.get('round-r0.json'), output: [{role: 'assistant', content: branch}]}]},
    })};
    const registry = new SessionRegistry(engine as unknown as ISessionRepository, async round => {
        if (round.output[0]?.content === 'old') {entered.resolve(); await resume.promise;}
        return round;
    });
    await registry.bindSession('s');
    const state = registry.ensureBound().state;
    branch = 'old';
    const first = registry.reloadSessionData('s', state);
    await entered.promise;
    branch = 'new';
    await registry.reloadSessionData('s', state);
    resume.resolve();
    await first;
    expect(registry.getLoadedView('s')?.manifest.title).toBe('new');
    expect(registry.getSessions().at(-1)?.content).toBe('new');
});

it('publishes only the latest of two overlapping refreshes of the same branch', async () => {
    const f = fixture(1), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    await f.registry.bindSession('s');
    const events: string[] = [];
    f.registry.onEvent(event => events.push(event.type));
    f.restore.mockImplementationOnce(async round => {
        entered.resolve();
        await resume.promise;
        return round;
    });
    const first = f.registry.refreshHistory('s', 'main', () => true);
    await entered.promise;
    f.records.get('round-r0.json')!.output[0]!.content = 'changed';
    await f.registry.refreshHistory('s', 'main', () => true);
    resume.resolve();
    await first;
    expect(f.registry.getSessions().at(-1)?.content).toBe('changed');
    expect(events).toEqual(['history:refreshed']);
});

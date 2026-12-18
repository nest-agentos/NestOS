import { afterEach, describe, expect, it, vi } from 'vitest';
import { Kernel } from '@nestos/durable-kernel';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { SessionDirectoryStorageResolver } from '../src/persistence/session-directory-storage';
import { SessionRepository } from '../src/persistence/session-repository';
import {readBranchHistory} from '../src/persistence/branch-history-reader';
import { SessionManager } from '../src/session/session-manager';

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of cleanup.reverse()) await close();
    cleanup = [];
});

async function fixture(canWriteSession: (sessionId: string) => Promise<boolean>) {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    cleanup.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/module/test');
    const kernel = new Kernel({ catalog: { fs } });
    kernel.registerStorageResolver(new SessionDirectoryStorageResolver(fs));
    await kernel.initialize();
    cleanup.push(async () => { kernel.dispose(); await kernel.waitIdle(); });
    const engine = new SessionRepository(fs);
    await engine.init();
    cleanup.push(() => engine.dispose());
    const sessionId = await engine.createSession('Session');
    const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()};
    const managerInstance = new SessionManager(engine, { getAgentConfig: async (id: string) => id === 'memory-agent' ? {
        id, memoryPolicy: { namespaceId: 'agent', readScopes: ['project'], writeScopes: ['project'] },
    } : undefined } as never, {
        kernel, dagPlugins: {} as never, flowStore: {} as never, canWriteSession, hostPorts: {logger},
    });
    cleanup.push(async () => managerInstance.destroy());
    await managerInstance.bindSession(sessionId);
    return { engine, sessionId, sessionManager: managerInstance, kernel, logger };
}

describe('Session single-writer gate', () => {
    it('keeps a pending memory edit bound to its original Session when the UI switches', async () => {
        let approve!: (allowed: boolean) => void;
        let entered!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        const decision = new Promise<boolean>(resolve => { approve = resolve; });
        const f = await fixture(async () => { entered(); return decision; });
        const pending = f.sessionManager.memory.upsert('memory-agent', { entryId: 'note', scope: 'project', content: 'first Session' });
        await waiting;
        const second = await f.engine.createSession('Second');
        await f.sessionManager.bindSession(second);
        approve(true);
        await pending;
        expect(await f.sessionManager.memory.list('memory-agent')).toEqual([]);
        await f.sessionManager.bindSession(f.sessionId);
        expect((await f.sessionManager.memory.list('memory-agent'))[0].content).toBe('first Session');
    });
    it('manages memory using the selected Agent policy and enforces the host write lease', async () => {
        let writable = true;
        const checked: string[] = [];
        const f = await fixture(async id => { checked.push(id); return writable; });
        const memory = f.sessionManager.memory;
        await memory.upsert('memory-agent', { entryId: 'note', scope: 'project', content: 'original' });
        const [entry] = await memory.list('memory-agent');
        expect(entry.content).toBe('original');
        await expect(memory.upsert('memory-agent', { entryId: 'note', scope: 'private', content: 'secret' })).rejects.toThrow('denied');
        await expect(memory.list('missing')).rejects.toThrow('no memory policy');
        writable = false;
        await expect(memory.upsert('memory-agent', { entryId: 'note', scope: 'project', content: 'changed' })).rejects.toThrow('another host');
        await expect(memory.remove('memory-agent', 'project', 'note')).rejects.toThrow('another host');
        expect((await memory.list('memory-agent'))[0].content).toBe('original');
        expect(new Set(checked)).toEqual(new Set([f.sessionId]));
        writable = true;
        await memory.remove('memory-agent', 'project', 'note', { expectedContentHash: entry.contentHash });
        expect(await memory.list('memory-agent')).toEqual([]);
    });
    it('refuses to start a run for a Session another host owns, before writing anything', async () => {
        const checked: string[] = [];
        const f = await fixture(async sessionId => { checked.push(sessionId); return false; });

        await expect(f.sessionManager.sendMessage('hello', [], 'default'))
            .rejects.toThrow('Session is owned by another host; this host can only read it');
        await expect(f.sessionManager.rerunFlow({}, 'source')).rejects.toThrow('another host');
        expect(checked).toEqual([f.sessionId, f.sessionId]);
        // The refusal happens before the round is appended.
        expect(await f.engine.listHistory(f.sessionId)).toEqual([]);
    });

    it('checks the Session this host would write to', async () => {
        const checked: string[] = [];
        const f = await fixture(async sessionId => { checked.push(sessionId); return true; });

        // With the lease held the gate passes; the run then fails later for lack of a usable
        // agent, which is not what this test is about.
        await f.sessionManager.sendMessage('hello', [], 'default').catch(() => undefined);
        expect(checked).toEqual([f.sessionId]);
    });
});

it('prevents a late Kernel open from changing the newer binding and closes outstanding reads', async () => {
    const {kernel, engine, sessionManager, sessionId} = await fixture(async () => true);
    const second = await engine.createSession('Second');
    const handle = await kernel.openSession(sessionId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(kernel, 'openSession').mockImplementationOnce(async () => { await gate; return handle; });
    const pending = sessionManager.events().next();
    const stale = sessionManager.bindSession(sessionId);
    const next = await sessionManager.bindSession(second);
    expect(next.sessionId).toBe(second);
    release();
    await expect(stale).rejects.toMatchObject({code: 'ABORTED'});
    expect((await pending).done).toBe(true);
    expect(sessionManager.id).toBe(second);
});

it('shares the Kernel open during simultaneous binds and never projects a delta as a manifest change', async () => {
    const {kernel, sessionId, sessionManager, engine} = await fixture(async () => true);
    const open = vi.spyOn(kernel, 'openSession');
    const results = await Promise.allSettled(Array.from({length: 100}, () => sessionManager.bindSession(sessionId)));
    expect(open).toHaveBeenCalledOnce();
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.at(-1)?.status).toBe('fulfilled');
    const read = vi.spyOn(engine, 'getManifest');
    const registry = sessionManager['registry'];
    const events = sessionManager.events();
    for (let i = 0; i < 100; i++) {
        registry.eventBus.emitSession(sessionId, {type: 'stream:thinking', delta: 'a'});
        expect((await events.next()).value).toMatchObject({type: 'stream:thinking', delta: 'a'});
    }
    expect(read).not.toHaveBeenCalled();
    await events.return?.();
});

it('restores the latest queue after binding without a second storage lookup', async () => {
    const {kernel, sessionManager, sessionId} = await fixture(async () => true);
    const handle = await kernel.openSession(sessionId);
    const value = {schemaVersion: 1, sessionId, paused: true, items: []};
    await handle.setShared('conversation/instructions', value, {expectedVersion: null});
    const inspect = vi.spyOn(kernel, 'inspectSession');
    const bound = await sessionManager.bindSession(sessionId);
    expect(bound.instructionQueue).toMatchObject({sessionId, revision: 1, paused: true, items: []});
    expect(inspect).not.toHaveBeenCalled();
    await handle.setShared('conversation/instructions', {...value, paused: false}, {expectedVersion: 1});
    const next = await sessionManager.bindSession(sessionId);
    expect(next.instructionQueue).toMatchObject({sessionId, revision: 2, paused: false, items: []});
    expect(inspect).not.toHaveBeenCalled();
});

it('reads the history and queue without replacing a running owner or projecting reader state', async () => {
    const {kernel, sessionManager: owner, sessionId, engine} = await fixture(async () => true);
    const activity = owner['ownedExecutionActivity']!;
    const reader = new SessionManager(engine, {} as never, {
        kernel, executionActivity: activity, dagPlugins: {} as never, flowStore: {} as never,
    });
    cleanup.push(async () => reader.destroy());
    const handle = await kernel.openSession(sessionId);
    await handle.setShared('conversation/instructions', {schemaVersion: 1, sessionId, paused: true, items: []}, {expectedVersion: null});
    activity.begin(sessionId, () => {});
    owner['runs']['callbacks'].onStatusChange(sessionId, 'running');
    const runtime = () => handle.getShared('conversation/runtime');
    await vi.waitFor(async () => expect((await runtime())?.value).toMatchObject({status: 'running'}));
    const before = await runtime();
    vi.spyOn(kernel, 'openSession').mockResolvedValueOnce(handle);
    const reads = vi.spyOn(handle, 'getShared'), batch = vi.spyOn(handle, 'getSharedMany'), writes = vi.spyOn(handle, 'setShared');
    const bound = await reader.bindSession(sessionId, {createMissing: false});
    expect(bound).toMatchObject({boundBranch: 'main', isRunning: true, instructionQueue: {paused: true, revision: 1}});
    expect(reader.isGeneratingLocally()).toBe(false);
    expect(owner.isGeneratingLocally()).toBe(true);
    expect(reads.mock.calls).toEqual([['conversation/instructions']]);
    expect(batch).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(await runtime()).toEqual(before);
    owner['runs']['callbacks'].onStatusChange(sessionId, 'completed');
    activity.finish(sessionId);
    await vi.waitFor(async () => expect((await runtime())?.value).toMatchObject({status: 'completed'}));
});

it('keeps the loaded branch in snapshots across a switch, refresh and reader rebind without extra manifest reads', async () => {
    const {sessionManager, sessionId, engine} = await fixture(async () => true);
    expect(sessionManager.getSnapshot().boundBranch).toBe('main');
    await engine.updateManifest(sessionId, {branches: {main: null, review: null}});
    await sessionManager.switchBranch('review');
    expect(sessionManager.getSnapshot().boundBranch).toBe('review');
    await sessionManager.refreshHistory(sessionId, 'review');
    expect(sessionManager.getSnapshot().boundBranch).toBe('review');
    await vi.waitFor(() => expect(sessionManager['binding']?.running).toBe(false));
    const read = vi.spyOn(engine, 'getManifest');
    await engine.updateManifest(sessionId, {currentBranch: 'main'});
    const rebound = await sessionManager.bindSession(sessionId, {createMissing: false});
    expect(rebound.boundBranch).toBe('review');
    expect(sessionManager.getSnapshot().boundBranch).toBe('review');
    expect(read).not.toHaveBeenCalled();
    await sessionManager.switchBranch('main');
    expect(sessionManager.getSnapshot().boundBranch).toBe('main');
    await vi.waitFor(() => expect(sessionManager['binding']?.running).toBe(false));
});

it('publishes changes to the manifest independently and preserves a later local execution', async () => {
    const {kernel, sessionManager, sessionId, engine} = await fixture(async () => true);
    const handle = await kernel.openSession(sessionId);
    const runtime = () => handle.getShared('conversation/runtime');
    const previous = await runtime();
    await handle.setShared('conversation/runtime', {sessionId, status: 'completed', unreadCount: 2, lastActiveTime: 1},
        {expectedVersion: previous!.version});
    const completed = await runtime();
    await sessionManager.bindSession(sessionId, {createMissing: false});
    await engine.updateManifest(sessionId, {title: 'Reader edit'});
    sessionManager['registry'].eventBus.emitSession(sessionId, {type: 'messages:cleared', payload: {}});
    await vi.waitFor(async () => expect((await handle.getShared('conversation/manifest'))?.value).toMatchObject({title: 'Reader edit'}));
    expect(await runtime()).toEqual(completed);
    const callbacks = sessionManager['runs']['callbacks'];
    callbacks.onStatusChange(sessionId, 'running');
    expect(sessionManager.isGeneratingLocally()).toBe(true);
    await vi.waitFor(async () => expect((await runtime())?.value).toMatchObject({status: 'running'}));
    callbacks.onStatusChange(sessionId, 'completed');
    await vi.waitFor(async () => expect((await runtime())?.value).toMatchObject({status: 'completed', unreadCount: 0}));
});

it('previews a bound history with one checked snapshot and no per-round reads', async () => {
    const {sessionManager, engine, sessionId} = await fixture(async () => false);
    await engine.writeDocument(sessionId, 'round-r0.json', JSON.stringify({id: 'r0', historyParentIds: [],
        input: [{role: 'user', content: 'first'}], output: [{role: 'assistant', content: 'answer'}]}));
    await engine.updateManifest(sessionId, {branches: {main: 'r0'}, rootRoundId: 'r0', currentHead: 'r0'});
    vi.spyOn(sessionManager['agentResolver'], 'resolveForChat').mockResolvedValue({id: 'agent'} as never);
    const snapshot = vi.spyOn(engine, readBranchHistory), single = vi.spyOn(engine, 'readDocument');
    const preview = await sessionManager.previewContext('agent', 'pending');
    expect(preview.canonicalMessages.map(message => message.content)).toEqual(['first', 'answer', 'pending']);
    expect(snapshot.mock.calls).toEqual([[sessionId, 'main', 'r0', expect.any(Number)]]);
    expect(single).not.toHaveBeenCalled();
});

it('times each bind stage and classifies failures without logging the queue contents', async () => {
    const {kernel, sessionManager, sessionId, logger} = await fixture(async () => true);
    const phasesMs = {open: expect.any(Number), history: expect.any(Number), projection: expect.any(Number), instructions: expect.any(Number)};
    expect(logger.debug).toHaveBeenCalledWith('session.bind', expect.objectContaining({sessionId, phasesMs, outcome: 'success'}));
    const handle = await kernel.openSession(sessionId);
    await handle.setShared('conversation/instructions', {testValue: 'do-not-log'}, {expectedVersion: null});
    await expect(sessionManager.bindSession(sessionId)).rejects.toMatchObject({code: 'QUEUE_STORAGE_INVALID'});
    expect(logger.debug).toHaveBeenCalledWith('session.bind', expect.objectContaining({
        sessionId, phasesMs, outcome: 'failure', code: 'QUEUE_STORAGE_INVALID', stage: 'instructions',
    }));
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain('do-not-log');
});

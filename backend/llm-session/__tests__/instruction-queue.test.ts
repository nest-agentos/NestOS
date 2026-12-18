import { afterEach, expect, it, vi } from 'vitest';
import { Kernel } from '@nestos/durable-kernel';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import type { SessionInstructionInput } from '../src/contracts/instruction-queue';
import { InstructionQueueStore } from '../src/persistence/instruction-queue-store';
import { createInstructionQueueSessions } from '../src/persistence/instruction-queue-sessions';
import { SessionInstructionQueues, type InstructionQueuePorts } from '../src/session/instruction-queue';
import { createSessionHost } from '../src/utils/host-ports';
import {createFlowRevision} from '@nestos/llm-flow';
import {prepareFlowAgentInput} from '../src/session/flow-agent';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function input(id: string, text = id): SessionInstructionInput {
    return { text, files: [], agentId: 'agent', overrides: { connectionId: 'chosen', reasoningEffort: 'low' },
        sendIntent: { execution: { kind: 'agent', agentId: 'agent', mode: 'chat' }, branch: { mode: 'continue' },
            retention: { mode: 'persistent' }, submission: { id, source: { kind: 'conversation', ownerId: 's', id } } } };
}

it('assigns Invocation identity in the durable claim and preserves it during recovery without resubmission', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('claimed'));
    expect((await f.queues.view('s')).items[0].invocation).toBeUndefined();
    f.ports.submit = vi.fn(async (_id, item) => {
        expect(item.invocation?.invocationId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
        expect((await f.store.read('s')).items[0]).toMatchObject({state: 'dispatching', dispatchedAt: expect.any(Number), invocation: item.invocation});
        return 'run';
    });
    f.setReady(true); f.queues.wake('s'); await vi.waitFor(() => expect(f.ports.submit).toHaveBeenCalledOnce());
    await f.queues.whenIdle(); f.queues.dispose();
    const identity = (await f.store.read('s')).items[0].invocation;
    f.ports.recover = vi.fn(async (_id, item) => {expect(item.invocation).toEqual(identity); return 'running';});
    const restored = new SessionInstructionQueues(f.ports); cleanup.push(async () => restored.dispose());
    await restored.restore('s'); await restored.whenIdle();
    expect((await restored.view('s')).items[0].invocation).toEqual(identity);
    expect(f.ports.submit).toHaveBeenCalledOnce();
});

it('ignores caller-supplied Invocation and execution bindings before host admission', async () => {
    const f = await fixture();
    await f.queues.enqueue('s', {...input('owned'), invocation: {invocationId: 'forged'},
        flowBinding: {definition: 'forged'}, connectionBinding: {connectionId: 'forged'}} as never);
    const [item] = (await f.queues.view('s')).items;
    expect(item.invocation).toBeUndefined(); expect(item.flowBinding).toBeUndefined(); expect(item.connectionBinding).toBeUndefined();
});

it('persists a zero-text Flow call only after the backend has validated and frozen its binding', async () => {
    const f = await fixture();
    const definition = createFlowRevision({id: 'flow', name: 'Flow', nodes: [], edges: [],
        parameters: [{name: 'limit', type: 'number', default: 3}], draftVersion: 1, updatedAt: 0}, 1);
    f.ports.capture = async (_id, item) => {
        const prepared = await prepareFlowAgentInput({...item, sessionId: 's'}, {
            definitions: {loadRevision: async () => definition}, prepareConnections: async flow => flow,
            resolveAgent: async () => ({id: 'agent', name: 'Agent', type: 'agent', agentVersion: 'v1',
                execution: {kind: 'flow', flowId: 'flow'}}),
            identityResolver: {resolveExact: async () => {throw new Error('No nested agents');},
                getSkills: async () => [], getSystemPrompt: async () => null}, host: f.ports.host,
        });
        return {...item, sendIntent: prepared.sendIntent, flowBinding: prepared.instructionFlowBinding};
    };
    const request = {...input('zero', ''), overrides: {flowParameters: {},
        flowExpectedSignature: {id: definition.id, revision: definition.revision, digest: definition.digest}}};
    expect(await f.queues.enqueue('s', request)).toBe('zero');
    expect((await f.store.read('s')).items[0]).toMatchObject({text: '',
        flowBinding: {inputResolution: {parameters: {limit: 3}}}});
    f.setReady(true); f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    expect(f.submit.mock.calls[0][1]).toMatchObject({sendIntent: {execution: {kind: 'flow', parameters: {limit: 3}}}});
});

it('rejects a blank non-Flow submission even if it supplies an empty parameter override', async () => {
    const f = await fixture();
    await expect(f.queues.enqueue('s', {...input('blank', ''), overrides: {flowParameters: {}}}))
        .rejects.toMatchObject({code: 'QUEUE_INVALID'});
    expect((await f.queues.view('s')).items).toEqual([]); expect(f.submit).not.toHaveBeenCalled();
});
it('edits pending text with CAS and keeps the original acceptance identity for retry', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('editable'));
    const queue = await f.queues.get('s');
    const edited = await f.queues.edit('s', {action: 'update', id: 'editable', text: 'Revised instruction', expectedRevision: queue.revision});
    expect(edited.items[0]).toMatchObject({id: 'editable', text: 'Revised instruction'});
    await expect(f.queues.edit('s', {action: 'update', id: 'editable', text: 'Stale overwrite', expectedRevision: queue.revision}))
        .rejects.toMatchObject({code: 'QUEUE_CONFLICT'});
    await f.queues.enqueue('s', input('editable'));
    expect((await f.queues.get('s')).items).toHaveLength(1);
    f.setReady(true); f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    expect(f.submit.mock.calls[0][1]).toMatchObject({id: 'editable', text: 'Revised instruction'});
});

async function fixture() {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    cleanup.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/test');
    const kernel = new Kernel({ catalog: { fs }, pollMs: 0 });
    kernel.registerStorageResolver({ kind: 'test', resolve: async () => ({ fs, rootPath: '/session' }) });
    await kernel.initialize(); await kernel.createSession({ id: 's', storage: { kind: 'test', locator: null } });
    cleanup.push(async () => { kernel.dispose(); await kernel.waitIdle(); });
    const store = new InstructionQueueStore(kernel), index = createInstructionQueueSessions(fs);
    let ready = false;
    const submit = vi.fn(async (_sessionId: string, _item: unknown) => { ready = false; return 'run'; });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ports: InstructionQueuePorts = { store, host: createSessionHost({ logger }), assertWritable: vi.fn(async () => {}),
        branch: vi.fn(async () => 'main'), ready: async () => ready, submit, recover: vi.fn(async () => 'uncertain' as const),
        mark: id => index.mark(id), unmark: id => index.unmark(id), changed: vi.fn() };
    const queues = new SessionInstructionQueues(ports);
    cleanup.push(async () => queues.dispose());
    return { kernel, store, index, ports, queues, submit, logger, setReady: (value: boolean) => { ready = value; } };
}

it('ignores a reader bound to another session and validates the queue from the matching reader', async () => {
    const f = await fixture();
    const getShared = vi.fn(async () => ({value: {sessionId: 'other'}, version: 3}));
    const inspect = vi.spyOn(f.kernel, 'inspectSession');
    const foreign = {id: 'other', getShared} as unknown as import('../src/persistence/instruction-queue-store').BoundQueueReader;
    expect(await f.queues.restore('s', foreign)).toMatchObject({sessionId: 's', revision: 0});
    expect(getShared).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledWith('s');
    await expect(f.queues.restore('s', {...foreign, id: 's'})).rejects.toMatchObject({code: 'QUEUE_STORAGE_INVALID'});
    expect(getShared).toHaveBeenCalledWith('conversation/instructions');
    expect(getShared).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledOnce();
});

it('persists edits and dispatches the selected order once, with frozen input and no frontend', async () => {
    const f = await fixture(), mutable = input('a');
    await f.queues.enqueue('s', mutable); mutable.text = 'changed later'; mutable.overrides!.connectionId = 'changed';
    for (const id of ['b', 'c', 'd']) await f.queues.enqueue('s', input(id));
    const edit = async (action: object) => f.queues.edit('s', { ...action, expectedRevision: (await f.queues.get('s')).revision } as never);
    await edit({ action: 'reorder', ids: ['c', 'a', 'b', 'd'] });
    await edit({ action: 'remove', id: 'd' });
    await edit({ action: 'merge', ids: ['b', 'a'] });
    expect((await f.queues.get('s')).items.map(item => item.text)).toEqual(['c', 'a\n\nb']);
    expect(await f.index.sessions()).toEqual(['s']);
    expect(f.submit).not.toHaveBeenCalled();
    f.setReady(true); for (let i = 0; i < 5; i++) f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledTimes(1));
    f.setReady(true); f.queues.settled('s', 'completed', 'c');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledTimes(2));
    expect(f.submit.mock.calls[1]).toMatchObject(['s', { id: 'a', text: 'a\n\nb', overrides: { connectionId: 'chosen' } }]);
    f.queues.settled('s', 'completed', 'a');
    await vi.waitFor(async () => expect((await f.queues.get('s')).items).toEqual([]));
    await f.queues.whenIdle(); expect(await f.index.sessions()).toEqual([]);
    expect(JSON.stringify(f.logger.info.mock.calls)).not.toContain('a\\n\\nb');
});

it('freezes backend model defaults once while keeping duplicate acceptance stable', async () => {
    const f = await fixture(); let selected = 'first';
    f.ports.prepare = vi.fn(async (_id, item) => ({ ...item, connectionBinding: { connectionId: selected, defaults: { chat: selected } } }));
    await f.queues.enqueue('s', input('frozen'));
    selected = 'second';
    await f.queues.enqueue('s', input('frozen'));
    expect(f.ports.prepare).toHaveBeenCalledOnce();
    await f.queues.enqueue('s', input('other'));
    await expect(f.queues.edit('s', { action: 'merge', ids: ['frozen', 'other'], expectedRevision: (await f.queues.get('s')).revision })).rejects.toMatchObject({ code: 'QUEUE_INCOMPATIBLE' });
    f.setReady(true); f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    expect(f.submit.mock.calls[0][1]).toMatchObject({ connectionBinding: { connectionId: 'first', defaults: { chat: 'first' } } });
});

it('rejects stale edits, incompatible merges and edits of an already claimed instruction', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('a'));
    const old = await f.queues.get('s');
    await f.queues.enqueue('s', { ...input('b'), agentId: 'different' });
    await expect(f.queues.edit('s', { action: 'remove', id: 'a', expectedRevision: old.revision })).rejects.toMatchObject({ code: 'QUEUE_CONFLICT' });
    let queue = await f.queues.get('s');
    await expect(f.queues.edit('s', { action: 'merge', ids: ['a', 'b'], expectedRevision: queue.revision })).rejects.toMatchObject({ code: 'QUEUE_INCOMPATIBLE' });
    f.setReady(true); f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    queue = await f.queues.get('s');
    await expect(f.queues.edit('s', { action: 'remove', id: 'a', expectedRevision: queue.revision })).rejects.toMatchObject({ code: 'QUEUE_CONFLICT' });
});

it('uses durable CAS to prevent two queue owners from dispatching the same instruction', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('once'));
    const competitor = new SessionInstructionQueues({ ...f.ports, ready: async () => true });
    cleanup.push(async () => competitor.dispose());
    f.setReady(true); f.queues.wake('s'); await competitor.restore('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce());
    expect((await f.queues.get('s')).items[0].state).toBe('dispatching');
});

it('retains acceptance receipts after deletion and rejects identity reuse with different content', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('once'));
    await f.queues.edit('s', { action: 'remove', id: 'once', expectedRevision: (await f.queues.get('s')).revision });
    expect(await f.queues.enqueue('s', input('once'))).toBe('once');
    expect((await f.queues.get('s')).items).toEqual([]);
    await expect(f.queues.enqueue('s', input('once', 'different content'))).rejects.toMatchObject({ code: 'QUEUE_CONFLICT' });
    expect(await f.queues.view('s')).not.toHaveProperty('accepted');
});

it('restores pending work and quarantines an interrupted dispatch without repeating a paid request', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('a')); await f.queues.enqueue('s', input('b'));
    f.setReady(true); f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce()); f.queues.dispose();
    const recovered = new SessionInstructionQueues({ ...f.ports, ready: async () => true });
    cleanup.push(async () => recovered.dispose());
    await recovered.restore('s');
    await vi.waitFor(async () => expect((await recovered.get('s')).items[0].state).toBe('uncertain'));
    const queue = await recovered.get('s'); expect(queue.paused).toBe(true);
    await expect(recovered.edit('s', { action: 'retry', id: 'a', expectedRevision: queue.revision })).rejects.toMatchObject({ code: 'QUEUE_INVALID' });
    expect(f.submit).toHaveBeenCalledOnce();
});

it('retains admission errors for explicit retry and pauses after aborting the current execution', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('a')); await f.queues.enqueue('s', input('b'));
    f.submit.mockRejectedValueOnce(new Error('Connection is disabled'));
    f.setReady(true); f.queues.wake('s');
    await vi.waitFor(async () => expect((await f.queues.get('s')).items[0]).toMatchObject({ state: 'failed', error: 'Connection is disabled' }));
    let queue = await f.queues.get('s'); expect(queue.paused).toBe(true);
    await f.queues.edit('s', { action: 'retry', id: 'a', expectedRevision: queue.revision });
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledTimes(2));
    f.ports.recover = vi.fn(async () => 'failed');
    f.setReady(true); f.queues.settled('s', 'aborted', 'a');
    await vi.waitFor(async () => expect((await f.queues.get('s')).items.map(item => item.id)).toEqual(['b']));
    queue = await f.queues.get('s'); expect(queue).toMatchObject({ paused: true, reason: 'aborted' });
    expect(f.submit).toHaveBeenCalledTimes(2);
});

it('checks write authority for edits and pauses on branch changes before invoking execution', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('a'));
    const queue = await f.queues.get('s');
    f.ports.assertWritable = vi.fn(async () => { throw Object.assign(new Error('Other host owns this session'), { code: 'QUEUE_READ_ONLY' }); });
    await expect(f.queues.edit('s', { action: 'remove', id: 'a', expectedRevision: queue.revision })).rejects.toMatchObject({ code: 'QUEUE_READ_ONLY' });
    expect((await f.queues.get('s')).items).toHaveLength(1);
    f.ports.assertWritable = vi.fn(async () => {});
    f.ports.branch = vi.fn(async () => 'other'); f.setReady(true); f.queues.wake('s');
    await vi.waitFor(async () => expect(await f.queues.view('s')).toMatchObject({ paused: true, reason: 'branch-changed' }));
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.logger.warn).toHaveBeenCalledWith('Session instruction queue', expect.objectContaining({
        operation: 'session.instructions', stage: 'edit.remove', outcome: 'failure', code: 'QUEUE_READ_ONLY', durationMs: expect.any(Number),
    }));
});

it('rejects corrupt queue storage instead of treating it as an empty queue', async () => {
    const f = await fixture();
    const session = await f.kernel.openSession('s');
    await session.setShared('conversation/instructions', { schemaVersion: 999, sessionId: 's', paused: false, items: [] });
    await expect(f.queues.view('s')).rejects.toMatchObject({ code: 'QUEUE_STORAGE_INVALID' });
    expect(f.submit).not.toHaveBeenCalled();
});

it('rejects a stored branch precondition that no longer agrees with the accepted branch', async () => {
    const f = await fixture(); await f.queues.enqueue('s', {...input('branch-bound'), expectedBranch: 'main'});
    const session = await f.kernel.openSession('s'), stored = await session.getShared('conversation/instructions');
    const value = structuredClone(stored!.value) as unknown as {items: Array<{expectedBranch: string}>};
    value.items[0].expectedBranch = 'other';
    await session.setShared('conversation/instructions', value as never, {expectedVersion: stored!.version});
    await expect(f.queues.view('s')).rejects.toMatchObject({code: 'QUEUE_STORAGE_INVALID'});
    expect(f.submit).not.toHaveBeenCalled();
});

it('does not carry an empty failed queue pause into a later explicit send after recovery', async () => {
    const f = await fixture(); f.setReady(true);
    await f.queues.enqueue('s', input('first')); expect(f.submit).toHaveBeenCalledOnce(); f.queues.dispose();
    const recovered = new SessionInstructionQueues({ ...f.ports, ready: async () => true, recover: async () => 'failed' });
    cleanup.push(async () => recovered.dispose()); await recovered.restore('s'); await recovered.whenIdle();
    expect(await recovered.view('s')).toMatchObject({ paused: false, items: [] });
    await recovered.enqueue('s', input('later')); expect(f.submit).toHaveBeenCalledTimes(2);
});

it('enforces the instruction limit after host materialization without persisting or executing the request', async () => {
    const f = await fixture(); f.setReady(true);
    f.ports.capture = async (_id, item) => ({ ...item, text: 'x'.repeat(1024 * 1024) });
    await expect(f.queues.enqueue('s', input('large'))).rejects.toMatchObject({ code: 'QUEUE_LIMIT' });
    expect((await f.queues.get('s')).items).toEqual([]); expect(f.submit).not.toHaveBeenCalled();
    expect(JSON.stringify(f.logger.warn.mock.calls)).not.toContain('xxxx');
});

it('deduplicates runtime attachments by content rather than name and size alone', async () => {
    const f = await fixture();
    const request = {...input('blob-request'), files: [{name: 'same.txt', type: 'text/plain', size: 5, fileRef: new Blob(['first'])}]};
    await f.queues.enqueue('s', request);
    expect(await f.queues.enqueue('s', request)).toBe('blob-request');
    await expect(f.queues.enqueue('s', {...request, files: [{...request.files[0], fileRef: new Blob(['other'])}]}))
        .rejects.toMatchObject({code: 'QUEUE_CONFLICT'});
    expect((await f.queues.view('s')).items).toHaveLength(1);
});

it('runs a host ingress gate after authorization and branch checks, before preparing or dispatching input',async()=>{
    const f=await fixture();const intercepted=vi.fn(async(_session,item)=>item.text==='完成');f.ports.intercept=intercepted;
    const prepared=vi.fn(async(_session,item)=>item);f.ports.prepare=prepared;
    expect(await f.queues.enqueue('s',input('confirm','完成'))).toBe('confirm');
    expect((await f.queues.view('s')).items).toHaveLength(0);expect((await f.store.read('s')).accepted).toContainEqual(expect.objectContaining({id:'confirm'}));expect(prepared).not.toHaveBeenCalled();expect(f.submit).not.toHaveBeenCalled();
    await f.queues.enqueue('s',input('normal','未完成'));expect((await f.queues.view('s')).items).toHaveLength(1);
    await expect(f.queues.enqueue('s',{...input('wrong','完成'),expectedBranch:'wrong'})).rejects.toMatchObject({code:'QUEUE_BRANCH_CHANGED'});
    expect(intercepted).toHaveBeenCalledTimes(2);
});

it('persists cancellation before admission and rejects late input after queue recovery', async () => {
    const f = await fixture(), before = await f.queues.view('s');
    const receipt = await f.queues.edit('s', {action: 'cancel', id: 'late', expectedRevision: before.revision});
    expect(receipt.cancelledIds).toEqual(['late']); f.queues.dispose();
    const restored = new SessionInstructionQueues(f.ports); cleanup.push(async () => restored.dispose());
    await expect(restored.enqueue('s', input('late'))).rejects.toMatchObject({code: 'SUBMISSION_CANCELLED', executionOutcome: 'not-started'});
    expect((await restored.view('s')).items).toHaveLength(0); expect(f.submit).not.toHaveBeenCalled();
});

it('cancels pending input by identity but refuses to fence dispatching or settled admitted work', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('pending'));
    const queue = await f.queues.view('s');
    expect((await f.queues.edit('s', {action: 'cancel', id: 'pending', expectedRevision: queue.revision})).cancelledIds).toEqual(['pending']);
    await expect(f.queues.enqueue('s', input('pending'))).rejects.toMatchObject({code: 'SUBMISSION_CANCELLED'});
    await f.queues.enqueue('s', input('active')); f.setReady(true); f.queues.wake('s');
    await vi.waitFor(() => expect(f.submit).toHaveBeenCalledOnce()); await f.queues.whenIdle();
    const active = await f.queues.view('s');
    await expect(f.queues.edit('s', {action: 'cancel', id: 'active', expectedRevision: active.revision})).rejects.toMatchObject({code: 'QUEUE_EXECUTION_UNSETTLED'});
    const stored = await f.store.read('s'); stored.items = []; await f.store.write(stored);
    await expect(f.queues.edit('s', {action: 'cancel', id: 'active', expectedRevision: (await f.queues.view('s')).revision})).rejects.toMatchObject({code: 'QUEUE_EXECUTION_UNSETTLED'});
});

it('reconciles recovery-paused uncertain history without resubmitting the completed instruction',async()=>{
 const f=await fixture();await f.queues.enqueue('s',input('old'));await f.queues.enqueue('s',input('next'));
 const queue=await f.store.read('s');queue.items[0].state='uncertain';queue.items[0].invocation={invocationId:'original'};queue.paused=true;queue.reason='recovery';await f.store.write(queue);
 f.ports.recover=vi.fn(async()=> 'completed');f.setReady(true);await f.queues.restore('s');await f.queues.whenIdle();
 await vi.waitFor(()=>expect(f.submit).toHaveBeenCalledOnce());expect(f.submit.mock.calls[0][1]).toMatchObject({id:'next'});
 expect(f.ports.recover).toHaveBeenCalledOnce();expect((await f.queues.view('s')).items.map(x=>x.id)).toEqual(['next']);
});

it('checks an active original request without resubmission and preserves pending messages until stop settles', async () => {
    const f = await fixture(); f.setReady(true);
    f.ports.inspect = vi.fn(async (_id, _item, stop) => ({lastProgressAt: 1, code: 'CONTEXT_OPERATION_CONFLICT', stopping: stop}));
    f.ports.recover = vi.fn(async () => 'running');
    await f.queues.enqueue('s', input('original')); await f.queues.enqueue('s', input('later'));
    let queue = await f.queues.view('s');
    expect(queue.items[0].observation?.code).toBe('CONTEXT_OPERATION_CONFLICT');
    queue = await f.queues.edit('s', {action: 'check', id: 'original', expectedRevision: queue.revision});
    expect(f.submit).toHaveBeenCalledOnce(); expect(queue.items.map(item => item.id)).toEqual(['original', 'later']);
    await expect(f.queues.edit('s', {action: 'stop', id: 'later', expectedRevision: queue.revision})).rejects.toMatchObject({code: 'QUEUE_EXECUTION_UNSETTLED'});
    queue = await f.queues.edit('s', {action: 'stop', id: 'original', expectedRevision: queue.revision});
    expect(queue.items[0].observation?.stopping).toBe(true); expect(queue.items).toHaveLength(2);
    await expect(f.queues.edit('s', {action: 'check', id: 'original', expectedRevision: queue.revision - 1})).rejects.toMatchObject({code: 'QUEUE_CONFLICT'});
    f.ports.recover = vi.fn(async () => 'cancelled' as const);
    queue = await f.queues.edit('s', {action: 'check', id: 'original', expectedRevision: queue.revision});
    expect(queue.items.map(item => item.id)).toEqual(['later']); expect(queue.paused).toBe(true); expect(f.submit).toHaveBeenCalledOnce();
    f.setReady(true); await f.queues.edit('s', {action: 'resume', expectedRevision: queue.revision});
    await f.queues.whenIdle(); expect(f.submit).toHaveBeenCalledTimes(2);
});

it('coalesces 100,000 wake signals and keeps a trailing check when readiness changes mid-dispatch', async () => {
    const f = await fixture(), read = vi.spyOn(f.store, 'read');
    await f.queues.enqueue('s', input('burst'));
    expect(read).toHaveBeenCalledOnce();
    read.mockClear();
    for (let index = 0; index < 100_000; ++index) f.queues.wake('s');
    await f.queues.whenIdle();
    expect(read).toHaveBeenCalledOnce();
    f.ports.ready = vi.fn(async () => true).mockImplementationOnce(async () => {
        f.queues.wake('s');
        return false;
    });
    f.queues.wake('s'); await f.queues.whenIdle();
    expect(f.submit).toHaveBeenCalledOnce();
});

it('uses the original digest of a still pending request after its recent receipt rotates out', async () => {
    const f = await fixture();
    await f.queues.enqueue('s', input('old'));
    const queue = await f.store.read('s');
    const accepted = Array.from({length: 256}, (_, i) => ({id: String(i), digest: 'a'.repeat(64)}));
    const saved = await f.store.write({...queue, accepted});
    await expect(f.queues.enqueue('s', input('old'))).resolves.toBe('old');
    await expect(f.queues.enqueue('s', input('old', 'different'))).rejects.toMatchObject({code: 'QUEUE_CONFLICT'});
    expect(await f.store.read('s')).toMatchObject({revision: saved.revision, items: [{id: 'old'}]});
    const session = await f.kernel.openSession('s');
    expect(await session.sharedHistory('conversation/instructions')).toMatchObject([{version: saved.revision}]);
});

it('returns the same durable receipt to concurrent owners admitting an identical request', async () => {
    const f = await fixture(), competitor = new SessionInstructionQueues(f.ports);
    cleanup.push(async () => competitor.dispose());
    const calls = [f.queues, competitor].map(owner => owner.enqueue('s', input('once')));
    await expect(Promise.all(calls)).resolves.toEqual(['once', 'once']);
    expect(await f.store.read('s')).toMatchObject({revision: 1, items: [{id: 'once', state: 'pending'}]});
});

it('ignores stale failure and completion signals for unclaimed instructions', async () => {
    const f = await fixture();
    await f.queues.enqueue('s', input('pending'));
    f.queues.settled('s', 'completed', 'pending');
    f.queues.settled('s', 'aborted', 'stale');
    await f.queues.whenIdle();
    expect(await f.store.read('s')).toMatchObject({revision: 1, paused: false, items: [{id: 'pending', state: 'pending'}]});
});

it.each(['completed', 'failed', 'uncertain'] as const)('reconciles the original claim after a failed settlement read (%s)', async outcome => {
    const f = await fixture(); f.setReady(true);
    await f.queues.enqueue('s', input('original'));
    await f.queues.enqueue('s', input('next'));
    const {invocation} = (await f.store.read('s')).items[0];
    f.ports.recover = vi.fn(async () => outcome);
    vi.spyOn(f.store, 'read').mockRejectedValueOnce(Object.assign(new Error('temporary read failure'), {code: 'EIO'}));
    f.setReady(true);
    f.queues.settled('s', 'completed', 'original');
    await f.queues.whenIdle();
    expect(f.logger.warn).toHaveBeenCalledWith('Session instruction queue', expect.objectContaining({
        operationId: 'original', sessionId: 's', stage: 'settle', code: 'EIO', outcome: 'failure',
    }));
    expect(f.ports.recover).toHaveBeenCalledOnce();
    expect(f.ports.recover).toHaveBeenCalledWith('s', expect.objectContaining({id: 'original', invocation}));
    const queue = await f.store.read('s');
    if (outcome !== 'uncertain') {
        expect(f.submit).toHaveBeenCalledTimes(2);
        expect(f.submit).toHaveBeenLastCalledWith('s', expect.objectContaining({id: 'next'}));
        expect(queue.items).toMatchObject([{id: 'next', state: 'dispatching'}]);
    } else {
        expect(f.submit).toHaveBeenCalledOnce();
        expect(queue).toMatchObject({paused: true, reason: 'recovery', items: [
            {id: 'original', state: 'uncertain', invocation}, {id: 'next', state: 'pending'},
        ]});
    }
});

it('continues to claim after a committed admission even if observers and diagnostics fail', async () => {
    const f = await fixture();
    f.ports.changed = f.logger.info.mockImplementation(() => { throw new Error('offline'); });
    f.logger.warn.mockImplementation(() => { throw new Error('offline'); });
    f.setReady(true);
    await expect(f.queues.enqueue('s', input('observed'))).resolves.toBe('observed');
    expect(f.submit).toHaveBeenCalledOnce();
});

it('keeps the durable acceptance when another owner pauses before the claim', async () => {
    const f = await fixture();
    f.ports.ready = vi.fn(async () => {
        await f.store.write({...await f.store.read('s'), paused: true});
        return true;
    }).mockResolvedValueOnce(true);
    await expect(f.queues.enqueue('s', input('pause-race'))).resolves.toBe('pause-race');
    await f.queues.whenIdle();
    expect(await f.store.read('s')).toMatchObject({revision: 2, paused: true, items: [{id: 'pause-race', state: 'pending'}]});
    expect(f.submit).not.toHaveBeenCalled();
});

it.each([true, false])('continues after a confirmed tool failure unless manually paused (%s)', async paused => {
    const f = await fixture(); f.setReady(true);
    await f.queues.enqueue('s', input('mail'));
    await f.queues.enqueue('s', input('next'));
    if (paused) await f.queues.edit('s', {action: 'pause', expectedRevision: (await f.queues.view('s')).revision});
    f.ports.recover = async () => 'failed';
    f.setReady(true); f.queues.settled('s', 'failed', 'mail'); await f.queues.whenIdle();
    expect(await f.queues.view('s')).toMatchObject({paused, items: [{id: 'next', state: paused ? 'pending' : 'dispatching'}]});
    await f.queues.enqueue('s', input('later'));
    expect(f.submit.mock.calls.map(([, item]) => (item as {id: string}).id)).toEqual(paused ? ['mail'] : ['mail', 'next']);
});

it('resumes a legacy failure pause on a new message, never on a duplicate', async () => {
    const f = await fixture(); await f.queues.enqueue('s', input('waiting'));
    await f.store.write({...await f.store.read('s'), paused: true, reason: 'failed'});
    f.setReady(true); await f.queues.enqueue('s', input('waiting'));
    expect(f.submit).not.toHaveBeenCalled();
    await f.queues.enqueue('s', input('new'));
    expect(await f.queues.view('s')).toMatchObject({paused: false, items: [
        {id: 'waiting', state: 'dispatching'}, {id: 'new', state: 'pending'}]});
    expect(f.submit).toHaveBeenCalledOnce();
});

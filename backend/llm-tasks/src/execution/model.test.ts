import { expect, it } from 'vitest';
import { bindCapabilities, Kernel, type TaskInputEvent } from '@nestos/durable-kernel';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { DurableChatProgram, DurableAgentProgram, buildChatInput, buildAgentInput, buildPlanInput } from '../index';

const base = { sessionId: 's', roundId: 'r', messages: [{ role: 'user' as const, content: 'request' }] };
const signal: TaskInputEvent = { type: 'signal', sequence: 1, signal: {
    type: 'capabilities', payload: { llmHandleId: 'model', toolHandleId: 'tools' } } };
const reply = (effectId: string, content: string): TaskInputEvent => ({ type: 'effect-completed', effectId,
    result: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] } });
const clone = (state: unknown) => JSON.parse(JSON.stringify(state));

it('uses one model lifecycle and checks the local schema on Chat repairs', () => {
    const program = new DurableChatProgram();
    const input = buildChatInput({ ...base, outputValidation: { schema: { required: ['ok'] }, onInvalid: 'repair', retries: 1 } });
    expect(input).not.toHaveProperty('approval');
    const first = program.reduce(program.init(input).state, signal);
    const invalid = program.reduce(first.state, reply('llm-1', '{}'));
    expect(invalid.actions?.filter(a => a.type === 'emit').map(a => a.eventType))
        .toEqual(['agent.event', 'llm.output.invalid', 'agent.event']);
    const final = program.reduce(clone(invalid.state), reply('llm-exchange-2', '{"ok":true}'));
    expect(final.next).toMatchObject({ type: 'complete', output: { outputs: { result: { content: { ok: true } } } } });
    expect(final.actions).toHaveLength(1);
    expect(final.actions![0]).toMatchObject({ payload: { type: 'round:end', round: 2 } });
    expect(program.reduce(first.state, reply('other', '{}')).next).toMatchObject({ type: 'fail', error: { code: 'MODEL_EFFECT_MISMATCH' } });
    expect(first.state.messages).toHaveLength(1);
});

it.each(['{"answer":7}', 'invalid JSON'])('preserves only parseable artifacts on continue for %s', raw => {
    const program = new DurableChatProgram();
    const input = buildChatInput({ ...base, outputValidation: { schema: { required: ['other'] }, onInvalid: 'continue' } });
    const first = program.reduce(program.init(input).state, signal);
    const step = program.reduce(first.state, reply('llm-1', raw));
    expect(step.actions).toContainEqual(expect.objectContaining({ eventType: 'llm.output.invalid' }));
    expect(step.next).toMatchObject({ type: 'complete', output: { message: { content: raw } } });
    expect(step.next).not.toHaveProperty('output.issue');
    if (raw.startsWith('{')) expect(step.next).toHaveProperty('output.outputs.result.content', { answer: 7 });
    else expect(step.next).not.toHaveProperty('output.outputs');
});

it('persists only fields declared by the selected program', () => {
    const options = { ...base, goal: 'plan', allowedToolIds: ['read'], transient: 'host-only' };
    expect(buildPlanInput(options)).toEqual({ sessionId: 's', roundId: 'r', goal: 'plan', connectionId: 'default' });
    expect(buildChatInput(options)).toEqual({ ...base, connectionId: 'default' });
    expect(buildAgentInput(options)).toEqual({ ...base, connectionId: 'default', approval: 'external', allowedToolIds: ['read'] });
});

it('freezes the independent read list without adding grants', () => {
    const policy = { toolIds: ['read'], maxConcurrent: 2 };
    const input = buildAgentInput({ ...base, parallelReadTools: policy, allowedToolIds: [] });
    policy.toolIds.push('other');
    expect(input.parallelReadTools?.toolIds).toEqual(['read']);
    expect(input.allowedToolIds).toEqual([]);
    expect(buildPlanInput({ sessionId: 's', roundId: 'r', goal: 'plan' }).connectionId).toBe('default');
});

it('consumes a checkpoint written by the old v2 context wrapper without reissuing the model step', () => {
    const program = new DurableChatProgram('2');
    const inner = { input: buildChatInput({ ...base, messages: [] }), phase: 'llm',
        dependencyOutputs: {}, resolvedDependencyIds: [], capabilities: { llmHandleId: 'model' } };
    const pending = { kind: 'llm.chat', id: 'llm-1', version: '1', request: { resourceHandleId: 'model' }, idempotencyKey: 'r:llm:1' };
    const event = { type: 'effect-completed' as const, effectId: 'context-llm-1',
        result: { cursor: { contextId: 't', revision: 1 }, writes: [], explanation: {} } };
    const model = program.reduce(clone({ inner, preparing: event.effectId, pending }), event);
    expect(model.actions?.filter(action => action.type === 'effect')).toHaveLength(1);
    expect(model.actions?.[0]).toMatchObject({ effect: { id: 'llm-1', version: '2', idempotencyKey: 'r:llm:1' } });
    const archive = program.reduce(clone(model.state), reply('llm-1', 'ok'));
    expect(archive.next).toMatchObject({ type: 'wait', on: { id: 'context-final-1' } });
    const done = program.reduce(clone(archive.state), { ...event, effectId: 'context-final-1' });
    expect(done.next).toMatchObject({ type: 'complete', output: { message: { content: 'ok' } } });
});

it('does not grow v2 model checkpoints with the number of exchanges', () => {
    const program = new DurableAgentProgram('2');
    let step = program.reduce(program.init(buildAgentInput({ ...base, maxExchanges: 1001 })).state, signal);
    const calls = [{ id: 'same', type: 'function', function: { name: 'read', arguments: '{}' } }];
    for (let i = 1; i <= 1000; i++) {
        const prepared = program.reduce(clone(step.state), { type: 'effect-completed', effectId: 'context-llm-exchange-' + i,
            result: { writes: [], explanation: {}, cursor: { contextId: 'task', revision: i } } });
        const tool = program.reduce(prepared.state, { type: 'effect-completed', effectId: 'llm-exchange-' + i, result: {
            choices: [{ message: { role: 'assistant', content: '', tool_calls: calls } }] } });
        step = program.reduce(tool.state, { type: 'effect-completed', effectId: 'tool-' + i + '-same',
            result: { success: true, output: 'x'.repeat(16384) } });
        expect(JSON.stringify(step.state).length).toBeLessThan(1600);
    }
    expect(step.state.exchanges).toBe(1001);
});

it('commits the final invalid response diagnostic and round end without raw content', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/test');
    const kernel = new Kernel({ catalog: { fs }, pollMs: 0 });
    const chat = new DurableChatProgram();
    kernel.registerProgram(chat);
    kernel.registerStorageResolver({ kind: 'test', resolve: async () => ({ fs, rootPath: '/s' }) });
    kernel.registerEffect({ kind: 'llm.chat', version: '1', async execute() {
        return { choices: [{ message: { role: 'assistant', content: 'sensitive-body' } }] };
    } });
    try {
        await kernel.initialize();
        const session = await kernel.createSession({ id: 's', storage: { kind: 'test', locator: null } });
        const task = await session.submit({ program: chat.manifest, deferStart: true,
            input: buildChatInput({ ...base, responseFormat: { type: 'json_object' } }) });
        await bindCapabilities(task, [{ kind: 'llm', uri: 'llm://test', rights: ['execute'], signalKey: 'llmHandleId' }]);
        expect((await task.wait({ timeoutMs: 3000 })).error?.code).toBe('INVALID_OUTPUT');
        const events = (await task.readEvents()).items.filter(e => ['agent.event', 'llm.output.invalid'].includes(e.type));
        expect(events).toMatchObject([{ payload: { type: 'round:start' } }, { payload: { type: 'round:end' } },
            { type: 'llm.output.invalid', payload: { category: 'invalid-json' } }]);
        expect(JSON.stringify(events)).not.toContain('sensitive-body');
    } finally { kernel.dispose(); await kernel.waitIdle(); await manager.dispose(); }
});

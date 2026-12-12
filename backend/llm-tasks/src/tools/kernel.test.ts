import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindCapabilities, Kernel, type SessionHandle } from '@nestos/durable-kernel';
import { createVFS, MemoryBackend, type IVFSManager } from '@nestos/vfs-core';
import { DurableAgentProgram } from '../durable/agent-program';

let kernel: Kernel;
let manager: IVFSManager;
let session: SessionHandle;
const program = new DurableAgentProgram();
const call = (id: string, name = 'read') => ({ id, type: 'function', function: { name, arguments: '{}' } });
const model = (tool_calls: ReturnType<typeof call>[] = []) => ({ choices: [{
    message: { role: 'assistant', content: tool_calls.length ? '' : 'done', tool_calls },
    finish_reason: tool_calls.length ? 'tool_calls' : 'stop',
}] });

beforeEach(async () => {
    ({ manager } = await createVFS({ rootBackend: new MemoryBackend() }));
    const fs = await manager.openFileSystem('/test');
    kernel = new Kernel({ catalog: { fs }, pollMs: 0, maxConcurrentEffects: 4 });
    kernel.registerStorageResolver({ kind: 'test', async resolve() { return { fs, rootPath: '/session' }; } });
    kernel.registerProgram(program);
    await kernel.initialize();
    session = await kernel.createSession({ id: 's', storage: { kind: 'test', locator: null } });
});

afterEach(async () => {
    kernel.dispose();
    await kernel.waitIdle();
    await manager.dispose();
});

async function start() {
    const task = await session.submit({ program: program.manifest, deferStart: true,
        input: { sessionId: 's', roundId: 'r', connectionId: 'c', messages: [{ role: 'user', content: 'run' }],
            parallelReadTools: { toolIds: ['read'], maxConcurrent: 2 } } });
    await bindCapabilities(task, [
        { kind: 'llm', uri: 'llm://test', rights: ['execute'], signalKey: 'llmHandleId' },
        { kind: 'tool', uri: 'tool://test', rights: ['execute'], signalKey: 'toolHandleId' },
    ]);
    return task;
}

it('resolves repeated provider interaction IDs in two distinct exchanges', async () => {
    let n = 0;
    kernel.registerEffect({ kind: 'llm.chat', version: '1', async execute() {
        return ++n < 3 ? model([call('same', 'AskUserQuestion')]) : model();
    } });
    const task = await start();
    for (const interactionId of ['human:1:same', 'human:2:same']) {
        await expect.poll(async () => (await task.status()).task.interactions[interactionId]?.status).toBe('pending');
        await task.respond({ interactionId, value: 'answer' }, { requestId: interactionId });
    }
    expect((await task.wait({ timeoutMs: 3000 })).status).toBe('succeeded');
    const interactions = (await task.status()).task.interactions;
    expect(Object.values(interactions).map(i => i.status)).toEqual(['resolved', 'resolved']);
});

it('runs two reads concurrently and submits ordered replies even when the second resolves first', async () => {
    const run = vi.fn().mockResolvedValueOnce(model([call('1'), call('2'), call('3')])).mockResolvedValue(model());
    kernel.registerEffect({ kind: 'llm.chat', version: '1', execute: run });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    kernel.registerEffect({ kind: 'tool.call', version: '1', async execute({ callId }: { callId: string }) {
        calls.push(callId);
        if (callId === '1') await gate;
        return { success: true, output: callId };
    } });
    const task = await start();
    try {
        await expect.poll(async () => (await task.status()).task.effects['tool-1-2']?.status).toBe('succeeded');
        expect(calls.slice().sort()).toEqual(['1', '2']);
    } finally { release(); }
    expect((await task.wait({ timeoutMs: 3000 })).status).toBe('succeeded');
    expect(calls).toHaveLength(3);
    expect(run.mock.calls[1][0].request.messages.slice(-3).map((m: { content: string }) => m.content)).toEqual(['1', '2', '3']);
});

it('records the failed tool invocation in the same durable history as task failure', async () => {
    kernel.registerEffect({ kind: 'llm.chat', version: '1', async execute() { return model([call('a')]); } });
    kernel.registerEffect({ kind: 'tool.call', version: '1', async execute() { throw new Error('offline'); } });
    const task = await start();
    expect((await task.wait({ timeoutMs: 3000 })).status).toBe('failed');
    const events = (await task.readEvents()).items;
    expect(events.filter(event => event.type === 'agent.event' && (event.payload as { type: string }).type === 'tool:error'))
        .toMatchObject([{ payload: { call: { invocationId: 'tool-1-a' } } }]);
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type Decision, type DurableTaskProgram, type SessionHandle, type TaskInputEvent } from '@nestos/durable-kernel';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { LocalFSBackend } from '@nestos/vfsdriver-local';
import { NodeFsOps } from '@nestos/vfsdriver-local/node';
import { DurableChatProgram } from '../src/index';

const signal = { type: 'capabilities', payload: { llmHandleId: 'mock' } };
const chat = new DurableChatProgram();
const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100;
const sqlite = process.argv.includes('--sqlite');
const report = (stage: string, metrics: object) => console.log(JSON.stringify({ stage, ...metrics,
    load: loadavg()[0], rssMiB: Math.round(process.memoryUsage().rss / 1048576) }));

function input(ids: string[]) {
    return { sessionId: 's', roundId: 'r', connectionId: 'c', messages: [{ role: 'user' as const, content: 'ok' }],
        dependencyBindings: ids.map(taskId => ({ taskId, input: 'x', injectOutput: false })) };
}

function collect(count: number, batch: number) {
    const ids = Array.from({ length: count }, (_, i) => 'task' + i);
    let d = chat.reduce(chat.init(input(ids)).state, { type: 'signal', sequence: 1, signal });
    const events = ids.map(taskId => ({ type: 'task-exited' as const, taskId,
        exit: { taskId, status: 'succeeded' as const, completedAt: 1, output: 'x' } }));
    const started = performance.now();
    for (let i = 0; i < count; i += batch) {
        d = batch === 1 ? chat.reduce(d.state, events[i]) : chat.reduceExits(d.state, events.slice(i, i + batch))!;
    }
    assert.equal(d.state.phase, 'llm');
    report('reducer', { count, batch, ms: elapsed(started) });
}

const echo = { manifest: { kind: 'bench.echo', version: '1' },
    init: () => ({ state: null, next: { type: 'complete' as const, output: 'x' } }),
    reduce() { throw Error('Unexpected echo event'); } };
type State = ReturnType<typeof chat.init>['state'];
let reductions = 0;

// Stop at the model boundary. Neither grants nor external services are required.
function stop(d: Decision<State>): Decision<State> {
    reductions++;
    if (d.state.phase !== 'llm') return d;
    assert(d.actions?.some(a => a.type === 'effect' && a.effect.kind === 'llm.chat'));
    return { state: d.state, next: { type: 'complete', output: 'ready' } };
}

const probe: DurableTaskProgram<State, ReturnType<typeof input>> = {
    manifest: { kind: 'bench.chat', version: '1' },
    init: i => chat.init(i),
    reduce: (s, e: TaskInputEvent) => stop(chat.reduce(s, e)),
    reduceExits: (s, events) => stop(chat.reduceExits(s, events)!),
};

async function fanIn(session: SessionHandle, ids: string[], concurrency: number) {
    reductions = 0;
    const started = performance.now();
    const durations = await Promise.all(Array.from({ length: concurrency }, async () => {
        const handle = await session.submit({ program: probe.manifest, deferStart: true,
            dependsOn: ids.map(task => ({ task })), input: input(ids) });
        await handle.start({ signal });
        const exit = await handle.wait({ timeoutMs: 120000 });
        assert.equal(exit.output, 'ready');
        return elapsed(started);
    }));
    durations.sort((a, b) => a - b);
    assert.equal(reductions, concurrency * (1 + Math.ceil(ids.length / 64)));
    report('kernel', { sqlite, dependencies: ids.length, concurrency, reductions,
        p50: durations[Math.ceil(concurrency / 2) - 1], p95: durations[Math.ceil(concurrency * .95) - 1] });
}

async function run(directory: string) {
    const started = performance.now();
    const rootBackend = sqlite ? new LocalFSBackend({ rootDir: join(directory, 'files'), sidecarDir: join(directory, 'db'),
        createFs: () => new NodeFsOps() }) : new MemoryBackend();
    const { manager } = await createVFS({ rootBackend });
    const fs = await manager.openFileSystem('/');
    const kernel = new Kernel({ catalog: { fs, rootPath: '/catalog' }, pollMs: 0 });
    kernel.registerStorageResolver({ kind: 'bench', resolve: async () => ({ fs, rootPath: '/s' }) });
    kernel.registerProgram(echo);
    kernel.registerProgram(probe);
    try {
        await kernel.initialize();
        const session = await kernel.createSession({ id: 's', storage: { kind: 'bench', locator: null } });
        report('cold', { node: process.version, sqlite, ms: elapsed(started) });
        const ids: string[] = [];
        for (const count of [10, 50, 100]) {
            while (ids.length < count) {
                const h = await session.submit({ program: echo.manifest, input: null });
                assert.equal((await h.wait({ timeoutMs: 10000 })).status, 'succeeded');
                ids.push(h.id);
            }
            await fanIn(session, ids, 32);
        }
        if (process.argv.includes('--stress')) await fanIn(session, ids.slice(0, 10), 1000);
    } finally { kernel.dispose(); await kernel.waitIdle(); await manager.dispose(); }
}

for (const count of [100, 1000, 2000, 10000]) {
    if (count <= 2000) collect(count, 1);
    collect(count, 64);
}
const directory = await mkdtemp(join(tmpdir(), 'llm-tasks-'));
try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }

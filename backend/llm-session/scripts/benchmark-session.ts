import assert from 'node:assert/strict';
import { loadavg } from 'node:os';
import { createVFS, MemoryBackend, type IFileSystem } from '@nestos/vfs-core';
import { SessionRepository } from '../src/persistence/session-repository';
import { sessionStorageRoot } from '../src/persistence/session-storage-layout';
import { SessionRegistry } from '../src/session/session-registry';
import type { ExecutionNode } from '../src/core/types';
import type { SessionState } from '../src/session/session-state';

const report = (stage: string, start: number, data: object) => console.log(JSON.stringify({
    stage, ms: +(performance.now() - start).toFixed(2), load: loadavg()[0],
    rssMiB: Math.round(process.memoryUsage().rss / 1048576), ...data,
}));

async function seed(repo: SessionRepository, fs: IFileSystem, count: number) {
    const id = await repo.createSession('Scale');
    const children: Record<string, string[]> = {};
    let rows: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
        if (i) children['r' + (i - 1)] = ['r' + i];
        rows['document/round-r' + i + '.json'] = JSON.stringify({ id: 'r' + i, sessionId: id, kind: 'chat', status: 'completed',
            historyParentIds: i ? ['r' + (i - 1)] : [], createdAt: i,
            input: [{role: 'user', content: 'prompt'}], output: [{role: 'assistant', content: 'reply'}] });
        if (i % 500 === 499 || i === count - 1) {
            await fs.meta.seq!.setEntries(sessionStorageRoot(id) + '/history.seq', rows);
            rows = {};
        }
    }
    const head = 'r' + (count - 1);
    await repo.updateManifest(id, {children, rootRoundId: 'r0', currentHead: head, branches: {main: head}});
    return id;
}

function stream(state: SessionState, count: number) {
    const root: ExecutionNode = {id: 'active', executorType: 'agent', executorId: 'a', name: 'Agent',
        status: 'running', startTime: 0, data: {}, children: []};
    state.addPendingAssistantMessage({id: root.id, role: 'assistant', timestamp: 0, executionRoot: root});
    const start = performance.now();
    for (let i = 0; i < count; i++) state.appendToNode(root.id, 'x', 'output');
    assert.equal(root.data.output?.length, count);
    report('stream', start, {count});
}

async function run() {
    const [rounds = 10000, chunks = 1000, concurrency = 1000] = process.argv.slice(2).map(Number);
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const repo = new SessionRepository(fs);
    try {
        await repo.init();
        const id = await seed(repo, fs, rounds);
        const registry = new SessionRegistry(repo);
        let start = performance.now();
        const snapshot = await registry.bindSession(id);
        assert.equal(snapshot.sessions.length, 2 * rounds);
        report('coldBind', start, {rounds});
        const state = registry.ensureBound().state;
        stream(state, chunks);
        const other = await repo.createSession('Contention');
        start = performance.now();
        const results = await Promise.allSettled(Array.from({length: concurrency}, () => registry.bindSession(other)));
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(registry.boundSessionId, other);
        report('concurrentBinds', start, {concurrency});
        start = performance.now();
        state.apply({type: 'round:deleted', roundId: 'r0'});
        assert.equal(state.getRounds().length, 0);
        report('cascade', start, {rounds});
    } finally { await repo.dispose(); await manager.dispose(); }
}
await run();

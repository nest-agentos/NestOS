import { settleFailedJob } from '../src/failure-accounting';
import { TwinDiagnosticError } from '../src/diagnostics';
import { TwinRecords } from '../src/records';
import { TwinScanStore } from '../src/scan-store';
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend, FSError } from '@nestos/vfs-core';
import { IndexedDBBackend } from '@nestos/vfsdriver-indexeddb';
import { sha256HexSync } from '@nestos/llm-context';
import { DigitalTwinService, SeqTwinStore, TWIN_KINDS, type TwinScanPlanInput } from '../src';
import type { TwinExtractionPort } from '../src/extraction';

const closes: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
async function setup(kind: 'memory' | 'indexeddb') {
    const backend = kind === 'memory' ? new MemoryBackend() : new IndexedDBBackend({ dbName: crypto.randomUUID() });
    const { manager } = await createVFS({ rootBackend: backend }); closes.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/'), texts = new Map([['a', 'Alpha preference and fact'], ['b', 'Beta preference and fact']]);
    let now = 100000, active = 0, maximum = 0;
    const extractor: TwinExtractionPort = { run: vi.fn(async (job, text, attached) => {
        active++; maximum = Math.max(maximum, active);
        try { await attached('task-' + job.sessionId); await Promise.resolve();
            return { candidates: ['fact', 'preference'].map(kind => ({ content: `${text.slice(0, 20)} ${kind} ${job.offset}`,
                kind: kind as 'fact' | 'preference', subject: 'self', project: 'Alpha', eventTime: '', quote: text.slice(0, 10) })), tokens: 2000 };
        } finally { active--; }
    }), cancel: vi.fn(async () => {}), cleanup: vi.fn(async () => {}) };
    const deps = { fs, extractor, scanHost: { kind: 'test', now: () => now, leaseMs: 100 }, connectionFingerprint: async () => 'route',
        reader: { read: async (spec: { target: string }) => {
            const text = texts.get(spec.target); if (text === undefined) throw new FSError('ENOENT', 'missing');
            return { text, hash: sha256HexSync(text), nativeIdentity: spec.target };
        }, sessions: async () => [] }, deleteSession: async () => {} };
    const service = new DigitalTwinService(deps); closes.push(() => service.dispose());
    const a = await service.addSource({ kind: 'file', target: 'a', label: 'A' }, 'model');
    const b = await service.addSource({ kind: 'file', target: 'b', label: 'B' }, 'model');
    const input = (sourceIds: string[], patch: Partial<TwinScanPlanInput> = {}): TwinScanPlanInput => ({ name: 'Plan', sourceIds,
        connectionId: 'model', kinds: [...TWIN_KINDS], mode: 'analyze', trigger: 'manual', intervalMinutes: 1,
        tokenLimit: 50000, enabled: true, ...patch });
    const pause = async (paused: boolean) => {
        const settings = (await service.snapshot()).settings;
        await service.configure({ paused }, settings.revision);
    };
    return { fs, service, reader: deps.reader, a, b, input, texts, extractor, pause, maximum: () => maximum, advance: (ms: number) => { now += ms; },
        reopen: () => { const host = new DigitalTwinService(deps); closes.push(() => host.dispose()); return host; } };
}

describe.each(['memory', 'indexeddb'] as const)('scan plans on %s', kind => {
    it.each([2, 6, 7])('upgrades previous layout %s without resetting identity, memory or forget tombstones', async layoutVersion => {
        const host = await setup(kind);
        const retained = await host.service.addMemory({ content: 'Retained during scan upgrade' });
        const forgotten = await host.service.addMemory({ content: 'Forgotten before scan upgrade' });
        await host.service.forget(forgotten);
        const store = await SeqTwinStore.open(host.fs, 'personal', 'admin'), before = await store.inspect();
        await host.fs.meta.seq!.setEntry('/var/lib/digital-twin/personal/authority.seq', 'twin', JSON.stringify({ ...before, layoutVersion }));
        await expect(store.inspect()).rejects.toThrow('Unsupported Twin layout');
        const upgraded = await SeqTwinStore.open(host.fs, 'personal', 'admin');
        expect(await upgraded.inspect()).toEqual(before);
        expect((await upgraded.read({ family: 'memory', id: retained }))!.payload.content).toBe('Retained during scan upgrade');
        expect(await upgraded.read({ family: 'memory', id: forgotten })).toBeNull();
    });
    it('does not open storage or start work after disposal races an initialization check', async () => {
        const host = await setup(kind), other = host.reopen(); let release!: (exists: boolean) => void;
        const exists = host.fs.driver.exists.bind(host.fs.driver);
        const pending = new Promise<boolean>(resolve => { release = resolve; }); let first = true;
        const check = vi.spyOn(host.fs.driver, 'exists').mockImplementation(path => {
            if (first && path === '/var/lib/digital-twin/personal/authority.seq') { first = false; return pending; }
            return exists(path);
        });
        const opens = vi.spyOn(host.fs.driver, 'createFile');
        try {
            const pumping = other.scanOnce(); await other.dispose(); release(true); await pumping;
            expect(opens).not.toHaveBeenCalled(); expect(host.extractor.run).not.toHaveBeenCalled();
        } finally { release(true); check.mockRestore(); opens.mockRestore(); }
    });
    it('queues multiple plans, serializes extraction and reuses overlapping committed progress', async () => {
        const host = await setup(kind), { service, a, b } = host;
        const first = await service.saveScanPlan(null, null, host.input([a, b]));
        const second = await service.saveScanPlan(null, null, host.input([b], { name: 'Overlap' }));
        await host.pause(true);
        const r1 = await service.runScanPlan(first), r2 = await service.runScanPlan(second);
        await service.scanOnce(); expect((await service.snapshot()).scans.runs.every(run => run.data.state === 'queued')).toBe(true);
        await host.pause(false); await service.waitScanRun(r1); await service.waitScanRun(r2);
        const snapshot = await service.snapshot();
        expect(host.extractor.run).toHaveBeenCalledTimes(2); expect(host.maximum()).toBe(1);
        expect(snapshot.scans.runs.map(run => run.data.spentTokens)).toEqual([4000, 0]);
        expect(snapshot.memories.every(memory => memory.data.state === 'candidate')).toBe(true);
        expect(snapshot.scans.runs[0].data.completedSourceIds).toEqual([a, b]);
    });
    it('keeps extraction-kind checkpoints independent and does not confuse filtered scans with full coverage', async () => {
        const host = await setup(kind);
        const fact = await host.service.saveScanPlan(null, null, host.input([host.a], { kinds: ['fact'] }));
        const preference = await host.service.saveScanPlan(null, null, host.input([host.a], { kinds: ['preference'] }));
        await host.service.waitScanRun(await host.service.runScanPlan(fact));
        expect((await host.service.snapshot()).memories.map(memory => memory.data.kind)).toEqual(['fact']);
        await host.service.waitScanRun(await host.service.runScanPlan(preference));
        await host.service.waitScanRun(await host.service.runScanPlan(fact));
        expect(host.extractor.run).toHaveBeenCalledTimes(2);
        const snapshot = await host.service.snapshot();
        expect(snapshot.memories.map(memory => memory.data.kind)).toEqual(['fact', 'preference']);
        expect(snapshot.sources.find(source => source.id === host.a)!.data.analyzedHash).toBe('');
    });
    it('stops at a per-run budget and resumes committed segments through a new run', async () => {
        const host = await setup(kind); host.texts.set('a', 'x'.repeat(70000));
        const id = await host.service.saveScanPlan(null, null, host.input([host.a], { tokenLimit: 44000 }));
        const r1 = await host.service.runScanPlan(id);
        await expect(host.service.waitScanRun(r1)).rejects.toThrow('SCAN_BUDGET_EXHAUSTED');
        let snapshot = await host.service.snapshot();
        expect(snapshot.sources.find(source => source.id === host.a)!.data.offset).toBe(32768);
        expect(snapshot.scans.runs[0].data).toMatchObject({ state: 'paused', spentTokens: 2000, reservedTokens: 0 });
        await host.service.saveScanPlan(id, snapshot.scans.plans[0].revision, host.input([host.a], { tokenLimit: 100000 }));
        await host.service.waitScanRun(await host.service.runScanPlan(id));
        snapshot = await host.service.snapshot(); expect(host.extractor.run).toHaveBeenCalledTimes(3);
        expect(snapshot.settings.data.spentTokens).toBe(6000);
        expect(snapshot.sources.find(source => source.id === host.a)!.data.offset).toBe(70000);
    });
    it('rejects a late result after a plan is paused and retains unknown provider reservation', async () => {
        const host = await setup(kind); let release!: () => void;
        const waiting = new Promise<void>(resolve => { release = resolve; });
        const original = host.extractor.run;
        vi.mocked(host.extractor.run).mockImplementationOnce(async (...args) => { await args[2]('slow-task'); await waiting; return original(...args); });
        const id = await host.service.saveScanPlan(null, null, host.input([host.a]));
        const runId = await host.service.runScanPlan(id);
        await vi.waitFor(async () => expect((await host.service.snapshot()).jobs[0]?.data.state).toBe('running'));
        await host.service.setScanPlanEnabled(id, (await host.service.snapshot()).scans.plans[0].revision, false);
        release(); await host.service.scanOnce();
        const snapshot = await host.service.snapshot();
        expect(snapshot.scans.runs.find(run => run.id === runId)!.data.state).toBe('cancelled');
        expect(snapshot.memories).toHaveLength(0); expect(snapshot.settings.data.reservedTokens).toBeGreaterThan(0);
    });
    it('coalesces missed interval triggers and only runs change plans when the source signature changes', async () => {
        const host = await setup(kind);
        await host.service.saveScanPlan(null, null, host.input([host.a], { trigger: 'interval' }));
        await host.service.saveScanPlan(null, null, host.input([host.b], { trigger: 'changes' }));
        await host.service.scanOnce(); expect((await host.service.snapshot()).scans.runs).toHaveLength(2);
        host.advance(600000); await host.service.scanOnce();
        expect((await host.service.snapshot()).scans.runs).toHaveLength(2); expect(host.extractor.run).toHaveBeenCalledTimes(2);
        host.texts.set('b', 'Beta changed preference'); host.advance(60000); await host.service.scanOnce();
        expect((await host.service.snapshot()).scans.runs).toHaveLength(3); expect(host.extractor.run).toHaveBeenCalledTimes(3);
    });
    it('reconciles deletion while analysis is paused and deletes plans without deleting generated memories', async () => {
        const host = await setup(kind), id = await host.service.saveScanPlan(null, null, host.input([host.a]));
        await host.service.waitScanRun(await host.service.runScanPlan(id));
        const candidate = (await host.service.snapshot()).memories[0]; await host.service.review(candidate.id, candidate.revision, 'confirm');
        const check = await host.service.saveScanPlan(null, null, host.input([host.a], { mode: 'reconcile', trigger: 'interval', name: 'Check only' }));
        await host.pause(true); host.texts.delete('a'); await host.service.scanOnce();
        let snapshot = await host.service.snapshot(); expect(snapshot.sources.find(source => source.id === host.a)!.data.status).toBe('deleted');
        expect(snapshot.scans.runs.find(run => run.data.planId === check)!.data.state).toBe('succeeded');
        expect(snapshot.memories.find(memory => memory.id === candidate.id)!.supported).toBe(false);
        await host.service.removeScanPlan(id, snapshot.scans.plans.find(plan => plan.id === id)!.revision);
        snapshot = await host.service.snapshot(); expect(snapshot.memories).toHaveLength(2);
        expect(snapshot.scans.plans.map(plan => plan.id)).toEqual([check]);
    });
    it('settles known usage on truncation once without advancing extraction progress', async () => {
        const host = await setup(kind);
        const error = new TwinDiagnosticError('TWIN_EXTRACTION_TRUNCATED', { message: 'Output limit reached' }, 1234);
        vi.mocked(host.extractor.run).mockRejectedValueOnce(error);
        const planId = await host.service.saveScanPlan(null, null, host.input([host.a]));
        const runId = await host.service.runScanPlan(planId); await host.service.scanOnce();
        const snapshot = await host.service.snapshot(), job = snapshot.jobs[0];
        expect(job.data).toMatchObject({ state: 'failed', actualTokens: 1234, reservedTokens: 0 });
        expect(snapshot.settings.data).toMatchObject({ spentTokens: 1234, reservedTokens: 0 });
        expect(snapshot.scans.runs.find(run => run.id === runId)!.data).toMatchObject({ spentTokens: 1234, reservedTokens: 0 });
        expect(snapshot.sources.find(source => source.id === host.a)!.data.offset).toBe(0);
        const records = new TwinRecords(await SeqTwinStore.open(host.fs, 'personal', 'admin'));
        await settleFailedJob(records, job.id, error, error.message);
        expect((await host.service.snapshot()).settings.data.spentTokens).toBe(1234);
    });
    it('keeps model failure details separate from budget reservations', async () => {
        const host = await setup(kind);
        vi.mocked(host.extractor.run).mockRejectedValueOnce(new TwinDiagnosticError('TWIN_EXTRACTION_FAILED', { code: 'HTTP_400', message: 'Unsupported response_format' }));
        const planId = await host.service.saveScanPlan(null, null, host.input([host.a]));
        const runId = await host.service.runScanPlan(planId); await host.service.scanOnce();
        const snapshot = await host.service.snapshot(), run = snapshot.scans.runs.find(run => run.id === runId)!;
        expect(run.data).toMatchObject({ state: 'failed', error: 'TWIN_EXTRACTION_FAILED', errorDetail: 'HTTP_400: Unsupported response_format' });
        expect(snapshot.jobs[0].data.finishedAt).toBeGreaterThanOrEqual(snapshot.jobs[0].data.createdAt!);
        expect(snapshot.jobs[0].data).toMatchObject({ state: 'failed', error: 'TWIN_EXTRACTION_FAILED', errorDetail: run.data.errorDetail });
        expect(snapshot.settings.data.reservedTokens).toBeGreaterThan(0);
        expect(snapshot.settings.data.spentTokens).toBe(0);
    });
    it('renews a delayed heartbeat in the same generation but never revives a released lease', async () => {
        const host = await setup(kind);
        const records = new TwinRecords(await SeqTwinStore.open(host.fs, 'personal', 'admin'));
        let now = 1000;
        const store = new TwinScanStore(records, 'test', () => now, 100);
        const fence = (await store.acquire())!;
        now += 101; await store.renew(fence);
        expect((await store.lease())!.data).toMatchObject({ fence, until: now + 100 });
        await expect(store.fence(fence)).resolves.toMatchObject({ family: 'checkpoint', id: 'scan-worker' });
        await store.release();
        await expect(store.renew(fence)).rejects.toThrow('TWIN_SCAN_LEASE_LOST');
        await expect(store.fence(fence)).rejects.toThrow('TWIN_SCAN_LEASE_LOST');
    });
    it('rejects an expired owner after another host wins the lease', async () => {
        const host = await setup(kind);
        const records = new TwinRecords(await SeqTwinStore.open(host.fs, 'personal', 'admin'));
        let now = 1000;
        const first = new TwinScanStore(records, 'first', () => now, 100);
        const second = new TwinScanStore(records, 'second', () => now, 100);
        const fence = (await first.acquire())!;
        now += 101; expect(await second.acquire()).toBe(fence + 1);
        await expect(first.renew(fence)).rejects.toThrow('TWIN_SCAN_LEASE_LOST');
        await expect(first.fence(fence)).rejects.toThrow('TWIN_SCAN_LEASE_LOST');
        await first.release();
        expect((await second.lease())!.data.owner).toBe(second.owner);
        await second.release();
    });
    it('completes a slow extraction after a delayed heartbeat without changing its fence', async () => {
        const host = await setup(kind); let release!: () => void;
        const waiting = new Promise<void>(resolve => { release = resolve; }), original = host.extractor.run;
        vi.mocked(host.extractor.run).mockImplementationOnce(async (...args) => {
            await args[2]('slow-task'); await waiting; return original(...args);
        });
        const planId = await host.service.saveScanPlan(null, null, host.input([host.a]));
        const runId = await host.service.runScanPlan(planId);
        await vi.waitFor(async () => expect((await host.service.snapshot()).jobs[0]?.data.state).toBe('running'));
        const before = (await host.service.snapshot()).scans.runs.find(run => run.id === runId)!;
        host.advance(101); release();
        await host.service.scanOnce();
        const after = await host.service.snapshot(), run = after.scans.runs.find(run => run.id === runId)!;
        expect(run.data.state).toBe('succeeded');
        expect(run.data.fence).toBe(before.data.fence);
        expect(after.memories).toHaveLength(2);
        expect(after.scans.worker.error).toBe('');
    });
    it('uses the shared host fence, recovers an interrupted run and rejects the old host result', async () => {
        const host = await setup(kind); let release!: () => void;
        const waiting = new Promise<void>(resolve => { release = resolve; }), original = host.extractor.run;
        vi.mocked(host.extractor.run).mockImplementationOnce(async (...args) => { await args[2]('slow-task'); await waiting; return original(...args); });
        const planId = await host.service.saveScanPlan(null, null, host.input([host.a]));
        await host.service.runScanPlan(planId);
        await vi.waitFor(async () => expect((await host.service.snapshot()).jobs[0]?.data.state).toBe('running'));
        const other = host.reopen(); await other.scanOnce(); expect(host.extractor.run).toHaveBeenCalledTimes(1);
        host.advance(101); await other.scanOnce();
        expect((await other.snapshot()).scans.runs[0].data.state).toBe('interrupted');
        release(); await host.service.scanOnce();
        expect((await other.snapshot()).memories).toHaveLength(0);
        expect((await other.snapshot()).settings.data.reservedTokens).toBeGreaterThan(0);
    });
    it('persists queued work across reopen, requires source grants and rejects stale plan edits', async () => {
        const host = await setup(kind);
        await expect(host.service.saveScanPlan(null, null, host.input(['missing']))).rejects.toThrow('SOURCE_DENIED');
        const id = await host.service.saveScanPlan(null, null, host.input([host.a]));
        const revision = (await host.service.snapshot()).scans.plans[0].revision;
        await host.service.saveScanPlan(id, revision, host.input([host.a], { name: 'Changed' }));
        await expect(host.service.saveScanPlan(id, revision, host.input([host.a]))).rejects.toThrow('REVIEW_CONFLICT');
        await host.pause(true); const run = await host.service.runScanPlan(id); await host.service.scanOnce();
        await host.service.dispose(); const other = host.reopen();
        await other.configure({ paused: false }, (await other.snapshot()).settings.revision);
        await other.waitScanRun(run); expect((await other.snapshot()).scans.runs[0].data.state).toBe('succeeded');
    });
});

it.each(['memory', 'indexeddb'] as const)('persists event receipts and queues one follow-up for new events during a run on %s', async kind => {
    const host = await setup(kind);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const collect = vi.fn(async () => {await gate;});
    host.service.setCollector({collect, cancelCollection: async () => {release();}});
    const id = await host.service.saveScanPlan(null, null, host.input([], {mode: 'collect', trigger: 'event', connectionId: '',
        collection: {target: {kind: 'flow', id: 'fixture', version: '1', digest: 'digest'}}}));
    await host.service.scanOnce(); expect(collect).not.toHaveBeenCalled();
    const [first, duplicate] = await Promise.all([host.service.triggerScanPlan(id, 'a'), host.service.triggerScanPlan(id, 'a')]);
    expect(duplicate).toBe(first);
    const pending = host.service.waitScanRun(first);
    try {
        await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(1));
        const [second, merged] = await Promise.all([host.service.triggerScanPlan(id, 'b'), host.service.triggerScanPlan(id, 'c')]);
        expect(second).not.toBe(first); expect(merged).toBe(second);
        expect(await host.service.triggerScanPlan(id, 'a')).toBe(first);
        release(); await pending; await host.service.waitScanRun(second);
        expect(collect).toHaveBeenCalledTimes(2); expect(host.extractor.run).not.toHaveBeenCalled();
        const reopened = host.reopen();
        expect(await reopened.triggerScanPlan(id, 'b')).toBe(second);
        expect((await reopened.snapshot()).scans.runs.filter(run => run.data.planId === id)).toHaveLength(2);
        await expect(reopened.triggerScanPlan(id, '')).rejects.toThrow('TWIN_EVENT_INVALID');
    } finally {release(); await pending;}
});
it.each(['memory', 'indexeddb'] as const)('quiesces at an extraction checkpoint and resumes the same scan without redoing committed chunks on %s', async kind => {
    const host = await setup(kind); let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;}), original = vi.mocked(host.extractor.run).getMockImplementation()!;
    vi.mocked(host.extractor.run).mockImplementationOnce(async (...args) => {await args[2]('safe-chunk'); await gate; return original(...args);});
    const plan = await host.service.saveScanPlan(null, null, host.input([host.a, host.b]));
    const runId = await host.service.runScanPlan(plan);
    await vi.waitFor(() => expect(host.extractor.run).toHaveBeenCalledOnce());
    let acknowledged = false;
    const stopping = host.service.quiesce().then(() => {acknowledged = true;});
    await Promise.resolve(); expect(acknowledged).toBe(false);
    release(); await stopping;
    expect(host.extractor.cancel).not.toHaveBeenCalled();
    const other = host.reopen(); await other.waitScanRun(runId);
    const run = (await other.snapshot()).scans.runs.find(row => row.id === runId)!;
    expect(run.data.state).toBe('succeeded'); expect(run.data.completedSourceIds).toEqual(expect.arrayContaining([host.a, host.b]));
    expect(host.extractor.run).toHaveBeenCalledTimes(2);
});

it('observes the stop flag between source checks instead of draining the entire source list', async () => {
    const host = await setup('memory'), read = host.reader.read;
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => {entered = resolve;}), gate = new Promise<void>(resolve => {release = resolve;});
    const clock = Date.now, date = vi.spyOn(Date, 'now').mockImplementation(() => clock() + 60000);
    const calls = vi.spyOn(host.reader, 'read').mockImplementationOnce(async spec => {entered(); await gate; return read(spec);});
    try {
        const scanning = host.service.scanOnce(); await started;
        const stopping = host.service.quiesce(); await Promise.resolve(); release();
        await stopping; await scanning;
        expect(calls).toHaveBeenCalledOnce(); expect(host.extractor.run).not.toHaveBeenCalled();
    } finally {release(); date.mockRestore(); calls.mockRestore();}
});

it.each(['memory', 'indexeddb'] as const)('resumes a prepared job with the same identity and reservation on %s', async kind => {
    const {requireActive} = await import('../src/analysis-lifecycle');
    const host = await setup(kind); let entered!: () => void, release!: () => void;
    const prepared = new Promise<void>(resolve => {entered = resolve;}), gate = new Promise<void>(resolve => {release = resolve;});
    const original = vi.mocked(host.extractor.run).getMockImplementation()!;
    vi.mocked(host.extractor.run).mockImplementationOnce(async (_job, _text, _attached, _progress, lifecycle) => {
        await lifecycle!.checkpoint('prepared'); entered(); await gate; requireActive(lifecycle!.active);
        return {candidates: [], tokens: 0};
    });
    const plan = await host.service.saveScanPlan(null, null, host.input([host.a]));
    const id = await host.service.runScanPlan(plan); await prepared;
    const stopping = host.service.quiesce(); release(); await stopping;
    const store = await SeqTwinStore.open(host.fs, 'personal', 'admin'), records = new TwinRecords(store);
    const before = (await records.list<import('../src/domain').TwinAnalysisJob>('job'))[0];
    expect(before.data).toMatchObject({state: 'queued', executionPhase: 'prepared'});
    expect((await records.get('scan-run', id))!.data).toMatchObject({state: 'queued'});
    expect(host.extractor.cancel).not.toHaveBeenCalled(); expect(host.extractor.cleanup).not.toHaveBeenCalled();
    vi.mocked(host.extractor.run).mockImplementation(original);
    const other = host.reopen(); await other.waitScanRun(id);
    const jobs = await records.list<import('../src/domain').TwinAnalysisJob>('job');
    expect(jobs).toHaveLength(1); expect(jobs[0]).toMatchObject({id: before.id, data: {sessionId: before.data.sessionId, state: 'committed', reservedTokens: 0}});
    expect((await other.snapshot()).settings.data.spentTokens).toBe(2000);
});
it('defers terminal-job garbage collection until the next active host', async () => {
    const host = await setup('memory'); let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => {entered = resolve;}), gate = new Promise<void>(resolve => {release = resolve;});
    const original = vi.mocked(host.extractor.run).getMockImplementation()!;
    vi.mocked(host.extractor.run).mockImplementationOnce(async (...args) => {entered(); await gate; return original(...args);});
    const plan = await host.service.saveScanPlan(null, null, host.input([host.a]));
    const id = await host.service.runScanPlan(plan); await started;
    const stopping = host.service.quiesce(); release(); await stopping;
    expect(host.extractor.cleanup).not.toHaveBeenCalled();
    const other = host.reopen(); await other.waitScanRun(id);
    expect(host.extractor.cleanup).toHaveBeenCalledOnce(); expect(host.extractor.run).toHaveBeenCalledOnce();
    await other.scanOnce(); expect(host.extractor.cleanup).toHaveBeenCalledOnce();
});

it('keeps both daily slots aligned after late scans and a restart', async () => {
    const host = await setup('memory');
    const input = host.input([host.a], {trigger:'interval',intervalMinutes:720,anchorMinuteUtc:1320});
    const id = await host.service.saveScanPlan(null, null, input);
    const next = async (service:DigitalTwinService) => (await service.snapshot()).scans.schedules.find(row => row.planId === id)?.nextAt;
    expect(await next(host.service)).toBe(10 * 3600000);
    host.advance(10 * 3600000);
    await host.service.scanOnce();
    expect(await next(host.reopen())).toBe(22 * 3600000);
    await expect(host.service.saveScanPlan(null,null,{...input,anchorMinuteUtc:1440})).rejects.toThrow('TWIN_INVALID_SCAN_PLAN');
});

it('persists private cursors with public counts and fences a released collector', async () => {
    const {checkpointPort} = await import('../src/collection-checkpoint');
    const host = await setup('memory'), id = await host.service.saveScanPlan(null,null,host.input([host.a]));
    const runId = await host.service.runScanPlan(id);
    await host.service.scanOnce();
    const records = new TwinRecords(await SeqTwinStore.open(host.fs,'personal','admin'));
    const store = new TwinScanStore(records,'fixture',()=>1000000,100);
    const fence = (await store.acquire())!;
    const row = (await records.get<import('../src/scan-domain').TwinScanRun>('scan-run',runId))!;
    await records.save('scan-run',runId,{...row.data,state:'running',fence},row.revision);
    const port = (revision:string) => checkpointPort(store,runId,id,revision,async()=>{},()=>{});
    const bound = port(row.data.planRevision), progress = {version:1,complete:false,processed:1,total:50};
    await bound.saveCollectionCheckpoint!('cursor',progress);
    expect(await port(row.data.planRevision).readCollectionCheckpoint!()).toBe('cursor');
    expect(await port('changed').readCollectionCheckpoint!()).toBeUndefined();
    const saved = await records.get('scan-run',runId);
    expect(saved?.data).toMatchObject({collectionProgress:progress});
    expect(JSON.stringify(saved)).not.toContain('cursor');
    await store.release();
    await expect(bound.saveCollectionCheckpoint!('stale',progress)).rejects.toThrow('TWIN_SCAN_LEASE_LOST');
});

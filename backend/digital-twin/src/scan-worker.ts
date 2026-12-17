import {TwinSafePoint, TwinResultPending} from './analysis-lifecycle';
import { diagnosticDetail } from './diagnostics';
import type {ArchivePermit} from './execution-archive';
import type { TwinSourceIndex } from './source-index';
import { sha256HexSync } from '@nestos/llm-context';
import type { TwinAnalysisJob, TwinSettings, TwinSourceData } from './domain';
import type { TwinAnalysis } from './analysis';
import { nextScan, type TwinScanPlan, type TwinScanRun, type TwinScanScope, isStandaloneCollection, scanError, SCAN_TERMINAL } from './scan-domain';
import { TwinScanStore, conflict, type ScanSchedule } from './scan-store';
import { TwinScanPlans, scheduleId } from './scan-plans';
import { TwinSources } from './sources';
import {write, type TwinDataRecord} from './records';

export interface TwinCollectionRunner {
    collect(run: TwinDataRecord<TwinScanRun>, attached: (taskId: string) => Promise<void>, signal?: AbortSignal): Promise<import('@nestos/app-contracts').TwinCollectionProgress | void>;
    cancel(run: TwinDataRecord<TwinScanRun>): Promise<void>;
    archive?(run: TwinDataRecord<TwinScanRun>, active: ArchivePermit): Promise<boolean>;
}
/** One online host coordinates scans; extraction still runs as native durable tasks. */
export class TwinScanWorker {
    private pumping?: Promise<void>;
    private stopped = false;
    private safeStopping = false;
    private quiescing?: Promise<void>;
    private stage = 'idle';
    private readonly collectionStop = new AbortController();
    private error = '';
    private renewing?: Promise<void>;
    constructor(private readonly store: TwinScanStore, private readonly plans: TwinScanPlans,
        private readonly sources: TwinSources, private readonly analysis: TwinAnalysis, private readonly changed: () => void, private readonly index?: TwinSourceIndex, private readonly maintenance: () => Promise<void> = async () => {}, private readonly collection?: TwinCollectionRunner) {}
    status() { return { host: this.store.host, online: !this.stopped, error: this.error }; }
    pump(): Promise<void> {
        if (this.stopped) return Promise.resolve();
        return this.pumping ??= this.execute().catch(error => { this.error = scanError(error); this.changed(); })
            .finally(() => { this.pumping = undefined; });
    }
    quiesce(): Promise<void> {
        this.stopped = this.safeStopping = true;
        this.collectionStop.abort(new TwinSafePoint());
        return this.quiescing ??= (async () => {
            const started = Date.now();
            const report = (result: string) => console.info('[ScannerShutdown]', JSON.stringify({operation: 'scanner.quiesce', workerId: this.store.owner, stage: this.stage, result, durationMs: Date.now() - started}));
            report('started'); const timer = setInterval(() => report('waiting'), 5000);
            try {await this.pumping; await this.store.release(); report('success');} finally {clearInterval(timer);}
        })();
    }
    async dispose(): Promise<void> {
        if (this.safeStopping) return this.quiesce();
        this.stopped = true;
        for (const job of await this.store.records.list<TwinAnalysisJob>('job')) {
            if (job.data.scanScope && ['queued', 'running'].includes(job.data.state)) {
                const run = await this.store.records.get<TwinScanRun>('scan-run', job.data.scanScope.runId);
                if (run?.data.owner === this.store.owner) await this.analysis.cancel(job.id);
            }
        }
        for (const run of await this.store.active()) if (run.data.collection && run.data.owner === this.store.owner) await this.collection?.cancel(run);
        await this.pumping;
        await this.store.release();
    }
    async cancel(id: string): Promise<void> {
        const run = await this.store.records.get<TwinScanRun>('scan-run', id);
        await this.store.finish(id, 'cancelled'); this.changed();
        if (run?.data.collection) await this.collection?.cancel(run);
        for (const job of await this.store.records.list<TwinAnalysisJob>('job')) {
            if (job.data.scanScope?.runId === id && ['queued', 'running'].includes(job.data.state)) await this.analysis.cancel(job.id);
        }
    }
    private async execute(): Promise<void> {
        const fence = await this.store.acquire();
        if (fence === null) return;
        this.error = '';
        const heartbeat = setInterval(() => { this.renewing ??= this.heartbeat(fence).finally(() => { this.renewing = undefined; }); }, Math.max(1000, this.store.leaseMs / 3));
        try {
            if (!await this.prepare(fence)) return;
            while (!this.stopped) {
                const settings = await this.store.records.get<TwinSettings>('settings', 'pot');
                const run = (await this.store.active()).find(item => item.data.state === 'queued' && (!settings?.data.paused || item.data.mode === 'reconcile'));
                if (!run) break;
                await this.run(run, fence);
            }
        } finally { clearInterval(heartbeat); await this.step('lease.heartbeat', async () => {await this.renewing;}); await this.step('lease.release', () => this.store.release()); this.changed(); }
    }
    private async prepare(fence: number): Promise<boolean> {
        if (this.stopped) return false;
        await this.step('recovery', () => this.recover(fence)); if (this.stopped) return false;
        await this.step('collection.archive', () => this.recoverCollectionArchives(fence)); if (this.stopped) return false;
        await this.step('maintenance', () => this.maintenance()); if (this.stopped) return false;
        const plans = await this.step('bindings', () => this.plans.refreshBindings(() => !this.stopped));
        for (const plan of plans) {
            if (this.stopped) return false;
            for (const run of await this.store.active()) if (run.data.planId === plan.id && run.data.planRevision !== plan.revision) await this.cancel(run.id);
        }
        if (this.stopped) return false;
        const discovery = await this.step('discovery-due', () => this.discoveryScope()); if (this.stopped) return false;
        if (discovery) await this.step('discovery', async () => {await this.index?.sync();});
        if (this.stopped) return false;
        await this.step('sources', () => this.sources.reconcile(false, () => !this.stopped)); if (this.stopped) return false;
        await this.step('schedule', () => this.schedule(fence, discovery)); return !this.stopped;
    }
    private async step<T>(stage: string, work: () => Promise<T>): Promise<T> {
        const previous = this.stage; this.stage = stage;
        try {return await work();} finally {this.stage = previous;}
    }
    private async recoverCollectionArchives(fence: number): Promise<void> {
        if (!this.collection?.archive) return;
        for (const id of await this.store.pendingCollectionArchives(fence)) {
            if (this.stopped) return;
            await this.archiveCollection(id, fence);
        }
    }
    private async archiveCollection(id: string, fence: number): Promise<void> {
        if (this.stopped || !this.collection?.archive) return;
        const started = Date.now(), operation = 'scanner.collection.archive';
        const log = (result: string, code?: string) => console.info('[DigitalTwin]', {operation, operationId: id, stage: 'archive', result, code, durationMs: Date.now() - started});
        try {
            const run = await this.store.records.get<TwinScanRun>('scan-run', id);
            if (run && !SCAN_TERMINAL.includes(run.data.state)) return;
            if (run?.data.collection && !await this.collection.archive(run, async () => {
                if (this.stopped) return false;
                await this.store.fence(fence);
                return !this.stopped;
            })) {log('deferred', 'TWIN_ARCHIVE_PENDING'); return;}
            await this.store.confirmCollectionArchive(id, fence);
            log('success');
        } catch (error) {log('failure', scanError(error) === 'TWIN_SCAN_FAILED' ? 'TWIN_ARCHIVE_FAILED' : scanError(error));}
    }
    /** A later rule revision cannot consume an empty result from an earlier discovery pass. */
    private async discoveryScope(): Promise<ReadonlyMap<string, string> | undefined> {
        const plans = await this.store.records.list<TwinScanPlan>('scan-plan');
        const revisions = new Map(plans.filter(({data}) => data.rules && data.mode !== 'collect'
            && data.enabled && ['interval', 'changes'].includes(data.trigger)).map(plan => [plan.id, plan.revision]));
        if ((await this.store.active()).some(run => run.data.rules && run.data.state === 'queued')) return revisions;
        for (const id of revisions.keys()) {
            if (((await this.plans.schedule(id))?.data.nextAt ?? 0) <= this.store.now()) return revisions;
        }
    }
    private async heartbeat(fence: number): Promise<void> {
        try { await this.store.renew(fence); }
        catch (error) { this.error = scanError(error); }
    }
    private async recover(fence: number): Promise<void> {
        for (const run of await this.store.active()) {
            if (run.data.state === 'running' && (run.data.owner !== this.store.owner || run.data.fence !== fence)) {
                if (await this.restoreSafeRun(run, fence)) continue;
                if (run.data.collection) await this.collection?.cancel(run);
                await this.store.finish(run.id, 'interrupted', 'TWIN_SCAN_INTERRUPTED', fence);
                for (const job of await this.store.records.list<TwinAnalysisJob>('job')) {
                    if (job.data.scanScope?.runId === run.id && ['queued', 'running'].includes(job.data.state)) {
                        try { await this.analysis.cancel(job.id); } catch (error) { this.error = scanError(error); }
                    }
                }
                this.changed();
            }
        }
    }
    private async restoreSafeRun(run: TwinDataRecord<TwinScanRun>, fence: number): Promise<boolean> {
        if (run.data.collection) {
            await this.store.records.save('scan-run', run.id, {...run.data, state: 'queued', owner: '', error: ''}, run.revision, [await this.store.fence(fence)]);
            this.changed(); return true;
        }
        const jobs = (await this.store.records.list<TwinAnalysisJob>('job')).filter(job => job.data.scanScope?.runId === run.id);
        const safe = ['prepared', 'submitted', 'result-ready'];
        if (!jobs.length || jobs.some(job => job.data.state !== 'committed' &&
            (!['queued', 'running'].includes(job.data.state) || !safe.includes(job.data.executionPhase ?? '')))) return false;
        await this.store.records.save('scan-run', run.id, {...run.data, state: 'queued', owner: '', error: ''}, run.revision,
            [await this.store.fence(fence), ...jobs.map(job => ({family: 'job' as const, id: job.id, expectedRevision: job.revision}))]);
        this.changed(); return true;
    }
    private async schedule(fence: number, discovered?: ReadonlyMap<string, string>): Promise<void> {
        for (const plan of await this.store.records.list<TwinScanPlan>('scan-plan')) {
            if (this.stopped) return;
            if (!eligibleForSchedule(plan, discovered)) continue;
            const schedule = await this.plans.schedule(plan.id);
            if (schedule && schedule.data.nextAt > this.store.now()) continue;
            try {await this.schedulePlan(plan, schedule, fence);}
            catch (error) {if (!conflict(error)) this.error = scanError(error);}
        }
    }
    private async schedulePlan(plan: TwinDataRecord<TwinScanPlan>, schedule: TwinDataRecord<ScanSchedule> | null, fence: number) {
        const sources = await this.plans.selected(plan.data);
        const signature = sha256HexSync(JSON.stringify(sources.map(source => source ?
            [source.id, source.data.hash, source.data.incarnation, source.data.enabled, source.data.status] : null)));
        const pending = await this.hasPendingWork(plan, sources, fence);
        if (pending && (plan.data.collection || plan.data.trigger === 'interval' || schedule?.data.signature !== signature)) {
            await this.plans.enqueue(plan.id, plan.data.trigger, signature, plan.revision);
            return;
        }
        await this.store.records.save('checkpoint', scheduleId(plan.id), {
            planRevision: plan.revision, signature: schedule?.data.signature ?? '', ...schedule?.data,
            nextAt: nextScan(plan.data, this.store.now()),
        }, schedule?.revision ?? null, [{family: 'scan-plan', id: plan.id, expectedRevision: plan.revision}]);
    }
    private async hasPendingWork(plan: TwinDataRecord<TwinScanPlan>, sources: TwinDataRecord<TwinSourceData>[], fence: number): Promise<boolean> {
        const started = Date.now();
        if (plan.data.collection || plan.data.mode === 'reconcile') return true;
        const scope: TwinScanScope = {runId: '', planId: plan.id, planRevision: plan.revision, sourceId: '', fence,
            kinds: plan.data.kinds, focus: plan.data.focus, executor: plan.data.executor, maxOutputTokens: plan.data.maxOutputTokens};
        for (const source of sources) if (!(await this.analysis.progress(source, scope)).complete) return true;
        console.info('[DigitalTwin]', {operation: 'scanner.schedule', operationId: plan.id, planId: plan.id, stage: 'check-progress', result: 'skipped',
            code: sources.length ? 'SOURCES_UNCHANGED' : 'NO_MATCHING_SOURCES', sourceCount: sources.length, durationMs: Date.now() - started});
        return false;
    }
    private async run(record: TwinDataRecord<TwinScanRun>, fence: number): Promise<void> {
        try {
            await this.store.records.save('scan-run', record.id, { ...record.data, state: 'running', owner: this.store.owner,
                fence, startedAt: record.data.startedAt ?? this.store.now() }, record.revision, [await this.store.fence(fence)]);
            this.changed();
            if (record.data.collection) await this.step('collection', () => this.collectSources(record.id, fence));
            if (record.data.mode !== 'collect') await this.scanSources(record.id, { runId: record.id, planId: record.data.planId,
                planRevision: record.data.planRevision, sourceId: '', fence, kinds: record.data.kinds, focus: record.data.focus, executor: record.data.executor, maxOutputTokens: record.data.maxOutputTokens });
            if (this.safeStopping) {await this.checkpoint(record.id, fence); return;}
            await this.store.finish(record.id, this.stopped ? 'interrupted' : 'succeeded', this.stopped ? 'TWIN_SCAN_INTERRUPTED' : '', fence);
        } catch (error) {
            if (scanError(error) === 'TWIN_SCAN_LEASE_LOST') throw error;
            if (error instanceof TwinResultPending) {await this.checkpoint(record.id, fence); throw error;}
            if (this.safeStopping && (error instanceof TwinSafePoint || scanError(error) === 'TWIN_SCAN_CANCELLED')) {await this.checkpoint(record.id, fence); return;}
            const code = scanError(error), paused = /BUDGET_EXHAUSTED|ANALYSIS_PAUSED/.test(code);
            const interrupted = this.stopped && !this.safeStopping;
            await this.store.finish(record.id, interrupted ? 'interrupted' : paused ? 'paused' : 'failed', interrupted ? 'TWIN_SCAN_INTERRUPTED' : code, fence, diagnosticDetail(error));
        }
        if (record.data.collection) await this.archiveCollection(record.id, fence);
        this.changed();
    }
    private async checkpoint(id: string, fence: number): Promise<void> {
        const current = await this.store.records.get<TwinScanRun>('scan-run', id);
        if (current?.data.state === 'running') await this.store.records.save('scan-run', id,
            {...current.data, state: 'queued', owner: '', error: ''}, current.revision, [await this.store.fence(fence)]);
        this.changed();
    }
    private async collectSources(id: string, fence: number): Promise<void> {
        const run = (await this.store.records.get<TwinScanRun>('scan-run', id))!;
        if (!this.collection) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
        const progress = await this.collection.collect(run, async taskId => {
            const latest = (await this.store.records.get<TwinScanRun>('scan-run', id))!;
            if (latest.data.state !== 'running') throw new Error('TWIN_SCAN_CANCELLED');
            const saved = await this.store.records.get<{taskId: string}>('checkpoint', 'collection-task:' + id);
            if (saved) {if (saved.data.taskId !== taskId) throw new Error('TWIN_COLLECTION_TASK_CHANGED'); return;}
            await this.store.records.save('checkpoint', 'collection-task:' + id, {taskId}, null, [await this.store.fence(fence)]);
        }, this.collectionStop.signal);
        await this.store.fence(fence);
        if (run.data.mode !== 'collect' && !this.stopped) {await this.index?.sync(); await this.sources.reconcile(false, () => !this.stopped);}
        const latest = (await this.store.records.get<TwinScanRun>('scan-run', id))!;
        if (latest.data.state !== 'running') throw new Error('TWIN_SCAN_CANCELLED');
        if (isStandaloneCollection(id, latest.data)) {
            if (progress) await this.store.records.save('scan-run', id, {...latest.data, collectionProgress: progress},
                latest.revision, [await this.store.fence(fence)]);
            return;
        }
        const plan = await this.store.records.get<TwinScanPlan>('scan-plan', latest.data.planId);
        if (!plan?.data.enabled || plan.revision !== latest.data.planRevision) throw new Error('TWIN_SCAN_PLAN_STALE');
        const selected = this.stopped ? latest.data.sourceIds : (await this.plans.selected(plan.data)).map(source => source.id);
        const writes = [write('scan-run', id, {...latest.data, ...(progress ? {collectionProgress: progress} : {}), sourceIds: selected}, latest.revision)];
        if (progress?.complete === false && plan.data.trigger === 'interval') {
            const schedule = await this.plans.schedule(plan.id);
            if (schedule) writes.push(write('checkpoint', schedule.id, {...schedule.data, nextAt: Math.min(schedule.data.nextAt, Math.max(this.store.now() + 15000, progress.nextAt ?? 0))}, schedule.revision));
        }
        await this.store.commit(writes, [await this.store.fence(fence), {family: 'scan-plan', id: plan.id, expectedRevision: plan.revision}]);
    }
    private async scanSources(id: string, scope: TwinScanScope): Promise<void> {
        const run = (await this.store.records.get<TwinScanRun>('scan-run', id))!;
        if (scope.planId) {
            const plan = await this.store.records.get<TwinScanPlan>('scan-plan', scope.planId);
            if (!plan?.data.enabled || plan.revision !== scope.planRevision) throw new Error('TWIN_SCAN_PLAN_STALE');
        }
        if (await this.sources.fingerprint(run.data.connectionId) !== run.data.connectionFingerprint) throw new Error('TWIN_CONNECTION_CHANGED');
        if (!run.data.rules) await this.plans.boundSources(run.data.sourceIds, run.data.connectionId, run.data.connectionFingerprint);
        for (const sourceId of run.data.sourceIds) {
            if (this.stopped) return;
            const selected = await this.store.records.get<TwinSourceData>('source', sourceId);
            if (run.data.rules && (!selected?.data.enabled || selected.data.status !== 'available')) continue;
            await this.scanSource(sourceId, scope, run.data.mode, run.data.singleBatch);
            const latest = (await this.store.records.get<TwinScanRun>('scan-run', id))!;
            if (latest.data.state !== 'running') throw new Error('TWIN_SCAN_CANCELLED');
            const source = await this.store.records.get<TwinSourceData>('source', sourceId);
            const complete = run.data.mode === 'reconcile' || (source && (await this.analysis.progress(source, scope)).complete);
            if (complete) await this.store.records.save('scan-run', id, { ...latest.data,
                completedSourceIds: [...new Set([...latest.data.completedSourceIds, sourceId])] }, latest.revision, [await this.store.fence(scope.fence)]);
            this.changed();
        }
    }
    private async scanSource(id: string, scope: TwinScanScope, mode: TwinScanRun['mode'], singleBatch: boolean): Promise<void> {
        scope = { ...scope, sourceId: id };
        if (mode === 'reconcile') { await this.sources.checkOne(id); return; }
        for (;;) {
            const run = await this.store.records.get<TwinScanRun>('scan-run', scope.runId);
            if (this.stopped || run?.data.state !== 'running') throw new Error('TWIN_SCAN_CANCELLED');
            await this.store.fence(scope.fence);
            const { source } = await this.sources.readCurrent(id);
            if ((await this.analysis.progress(source, scope)).complete) return;
            if (this.stopped) throw new Error('TWIN_SCAN_CANCELLED');
            await this.step('analysis.batch', () => this.analysis.run(id, scope, () => !this.stopped));
            if (singleBatch) return;
        }
    }
}

function eligibleForSchedule(plan: TwinDataRecord<TwinScanPlan>, discovered?: ReadonlyMap<string, string>): boolean {
    if (!plan.data.enabled || ['manual', 'event'].includes(plan.data.trigger)) return false;
    return !plan.data.rules || plan.data.mode === 'collect' || discovered?.get(plan.id) === plan.revision;
}

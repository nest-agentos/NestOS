import {extractionStep, requireActive, TwinSafePoint, TwinResultPending, type TwinExtractionLifecycle} from './analysis-lifecycle';
import {meterPeriod, reserveMeter, settleMeter} from './metering';
import { TWIN_EXTRACTION_OUTPUT_ESTIMATE, TWIN_EXTRACTION_PROMPT_RESERVE } from './extraction-estimates';
import { settleFailedJob } from './failure-accounting';
import { diagnosticDetail, traceAnalysis, TwinDiagnosticError } from './diagnostics';
import { userIdentity, identityKey } from './identity';
import { extractionEnd } from './chunking';
import { randomUUID } from '@nestos/common';
import { sha256HexSync } from '@nestos/llm-context';
import { memoryData, TWIN_KINDS, type TwinAnalysisJob, type TwinSettings, type TwinSourceData } from './domain';
import type { TwinExtractionPort } from './extraction';
import { TwinRecords, write, type TwinDataRecord } from './records';
import { TwinSources } from './sources';
import type { TwinScanCheckpoint, TwinScanGuardPort, TwinScanScope, TwinScanPlan, TwinScanRun } from './scan-domain';
import { retry } from './scan-store';
import { readProgress } from './read-progress';

type CleanupJob = TwinAnalysisJob & {sessionsArchived?: boolean};
const needsCleanup = (job: CleanupJob) => !job.cleaned || Boolean(job.executor && !job.sessionsArchived);

export class TwinAnalysis {
    private running = new Map<string, Promise<void>>();
    constructor(private readonly records: TwinRecords, private readonly sources: TwinSources, private readonly extractor: TwinExtractionPort,
        private readonly changed: () => void = () => {}, private readonly scanGuard?: TwinScanGuardPort,
        private readonly prepareJob?: (job: TwinAnalysisJob) => Promise<void>) {}

    async run(sourceId: string, scope?: TwinScanScope, active: () => boolean = () => true): Promise<void> {
        const existing = this.running.get(sourceId);
        if (existing) return existing;
        const run = this.execute(sourceId, scope, active).finally(() => { this.running.delete(sourceId); });
        this.running.set(sourceId, run);
        return run;
    }

    async cancel(jobId: string): Promise<void> {
        const job = await retry(async () => {
            const current = await this.records.get<TwinAnalysisJob>('job', jobId);
            if (!current || !['queued', 'running'].includes(current.data.state)) return null;
            await this.records.save('job', jobId, { ...current.data, state: 'cancelled', finishedAt: Date.now() }, current.revision);
            return current;
        });
        if (!job) return;
        await this.extractor.cancel(job.data);
        await retry(async () => {
            const latest = await this.records.get<TwinAnalysisJob>('job', jobId);
            if (latest && latest.data.state === 'cancelled' && !latest.data.cancelConfirmed) {
                await this.records.save('job', jobId, { ...latest.data, cancelConfirmed: true }, latest.revision);
            }
        });
    }

    async authorize(sessionId: string, connectionId: string): Promise<void> {
        if (!sessionId.startsWith('twin-analysis-')) throw new Error('TWIN_ANALYSIS_PERMISSION_DENIED');
        const id = sessionId.slice('twin-analysis-'.length);
        const job = await readProgress(() => this.records.get<TwinAnalysisJob>('job', id),
            { sessionId, connectionId }, '', 'authorization_retry');
        if (!job || job.data.sessionId !== sessionId || !['queued', 'running'].includes(job.data.state)
            || job.data.connectionId !== connectionId) throw new Error('TWIN_ANALYSIS_PERMISSION_DENIED');
        if (!job.data.scanScope) throw new Error('TWIN_SCAN_LEGACY_JOB_REQUIRES_REVIEW');
        if (job.data.scanScope.sourceId !== job.data.sourceId) throw new Error('TWIN_SCAN_SOURCE_DENIED');
        if (job.data.scanScope) await this.guard(job.data.scanScope);
        const settings = await this.records.get<TwinSettings>('settings', 'pot');
        if (settings && identityKey(settings.data) !== identityKey(job.data)) throw new Error('TWIN_ANALYSIS_PERMISSION_STALE');
        if (settings?.data.paused) throw new Error('TWIN_ANALYSIS_PAUSED');
        const { source } = await this.sources.readCurrent(job.data.sourceId);
        if (source.revision !== job.data.sourceRevision || source.data.hash !== job.data.sourceHash || source.data.connectionId !== connectionId
            || (await this.records.store.inspect()).forgetEpoch !== job.data.epoch) throw new Error('TWIN_ANALYSIS_PERMISSION_STALE');
    }

    async recoverCleanup(active: () => boolean = () => true): Promise<void> {
        if (!active()) return;
        for (const job of await this.records.list<CleanupJob>('job')) {
            if (!active()) return;
            if (needsCleanup(job.data) && !this.running.has(job.data.sourceId) && ['committed', 'failed', 'cancelled'].includes(job.data.state)) {
                if (job.data.state === 'cancelled' && !job.data.cancelConfirmed) await this.extractor.cancel(job.data);
                await this.cleanup(job, active);
            }
        }
    }

    private async cleanup(job: TwinDataRecord<CleanupJob>, active: () => boolean = () => true): Promise<void> {
        if (!active()) {traceAnalysis(job.data, 'cleanup.deferred', {jobId: job.id}); return;}
        try {
            const complete = await extractionStep(job.data, 'cleanup', () => this.extractor.cleanup(job.data, active));
            if (complete === false) {traceAnalysis(job.data, 'cleanup.deferred', {jobId: job.id}); return;}
            await this.records.save('job', job.id, { ...job.data, cleaned: true, cancelConfirmed: job.data.state === 'cancelled', cleanupError: '',
                ...(job.data.executor ? {sessionsArchived: true} : {}) }, job.revision);
        } catch (error) {
            const current = await this.records.get<CleanupJob>('job', job.id);
            if (current && needsCleanup(current.data)) await this.records.save('job', job.id, { ...current.data,
                cleanupError: safeError(error, 'TWIN_CLEANUP_FAILED') }, current.revision);
        }
    }

    async progress(source: TwinDataRecord<TwinSourceData>, scope?: TwinScanScope) {
        const identity = userIdentity((await this.records.get<TwinSettings>('settings', 'pot'))!.data);
        const checkpointId = scope && (identity.userName || identity.userAliases?.length || scope.focus || scope.executor || scope.kinds.length !== TWIN_KINDS.length) ? sha256HexSync(JSON.stringify([
            source.id, source.data.incarnation, source.data.hash, source.data.connectionFingerprint, scope.kinds, ...(scope.executor ? [scope.executor] : []), ...(identity.userName || identity.userAliases?.length ? [identityKey(identity)] : []), ...(scope.focus ? [scope.focus] : [])])) : '';
        const checkpoint = checkpointId ? await this.records.get<TwinScanCheckpoint>('scan-checkpoint', checkpointId) : null;
        return { checkpointId, checkpointRevision: checkpoint?.revision ?? null,
            offset: checkpointId ? checkpoint?.data.offset ?? 0 : source.data.offset,
            complete: checkpointId ? checkpoint?.data.complete ?? false : source.data.analyzedHash === source.data.hash };
    }

    private async execute(sourceId: string, scope: TwinScanScope | undefined, active: () => boolean): Promise<void> {
        requireActive(active);
        const { source, content } = await this.sources.readCurrent(sourceId);
        const progress = await this.progress(source, scope);
        if (progress.complete) return;
        if ((await this.records.list('memory')).length > 480) throw new Error('TWIN_MEMORY_LIMIT');
        const pending = (await this.records.list<TwinAnalysisJob>('job')).find(item => item.data.sourceId === sourceId
            && ['queued', 'running'].includes(item.data.state) && item.data.scanScope?.runId === scope?.runId);
        requireActive(active);
        let job = pending ?? await retry(() => this.reserve(source, content.text, scope, progress));
        const text = content.text.slice(job.data.start ?? Math.max(0, job.data.offset - 256), job.data.end);
        try {
            requireActive(active);
            if (pending) job = await this.resumeJob(pending, source, scope);
            await this.prepareJob?.(job.data);
            const result = await this.extractor.run(job.data, text, id => this.attach(job.id, id), progress => this.requestProgress(job.id, progress), this.lifecycle(job.id, active));
            traceAnalysis(job.data, 'committing', { jobId: job.id, candidates: result.candidates.length });
            await this.settleResult(job, source, result);
            traceAnalysis(job.data, 'committed', { jobId: job.id });
        } catch (error) {
            if (error instanceof TwinSafePoint || error instanceof TwinResultPending) {traceAnalysis(job.data, 'checkpoint', {jobId: job.id}); throw error;}
            await extractionStep(job.data, 'failure.settle', () => this.fail(job.id, error));
            throw error;
        } finally {
            const latest = await this.records.get<TwinAnalysisJob>('job', job.id);
            if (latest && ['committed', 'failed', 'cancelled'].includes(latest.data.state)) await this.cleanup(latest, active);
        }
    }

    private async settleResult(job: TwinDataRecord<TwinAnalysisJob>, source: TwinDataRecord<TwinSourceData>, result: Awaited<ReturnType<TwinExtractionPort['run']>>) {
        try {await extractionStep(job.data, 'result.commit', () => retry(() => this.commitResult(job.id, source, result)));}
        catch (error) {
            if (error instanceof Error && /^TWIN_[A-Z_]+$/.test(error.message)) throw new TwinDiagnosticError(error.message, error,
                result.usageKind === 'reported' ? result.tokens : undefined);
            throw new TwinResultPending(error);
        }
    }

    private lifecycle(id: string, active: () => boolean): TwinExtractionLifecycle {
        return {active, checkpoint: phase => retry(async () => {
            const job = await this.records.get<TwinAnalysisJob>('job', id);
            if (!job || !['queued', 'running'].includes(job.data.state)) throw new Error('TWIN_ANALYSIS_CANCELLED');
            const phases = ['prepared', 'submitted', 'dispatching', 'executing', 'result-ready'];
            if (phases.indexOf(job.data.executionPhase ?? '') < phases.indexOf(phase)) await this.records.save('job', id, {...job.data, executionPhase: phase}, job.revision);
        })};
    }
    private async resumeJob(job: TwinDataRecord<TwinAnalysisJob>, source: TwinDataRecord<TwinSourceData>, scope?: TwinScanScope) {
        const original = job.data;
        const refreshed = original.sourceRevision !== source.revision;
        if (original.sourceHash !== source.data.hash || original.connectionId !== source.data.connectionId || (refreshed && (
            !original.sourceIncarnation || original.sourceIncarnation !== source.data.incarnation
            || original.sourceConnectionFingerprint !== source.data.connectionFingerprint))) throw new Error('TWIN_ANALYSIS_PERMISSION_STALE');
        if (refreshed || (original.scanScope && scope && original.scanScope.fence !== scope.fence)) {
            const guard = await this.guard(scope);
            await this.records.save('job', job.id, {...original, sourceRevision: source.revision,
                ...(original.scanScope && scope ? {scanScope: {...original.scanScope, fence: scope.fence}} : {})}, job.revision,
                [...guard.conditions, {family: 'source', id: source.id, expectedRevision: source.revision}]);
            return (await this.records.get<TwinAnalysisJob>('job', job.id))!;
        }
        return job;
    }

    private async requestProgress(id: string, progress: import('./extraction-progress').TwinRequestProgress): Promise<void> {
        await retry(async () => {
            const job = await this.records.get<TwinAnalysisJob>('job', id);
            if (!job || !['queued', 'running'].includes(job.data.state)) return;
            await this.records.save('job', id, { ...job.data, ...progress }, job.revision);
        });
        this.changed();
    }

    private async reserve(source: TwinDataRecord<TwinSourceData>, text: string, scope: TwinScanScope | undefined,
        progress: Awaited<ReturnType<TwinAnalysis['progress']>>): Promise<TwinDataRecord<TwinAnalysisJob>> {
        const settings = await this.records.get<TwinSettings>('settings', 'pot');
        if (!settings || settings.data.paused) throw new Error('TWIN_ANALYSIS_PAUSED');
        const offset = progress.offset, end = extractionEnd(text, offset);
        const estimatedTokens = new TextEncoder().encode(text.slice(offset, end) + (scope?.focus ?? '') + identityKey(settings.data)).length + (scope?.maxOutputTokens ?? TWIN_EXTRACTION_OUTPUT_ESTIMATE) + TWIN_EXTRACTION_PROMPT_RESERVE;
        const run = scope?.executor ? (await this.records.get<TwinScanRun>('scan-run', scope.runId))!.data : null;
        const remaining = run?.runTokenLimit === undefined ? 50000 : Math.max(0, run.runTokenLimit - run.spentTokens - run.reservedTokens);
        const reservedTokens = scope?.executor ? Math.min(50000, remaining) : estimatedTokens;
        if (!settings.data.budgetUnlimited && settings.data.spentTokens + settings.data.reservedTokens + reservedTokens > settings.data.tokenLimit) throw new Error('TWIN_BUDGET_EXHAUSTED');
        const id = randomUUID(), epoch = (await this.records.store.inspect()).forgetEpoch;
        const guard = await this.guard(scope, { reserve: reservedTokens });
        const data: TwinAnalysisJob = { ...(scope?.maxOutputTokens !== undefined ? {maxOutputTokens: scope.maxOutputTokens} : {}), meterPeriod: meterPeriod(), ...(scope?.executor ? {executor: scope.executor} : {}), sourceId: source.id, sourceRevision: source.revision, sourceHash: source.data.hash, sourceIncarnation: source.data.incarnation, sourceConnectionFingerprint: source.data.connectionFingerprint,
            ...userIdentity(settings.data), offset, start: offset, end, connectionId: source.data.connectionId, sessionId: `twin-analysis-${id}`, taskId: '', epoch,
            reservedTokens, createdAt: Date.now(), state: 'queued', error: '', ...(scope ? { scanScope: scope } : {}),
            checkpointId: progress.checkpointId, checkpointRevision: progress.checkpointRevision };
        await this.records.store.commit({ operationId: id, expectedForgetEpoch: epoch,
            conditions: [{ family: 'source', id: source.id, expectedRevision: source.revision }, ...guard.conditions], writes: [
                ...await reserveMeter(this.records, id, data, settings.data.monthlyTokenLimit),
                write('job', id, data, null), write('settings', 'pot', { ...settings.data,
                reservedTokens: settings.data.reservedTokens + reservedTokens }, settings.revision), ...guard.writes] });
        traceAnalysis(data, 'queued', { jobId: id, sourceId: source.id, start: offset, end, reservedTokens });
        this.changed();
        return (await this.records.get<TwinAnalysisJob>('job', id))!;
    }

    private async attach(jobId: string, taskId: string): Promise<void> {
        const job = (await this.records.get<TwinAnalysisJob>('job', jobId))!;
        if (!['queued', 'running'].includes(job.data.state)) throw new Error('TWIN_ANALYSIS_CANCELLED');
        if (job.data.taskId === taskId && job.data.state === 'running') return;
        await this.records.save('job', jobId, { ...job.data, taskId, startedAt: job.data.startedAt ?? Date.now(), state: 'running' }, job.revision);
        this.changed();
    }

    private async commitResult(jobId: string, source: TwinDataRecord<TwinSourceData>, result: Awaited<ReturnType<TwinExtractionPort['run']>>) {
        const job = (await this.records.get<TwinAnalysisJob>('job', jobId))!, settings = (await this.records.get<TwinSettings>('settings', 'pot'))!;
        if (identityKey(settings.data) !== identityKey(job.data)) throw new Error('TWIN_ANALYSIS_PERMISSION_STALE');
        if (source.revision !== job.data.sourceRevision) throw new Error('TWIN_ANALYSIS_PERMISSION_STALE');
        if (job.data.state !== 'running') throw new Error('TWIN_ANALYSIS_CANCELLED');
        const guard = await this.guard(job.data.scanScope, { settle: { reserved: job.data.reservedTokens, spent: result.tokens } });
        const writes = await this.candidateWrites(job.data, source, result.candidates);
        const complete = job.data.end >= source.data.characters;
        writes.push(job.data.checkpointId ? write('scan-checkpoint', job.data.checkpointId,
            { sourceId: source.id, sourceHash: source.data.hash, incarnation: source.data.incarnation, offset: job.data.end, complete } satisfies TwinScanCheckpoint,
            job.data.checkpointRevision ?? null) : write('source', source.id, { ...source.data, offset: job.data.end,
            analyzedHash: complete ? source.data.hash : '' }, source.revision), write('job', jobId,
            { ...job.data, reservedTokens: 0, actualTokens: result.tokens, state: 'committed', finishedAt: Date.now(), addedMemories: writes.filter(item => item.family === 'memory').length }, job.revision), write('settings', 'pot', { ...settings.data,
                reservedTokens: settings.data.reservedTokens - job.data.reservedTokens,
                spentTokens: settings.data.spentTokens + result.tokens }, settings.revision), ...guard.writes,
            ...await settleMeter(this.records, jobId, job.data, result.tokens, result.usageKind));
        await this.records.store.commit({ operationId: `result-${jobId}`, expectedForgetEpoch: job.data.epoch, writes,
            conditions: [...guard.conditions, { family: 'source', id: source.id, expectedRevision: source.revision }] });
    }

    private async candidateWrites(job: TwinAnalysisJob, source: TwinDataRecord<TwinSourceData>, candidates: Awaited<ReturnType<TwinExtractionPort['run']>>['candidates']) {
        const plan = job.scanScope?.planId ? await this.records.get<TwinScanPlan>('scan-plan', job.scanScope.planId) : null;
        const autoConfirm = Boolean(plan?.data.autoConfirm);
        const rules = new Set((await this.records.list('suppression')).map(rule => rule.id));
        const existing = new Set((await this.records.list('memory')).map(memory => memory.id));
        return candidates.filter(candidate => (!job.scanScope || job.scanScope.kinds.includes(candidate.kind)) && !suppressionKeys(source, candidate).some(key => rules.has(key))).flatMap(candidate => {
            const id = sha256HexSync(JSON.stringify([source.id, source.data.incarnation, candidate.subject, candidate.kind, candidate.content, ...(candidate.relation ? [candidate.relation] : [])]));
            if (existing.has(id)) return [];
            existing.add(id);
            const evidenceId = `${id}-evidence`;
            return [write('memory', id, memoryData({ ...candidate, scanRunId: job.scanScope?.runId, state: autoConfirm && candidate.subject !== 'unknown' ? 'active' : 'candidate', independent: false,
                subjectId: subjectId(source, candidate.subject), entityScope: entityScope(source),
                projectId: source.data.resource && [source.data.resource.projectId, source.data.resource.projectName].includes(candidate.project) ? source.data.resource.projectId : undefined,
                sourceId: source.id, sourceHash: source.data.hash, sourceIncarnation: source.data.incarnation,
                evidenceIds: [evidenceId] }), null), write('evidence', evidenceId,
                    { kind: 'source', sourceId: source.id, hash: source.data.hash, incarnation: source.data.incarnation, quote: candidate.quote }, null)];
        });
    }

    private guard(scope?: TwinScanScope, charge?: import('./scan-domain').TwinScanCharge) {
        if (!scope) return Promise.resolve({ conditions: [], writes: [] });
        if (!this.scanGuard) throw new Error('TWIN_SCAN_PERMISSION_DENIED');
        return this.scanGuard(scope, charge);
    }

    private async fail(jobId: string, error: unknown): Promise<void> {
        const job = await this.records.get<TwinAnalysisJob>('job', jobId);
        if (!job || job.data.state === 'committed') return;
        await retry(() => settleFailedJob(this.records, jobId, error, safeError(error, 'TWIN_EXTRACTION_FAILED')));
        traceAnalysis(job.data, 'failed', { jobId, taskId: job.data.taskId, errorCode: safeError(error, 'TWIN_EXTRACTION_FAILED'), errorDetail: diagnosticDetail(error) || 'No failure message available' });
        // Unknown provider usage remains reserved. A failed call is never accounted as free.
    }
}

function safeError(error: unknown, fallback: string): string {
    return error instanceof Error && /^TWIN_[A-Z_]+$/.test(error.message) ? error.message : fallback;
}

function subjectId(source: TwinDataRecord<TwinSourceData>, subject: string): string {
    return subject === 'self' ? 'self' : `${entityScope(source)}:${subject}`;
}

function entityScope(source: TwinDataRecord<TwinSourceData>): string {
    return `source:${source.id}:${sha256HexSync(source.data.nativeIdentity)}`;
}

function suppressionKeys(source: TwinDataRecord<TwinSourceData>, candidate: import('./domain').TwinCandidate): string[] {
    const legacy = candidate.subject === 'self' ? 'self' : `source:${source.id}:${source.data.incarnation}:${candidate.subject}`;
    return [subjectId(source, candidate.subject), legacy].map(subject => sha256HexSync(JSON.stringify([subject, candidate.kind, candidate.content])));
}

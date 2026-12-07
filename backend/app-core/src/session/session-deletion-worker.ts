import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {SessionRepository} from '@nestos/llm-session';
import type {DiagnosticEvent, SessionDeletionAcceptance, SessionDeletionReceipt} from '@nestos/app-contracts/services';
import type {SessionLifecycleService} from './session-lifecycle';

const log = createModuleLogger('session-deletion');
type Job = {id: string; operationId: string};
export type DeletionDiagnosticSink = (event: Omit<DiagnosticEvent, 'id' | 'timestamp'>) => void;
const validSessionId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

export async function requestSessionDeletions(ids: readonly string[],
    request: (id: string) => Promise<SessionDeletionReceipt>, record?: DeletionDiagnosticSink): Promise<SessionDeletionAcceptance[]> {
    const operationId = randomUUID(), started = performance.now();
    const rows: SessionDeletionAcceptance[] = [];
    for (const sessionId of deletionBatchIds(ids)) {
        try { rows.push({sessionId, ...await request(sessionId)}); }
        catch (error) {
            reportDeletionFailure(record, started, {operationId, stage: 'accept-item', sessionId}, error);
            rows.push(rejectedDeletion(sessionId, error));
        }
    }
    return rows;
}

export function deletionBatchIds(ids: readonly string[]): string[] {
    if (!Array.isArray(ids) || !ids.length || ids.length > 64 || [...ids].some(id => !validSessionId(id)))
        throw new FSError('EINVAL', 'Expected 1 to 64 valid Session identities');
    return [...new Set(ids)];
}

export function rejectedDeletion(sessionId: string, error: unknown): SessionDeletionAcceptance {
    return {sessionId, state: 'rejected', code: failureCode(error, 'SESSION_DELETION_ACCEPT_FAILED')};
}

export function reportDeletionFailure(record: DeletionDiagnosticSink | undefined, started: number,
    fields: Pick<DiagnosticEvent, 'operationId' | 'stage' | 'sessionId' | 'count'>, error: unknown): void {
    const cleanup = fields.stage === 'cleanup';
    const event = {...fields, module: 'application', operation: cleanup ? 'session.delete' : 'session.delete.batch', result: 'failure', level: 'warn',
        code: failureCode(error, cleanup ? 'SESSION_DELETION_CLEANUP_FAILED' : 'SESSION_DELETION_ACCEPT_FAILED'),
        durationMs: Math.round(performance.now() - started)} as const;
    try {record?.(event);}
    catch { /* Diagnostics cannot change an acceptance receipt. */ }
}

/** A runtime owns the worker. The repository owns the accepted work across restarts. */
export class SessionDeletionWorker {
    private closed = false;
    private timer?: ReturnType<typeof setTimeout>;
    private active?: {id: string; work: Promise<void>};
    private readonly waiting = new Map<string, Job>();
    private readonly admissions = new Set<Promise<unknown>>();

    constructor(private readonly repository: Pick<SessionRepository, 'requestSessionDeletion' | 'requestSessionDeletions' | 'recordSessionDeletionFailure' | 'flushDeletionProgress'>,
        private readonly lifecycle: Pick<SessionLifecycleService, 'deleteSession'>,
        private readonly authorize?: (folder: string | null | undefined) => void,
        private readonly record?: DeletionDiagnosticSink) {}

    request(id: string): Promise<SessionDeletionReceipt> {
        if (this.closed) throw new FSError('EBUSY', 'Session deletion worker is stopping');
        if (!validSessionId(id)) throw new FSError('EINVAL', 'Invalid Session identity');
        return this.trackAdmission(this.accept(id));
    }

    requestBatch(ids: readonly string[], authorize = this.authorize): Promise<SessionDeletionAcceptance[]> {
        if (this.closed) throw new FSError('EBUSY', 'Session deletion worker is stopping');
        return this.trackAdmission(this.acceptBatch(deletionBatchIds(ids), authorize));
    }

    private trackAdmission<T>(admission: Promise<T>): Promise<T> {
        const work = admission.finally(() => this.admissions.delete(work));
        this.admissions.add(work);
        return work;
    }

    private async acceptBatch(ids: string[], authorize: SessionDeletionWorker['authorize']): Promise<SessionDeletionAcceptance[]> {
        const operationId = randomUUID(), started = performance.now();
        const jobs = ids.map(id => ({id, operationId: randomUUID()}));
        try {
            const results = await this.repository.requestSessionDeletions(jobs, authorize);
            const rows = results.map(row => {
                if ('error' in row) {
                    reportDeletionFailure(this.record, started, {operationId, stage: row.stage, sessionId: row.id}, row.error);
                    return rejectedDeletion(row.id, row.error);
                }
                this.resume(row);
                return {sessionId: row.id, operationId: row.operationId, state: 'accepted'} as const;
            });
            const rejected = rows.filter(row => row.state === 'rejected');
            const result = rejected.length === ids.length ? 'failure' : rejected.length ? 'partial' : 'success';
            log.info('session.delete.batch', {operationId, stage: 'accept', result,
                count: ids.length, rejected: rejected.length, codes: [...new Set(rejected.map(row => row.code))],
                durationMs: Math.round(performance.now() - started)});
            return rows;
        } catch (error) {
            reportDeletionFailure(this.record, started, {operationId, stage: 'accept-batch', count: ids.length}, error);
            log.warn('session.delete.batch', {operationId, stage: 'accept', result: 'failure', count: ids.length,
                code: failureCode(error, 'SESSION_DELETION_ACCEPT_FAILED'), durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private async accept(id: string): Promise<SessionDeletionReceipt> {
        const operationId = randomUUID(), started = performance.now();
        try {
            const accepted = await this.repository.requestSessionDeletion(id, operationId, this.authorize);
            this.resume({id, operationId: accepted});
            deletionLog({id, operationId: accepted}, 'accept', started);
            return {operationId: accepted, state: 'accepted'};
        } catch (error) {
            deletionLog({id, operationId}, 'accept', started, failureCode(error, 'SESSION_DELETION_ACCEPT_FAILED'));
            throw error;
        }
    }

    resume(job: Job): void {
        if (this.closed || this.active?.id === job.id || this.waiting.has(job.id)) return;
        this.waiting.set(job.id, job);
        this.schedule();
    }

    private schedule(): void {
        if (this.closed || this.timer || this.active || !this.waiting.size) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            const job = this.waiting.values().next().value!;
            this.waiting.delete(job.id);
            const work = this.clean(job).finally(() => this.finishCleanup());
            this.active = {id: job.id, work};
        }, 0);
    }

    private finishCleanup(): void {
        this.active = undefined;
        if (this.waiting.size) this.schedule();
        else this.repository.flushDeletionProgress();
    }

    private async clean(job: Job): Promise<void> {
        const started = performance.now();
        try {
            await this.lifecycle.deleteSession(job.id);
            deletionLog(job, 'cleanup', started);
        } catch (error) {
            const code = failureCode(error, 'SESSION_DELETION_CLEANUP_FAILED');
            reportDeletionFailure(this.record, started, {operationId: job.operationId, stage: 'cleanup', sessionId: job.id}, error);
            deletionLog(job, 'cleanup', started, code);
            await this.repository.recordSessionDeletionFailure(job.id, job.operationId, code)
                .catch(error => deletionLog(job, 'failure-receipt', started, failureCode(error, 'SESSION_DELETION_RECEIPT_FAILED')));
        }
    }

    async close(): Promise<void> {
        this.closed = true;
        clearTimeout(this.timer);
        this.waiting.clear();
        await Promise.allSettled([this.active?.work, ...this.admissions]);
    }
}

function failureCode(error: unknown, fallback: string): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}

function deletionLog({id, operationId}: Job, stage: string, started: number, code?: string): void {
    const fields = {operation: 'session.delete', operationId, sessionId: id, stage, result: code ? 'failure' : 'success',
        durationMs: Math.round(performance.now() - started), code};
    if (code) log.warn('session.delete', fields); else log.info('session.delete', fields);
}

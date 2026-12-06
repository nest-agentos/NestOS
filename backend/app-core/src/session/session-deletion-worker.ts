import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {SessionRepository} from '@nestos/llm-session';
import type {SessionDeletionAcceptance, SessionDeletionReceipt} from '@nestos/app-contracts/services';
import type {SessionLifecycleService} from './session-lifecycle';

const log = createModuleLogger('session-deletion');
type Job = {id: string; operationId: string};
const validSessionId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

export async function requestSessionDeletions(ids: readonly string[],
    request: (id: string) => Promise<SessionDeletionReceipt>): Promise<SessionDeletionAcceptance[]> {
    if (!Array.isArray(ids) || !ids.length || ids.length > 64 || ids.some(id => !validSessionId(id)))
        throw new FSError('EINVAL', 'Expected 1 to 64 valid Session identities');
    const rows: SessionDeletionAcceptance[] = [];
    for (const sessionId of new Set(ids)) {
        try { rows.push({sessionId, ...await request(sessionId)}); }
        catch (error) { rows.push({sessionId, state: 'rejected', code: failureCode(error, 'SESSION_DELETION_ACCEPT_FAILED')}); }
    }
    return rows;
}

/** A runtime owns the worker. The repository owns the accepted work across restarts. */
export class SessionDeletionWorker {
    private closed = false;
    private timer?: ReturnType<typeof setTimeout>;
    private active?: {id: string; work: Promise<void>};
    private readonly waiting = new Map<string, Job>();
    private readonly admissions = new Set<Promise<SessionDeletionReceipt>>();

    constructor(private readonly repository: Pick<SessionRepository, 'requestSessionDeletion' | 'recordSessionDeletionFailure'>,
        private readonly lifecycle: Pick<SessionLifecycleService, 'deleteSession'>,
        private readonly authorize?: (folder: string | null | undefined) => void) {}

    request(id: string): Promise<SessionDeletionReceipt> {
        if (this.closed) throw new FSError('EBUSY', 'Session deletion worker is stopping');
        if (!validSessionId(id)) throw new FSError('EINVAL', 'Invalid Session identity');
        const work = this.accept(id).finally(() => this.admissions.delete(work));
        this.admissions.add(work);
        return work;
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
            const work = this.clean(job).finally(() => {this.active = undefined; this.schedule();});
            this.active = {id: job.id, work};
        }, 0);
    }

    private async clean(job: Job): Promise<void> {
        const started = performance.now();
        try {
            await this.lifecycle.deleteSession(job.id);
            deletionLog(job, 'cleanup', started);
        } catch (error) {
            const code = failureCode(error, 'SESSION_DELETION_CLEANUP_FAILED');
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

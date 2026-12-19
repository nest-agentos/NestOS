import { FSError, type IFileSystem, type ISeqFileTransaction } from '@nestos/vfs-core';
import type {
    PendingConfirmationRecord,
    SuperadminOperationReceipt,
    SuperadminRunRecord,
    SuperadminScheduleRecord,
    SuperadminSessionSummary,
} from '@nestos/app-contracts/superadmin';

export const SUPERADMIN_STATE_PATH = '/var/lib/superadmin/state.seq';

export interface SuperadminBatchRecord {
    batchId: string;
    requestId: string;
    initiatorId: string;
    createdAt: number;
    itemOperationIds: string[];
}

export interface SuperadminSessionBinding extends SuperadminSessionSummary {
    isDraft: boolean;
    analysisOnly?: true;
    archiveOperationId?: string;
}

const SESSION_PREFIX = 'session:';
const CONFIRM_PREFIX = 'confirm:';
const BATCH_PREFIX = 'batch:';
const SCHEDULE_PREFIX = 'schedule:';
const RUN_PREFIX = 'run:';
const RECEIPT_PREFIX = 'receipt:';
const RUN_OPERATION_PREFIX = 'run-operation:';
const ACTIVE_RUN_PREFIX = 'active-run:';
const RUN_INDEX_VERSION = 'run-index-version';

const TERMINAL_RUN_STAGES = new Set(['succeeded', 'failed', 'cancelled', 'skipped']);

/** Per-user durable superadmin store backed by SeqFile atomic transactions. */
export class SuperadminStore {
    private readyPromise?: Promise<void>;
    constructor(private readonly fs: IFileSystem) {}

    async ensureReady(): Promise<void> {
        if (!this.fs.meta.seq?.transaction) throw new FSError('ECAPABILITY', 'Superadmin store requires transactional SeqFile');
        return this.readyPromise ??= this.initializeFile();
    }

    private async initializeFile(): Promise<void> {
        if (!await this.fs.driver.exists(SUPERADMIN_STATE_PATH)) {
            try {
                await this.fs.driver.createFile({name: 'state.seq', parentPath: '/var/lib/superadmin', type: 'seqfile', recursive: true});
            } catch (error) {
                if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error;
            }
        }
        if (await this.fs.meta.seq!.getEntry(SUPERADMIN_STATE_PATH, RUN_INDEX_VERSION)) return;
        const oldRuns = await this.walkPrefix<SuperadminRunRecord>(RUN_PREFIX);
        await this.fs.meta.seq!.transaction!(async tx => {
            for (const run of oldRuns) {
                if (run.slotHeld) await tx.setEntry(SUPERADMIN_STATE_PATH, ACTIVE_RUN_PREFIX + run.runId, JSON.stringify(run.runId));
                const key = RUN_OPERATION_PREFIX + run.operationId;
                if (!await tx.getEntry(SUPERADMIN_STATE_PATH, key)) await tx.setEntry(SUPERADMIN_STATE_PATH, key, run.runId);
            }
            await tx.setEntry(SUPERADMIN_STATE_PATH, RUN_INDEX_VERSION, '1');
        });
    }

    async getSession(sessionId: string): Promise<SuperadminSessionBinding | undefined> {
        return this.getJson<SuperadminSessionBinding>(SESSION_PREFIX + sessionId);
    }

    async saveSession(session: SuperadminSessionBinding): Promise<void> {
        await this.putJson(SESSION_PREFIX + session.sessionId, session);
    }

    async updateSession(sessionId: string, ownerId: string, update: (current: SuperadminSessionBinding) => SuperadminSessionBinding): Promise<SuperadminSessionBinding> {
        await this.ensureReady();
        const key = SESSION_PREFIX + sessionId;
        return this.fs.meta.seq!.transaction!(async tx => {
            const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, key);
            const current = raw ? JSON.parse(raw) as SuperadminSessionBinding : undefined;
            if (!current || current.ownerId !== ownerId) throw new FSError('ENOENT', `Superadmin session not found: ${sessionId}`);
            const next = update(current);
            if (next !== current) await tx.setEntry(SUPERADMIN_STATE_PATH, key, JSON.stringify(next));
            return next;
        });
    }

    async deleteSession(sessionId: string): Promise<void> {
        await this.deleteKey(SESSION_PREFIX + sessionId);
    }
    async finalizeSessionDeletion(tx: ISeqFileTransaction, sessionId: string): Promise<void> {
        const key = SESSION_PREFIX + sessionId;
        if (await tx.getEntry(SUPERADMIN_STATE_PATH, key) !== null) await tx.deleteEntry(SUPERADMIN_STATE_PATH, key);
    }

    async ownedSessionIds(ownerId:string, ids:string[]) {
        await this.ensureReady();
        const rows = await this.fs.meta.seq!.getEntries(SUPERADMIN_STATE_PATH,ids.map(id=>SESSION_PREFIX+id));
        return new Set(ids.filter(id=>{
            const raw=rows[SESSION_PREFIX+id];
            if (!raw) return false;
            const binding=JSON.parse(raw) as SuperadminSessionBinding;
            return binding.sessionId===id && binding.ownerId===ownerId && binding.archivedAt===undefined;
        }));
    }

    async listSessions(ownerId?: string): Promise<SuperadminSessionBinding[]> {
        const rows = await this.scanPrefix<SuperadminSessionBinding>(SESSION_PREFIX);
        return rows
            .filter(row => !ownerId || row.ownerId === ownerId)
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    async getConfirmation(requestId: string): Promise<PendingConfirmationRecord | undefined> {
        return this.getJson<PendingConfirmationRecord>(CONFIRM_PREFIX + requestId);
    }

    async saveConfirmation(record: PendingConfirmationRecord): Promise<void> {
        await this.putJson(CONFIRM_PREFIX + record.requestId, record);
    }

    async updateConfirmation(
        requestId: string,
        updater: (current: PendingConfirmationRecord | undefined) => PendingConfirmationRecord,
    ): Promise<PendingConfirmationRecord> {
        await this.ensureReady();
        return this.fs.meta.seq!.transaction!(async tx => {
            const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, CONFIRM_PREFIX + requestId);
            const next = updater(raw ? JSON.parse(raw) as PendingConfirmationRecord : undefined);
            await tx.setEntry(SUPERADMIN_STATE_PATH, CONFIRM_PREFIX + requestId, JSON.stringify(next));
            return next;
        });
    }

    async listConfirmations(limit = 100, matches?: (record: PendingConfirmationRecord) => boolean): Promise<PendingConfirmationRecord[]> {
        const rows = await this.scanPrefix<PendingConfirmationRecord>(CONFIRM_PREFIX);
        return (matches ? rows.filter(matches) : rows).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    }

    async saveBatch(batch: SuperadminBatchRecord): Promise<void> {
        await this.putJson(BATCH_PREFIX + batch.batchId, batch);
    }

    async getSchedule(scheduleId: string): Promise<SuperadminScheduleRecord | undefined> {
        return this.getJson<SuperadminScheduleRecord>(SCHEDULE_PREFIX + scheduleId);
    }

    async saveSchedule(schedule: SuperadminScheduleRecord): Promise<void> {
        await this.putJson(SCHEDULE_PREFIX + schedule.scheduleId, schedule);
    }

    async updateSchedule(
        scheduleId: string,
        updater: (current: SuperadminScheduleRecord | undefined) => SuperadminScheduleRecord,
    ): Promise<SuperadminScheduleRecord> {
        await this.ensureReady();
        return this.fs.meta.seq!.transaction!(async tx => {
            const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, SCHEDULE_PREFIX + scheduleId);
            const next = updater(raw ? JSON.parse(raw) as SuperadminScheduleRecord : undefined);
            await tx.setEntry(SUPERADMIN_STATE_PATH, SCHEDULE_PREFIX + scheduleId, JSON.stringify(next));
            return next;
        });
    }

    async listSchedules(): Promise<SuperadminScheduleRecord[]> {
        const rows = await this.scanPrefix<SuperadminScheduleRecord>(SCHEDULE_PREFIX);
        return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    }

    async getRun(runId: string): Promise<SuperadminRunRecord | undefined> {
        return this.getJson<SuperadminRunRecord>(RUN_PREFIX + runId);
    }

    async getRunByOperation(operationId: string): Promise<SuperadminRunRecord | undefined> {
        await this.ensureReady();
        const runId = await this.fs.meta.seq!.getEntry(SUPERADMIN_STATE_PATH, RUN_OPERATION_PREFIX + operationId);
        return runId ? this.getRun(runId) : undefined;
    }

    async saveRun(run: SuperadminRunRecord): Promise<void> {
        await this.ensureReady();
        await this.fs.meta.seq!.transaction!(tx => this.writeRun(tx, run));
    }

    async reserveRun(run: SuperadminRunRecord): Promise<{run: SuperadminRunRecord; created: boolean}> {
        await this.ensureReady();
        return this.fs.meta.seq!.transaction!(async tx => {
            const key = RUN_OPERATION_PREFIX + run.operationId;
            const id = await tx.getEntry(SUPERADMIN_STATE_PATH, key);
            if (id) {
                const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, RUN_PREFIX + id);
                if (!raw) throw new FSError('EIO', 'Reserved run record missing');
                return {run: JSON.parse(raw) as SuperadminRunRecord, created: false};
            }
            await this.writeRun(tx, run);
            await tx.setEntry(SUPERADMIN_STATE_PATH, key, run.runId);
            return {run, created: true};
        });
    }

    async updateRun(
        runId: string,
        updater: (current: SuperadminRunRecord | undefined) => SuperadminRunRecord,
    ): Promise<SuperadminRunRecord> {
        await this.ensureReady();
        return this.fs.meta.seq!.transaction!(async tx => {
            const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, RUN_PREFIX + runId);
            const next = updater(raw ? JSON.parse(raw) as SuperadminRunRecord : undefined);
            await this.writeRun(tx, next);
            return next;
        });
    }

    async listRuns(): Promise<SuperadminRunRecord[]> {
        const rows = await this.scanPrefix<SuperadminRunRecord>(RUN_PREFIX);
        return rows.sort((a, b) => b.scheduledAt - a.scheduledAt || b.createdAt - a.createdAt);
    }

    async listActiveRuns(): Promise<SuperadminRunRecord[]> {
        const ids = await this.scanPrefix<string>(ACTIVE_RUN_PREFIX);
        const rows = await Promise.all(ids.map(id => this.getRun(id)));
        return rows.filter((run): run is SuperadminRunRecord => Boolean(run?.slotHeld));
    }

    private async writeRun(tx: Pick<import('@nestos/vfs-core').ISeqFileTransaction, 'setEntry' | 'deleteEntry'>, run: SuperadminRunRecord): Promise<void> {
        await tx.setEntry(SUPERADMIN_STATE_PATH, RUN_PREFIX + run.runId, JSON.stringify(run));
        if (run.slotHeld) await tx.setEntry(SUPERADMIN_STATE_PATH, ACTIVE_RUN_PREFIX + run.runId, JSON.stringify(run.runId));
        else await tx.deleteEntry(SUPERADMIN_STATE_PATH, ACTIVE_RUN_PREFIX + run.runId);
    }

    async getReceipt(operationId: string): Promise<SuperadminOperationReceipt | undefined> {
        return this.getJson<SuperadminOperationReceipt>(RECEIPT_PREFIX + operationId);
    }

    async saveReceipt(receipt: SuperadminOperationReceipt): Promise<void> {
        await this.putJson(RECEIPT_PREFIX + receipt.operationId, receipt);
    }

    async retireMailOperation(confirmationId: string, operationId: string): Promise<void> {
        await this.ensureReady();
        await this.fs.meta.seq!.transaction!(async tx => {
            const key = CONFIRM_PREFIX + confirmationId, raw = await tx.getEntry(SUPERADMIN_STATE_PATH, key);
            if (raw) {
                const record = JSON.parse(raw) as PendingConfirmationRecord;
                if (record.action !== 'mail.delete' || !record.receipt)
                    throw new FSError('ECONFLICT', 'Mail confirmation has not settled');
                const items = record.items.filter(item => item.operationId !== operationId);
                if (!items.length) await tx.deleteEntry(SUPERADMIN_STATE_PATH, key);
                else await tx.setEntry(SUPERADMIN_STATE_PATH, key, JSON.stringify({...record, items,
                    summary: `mail.delete (${items.length} targets)`,
                    receipt: {...record.receipt, items: record.receipt.items.filter(item => item.operationId !== operationId)}}));
            }
            await tx.deleteEntry(SUPERADMIN_STATE_PATH, RECEIPT_PREFIX + operationId);
        });
    }

    /** Invalidate all unconsumed confirmations and active schedules when permissions are revoked. */
    async invalidateForRevocation(authRevision: number, reason = 'Permissions changed'): Promise<{ invalidatedConfirmations: number; pausedSchedules: number }> {
        await this.ensureReady();
        const now = Date.now();
        const [confirmations, schedules] = await Promise.all([
            this.listConfirmations(Infinity, row => row.status === 'pending' && row.authorizationRevision < authRevision),
            this.listSchedules(),
        ]);
        let invalidatedConfirmations = 0;
        let pausedSchedules = 0;
        await this.fs.meta.seq!.transaction!(async tx => {
            for (const row of confirmations) {
                const key = CONFIRM_PREFIX + row.requestId;
                const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, key);
                const current = raw ? JSON.parse(raw) as PendingConfirmationRecord : undefined;
                if (current?.status !== 'pending' || current.authorizationRevision >= authRevision) continue;
                invalidatedConfirmations++;
                const next: PendingConfirmationRecord = {...current, status: 'invalidated', conflictReason: reason};
                await tx.setEntry(SUPERADMIN_STATE_PATH, key, JSON.stringify(next));
            }
            for (const schedule of schedules) {
                const key = SCHEDULE_PREFIX + schedule.scheduleId;
                const raw = await tx.getEntry(SUPERADMIN_STATE_PATH, key);
                const current = raw ? JSON.parse(raw) as SuperadminScheduleRecord : undefined;
                if (current?.status !== 'active' || current.authorizationRevision >= authRevision) continue;
                pausedSchedules++;
                const next: SuperadminScheduleRecord = {
                    ...current,
                    status: 'needs_reconfirmation',
                    controlRevision: current.controlRevision + 1,
                    lastErrorCode: 'SUPERADMIN_RECONFIRMATION_REQUIRED',
                    lastErrorMessage: reason,
                    updatedAt: now,
                };
                await tx.setEntry(SUPERADMIN_STATE_PATH, key, JSON.stringify(next));
            }
        });
        return { invalidatedConfirmations, pausedSchedules };
    }

    /** Prune settled run details older than retentionDays while preserving operationId receipts and active/held runs. */
    async pruneHistory(now = Date.now(), retentionDays = 90): Promise<number> {
        await this.ensureReady();
        const cutoff = now - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
        const runs = await this.listRuns();
        let pruned = 0;
        await this.fs.meta.seq!.transaction!(async tx => {
            for (const run of runs) {
                if (run.pruned || run.slotHeld || !TERMINAL_RUN_STAGES.has(run.stage) || run.updatedAt >= cutoff) continue;
                pruned++;
                const minimal: SuperadminRunRecord = {
                    runId: run.runId,
                    scheduleId: run.scheduleId,
                    ownerId: run.ownerId,
                    operationId: run.operationId,
                    scheduledAt: run.scheduledAt,
                    createdAt: run.createdAt,
                    updatedAt: run.updatedAt,
                    target: run.target,
                    targetSessionId: run.targetSessionId,
                    targetSessionUrl: run.targetSessionUrl,
                    stage: run.stage,
                    errorCode: run.errorCode,
                    slotHeld: false,
                    pruned: true,
                };
                await tx.setEntry(SUPERADMIN_STATE_PATH, RUN_PREFIX + run.runId, JSON.stringify(minimal));
            }
        });
        return pruned;
    }

    private async getJson<T>(key: string): Promise<T | undefined> {
        await this.ensureReady();
        const raw = await this.fs.meta.seq!.getEntry(SUPERADMIN_STATE_PATH, key);
        return raw ? JSON.parse(raw) as T : undefined;
    }

    private async putJson(key: string, value: unknown): Promise<void> {
        await this.ensureReady();
        await this.fs.meta.seq!.transaction!(async tx => {
            await tx.setEntry(SUPERADMIN_STATE_PATH, key, JSON.stringify(value));
        });
    }

    private async deleteKey(key: string): Promise<void> {
        await this.ensureReady();
        await this.fs.meta.seq!.transaction!(async tx => {
            await tx.deleteEntry(SUPERADMIN_STATE_PATH, key);
        });
    }

    private async scanPrefix<T>(prefix: string): Promise<T[]> {
        await this.ensureReady();
        return this.walkPrefix(prefix);
    }

    private async walkPrefix<T>(prefix: string): Promise<T[]> {
        const items: T[] = [];
        let after: string | undefined;
        let count: number;
        do {
            count = 0;
            await this.fs.meta.seq!.walkEntries(SUPERADMIN_STATE_PATH, entry => {
                items.push(JSON.parse(entry.value) as T);
                after = entry.key;
                count++;
                return true;
            }, {keyPrefix: prefix, order: 'key', after, limit: 500});
        } while (count === 500);
        return items;
    }
}

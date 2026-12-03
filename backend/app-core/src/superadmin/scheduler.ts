import { createModuleLogger, randomUUID, sha256HexSync } from '@nestos/common';
import type { Decision, DurableTaskProgram, EffectAdapter, Kernel } from '@nestos/durable-kernel';
import { sessionDirectoryStorage } from '@nestos/llm-session';
import type { ISessionRepository } from '@nestos/llm-session/contracts';
import { FSError } from '@nestos/vfs-core';
import type {
    SuperadminRunRecord,
    SuperadminScheduleInput,
    SuperadminScheduleRecord,
    SuperadminScheduleTrigger,
} from '@nestos/app-contracts/superadmin';
import type { ProjectService } from '../projects/project-service';
import type { UserEventService } from '../events/service';
import type { SuperadminAuthorizer } from './authorization';
import type { SuperadminScheduleController } from './confirmation';
import type { SuperadminDispatcher } from './dispatcher';
import type { SuperadminHostPort } from './host-port';
import type { SuperadminStore } from './store';
import {requireDispatchEnvironment, resolveProjectTarget} from './project-target';
import {auditTarget, recordSuperadminAudit} from './audit';

const log = createModuleLogger('superadmin-scheduler');

const DEFAULT_MAX_SCHEDULES = 50;
const DEFAULT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const SCHEDULE_PROGRAM_REF = { kind: 'superadmin.schedule', version: '1' } as const;
const TRIGGER_EFFECT_KIND = 'superadmin.trigger';

export interface SuperadminTimerInput {
    scheduleId: string;
    ownerId: string;
    controlRevision: number;
    nextRunAt: number;
}

interface TimerState extends SuperadminTimerInput {
    fired?: boolean;
}

export const superadminScheduleProgram: DurableTaskProgram<TimerState, SuperadminTimerInput, unknown> = {
    manifest: SCHEDULE_PROGRAM_REF,
    init(input) {
        return {
            state: { ...input },
            next: { type: 'wait', on: { type: 'timer', id: 'superadmin-due', at: input.nextRunAt } },
        };
    },
    reduce(state, event): Decision<TimerState, unknown> {
        if (event.type === 'timer-fired' && !state.fired && event.id === 'superadmin-due') {
            return {
                state: { ...state, fired: true },
                actions: [{
                    type: 'effect',
                    effect: {
                        id: 'trigger',
                        kind: TRIGGER_EFFECT_KIND,
                        version: '1',
                        request: { ...state, firedAt: event.firedAt ?? event.at },
                        idempotencyKey: `superadmin:${state.scheduleId}:${state.controlRevision}:${state.nextRunAt}`,
                        timeoutMs: null,
                    },
                }],
                next: { type: 'wait', on: { type: 'effect', id: 'trigger' } },
            };
        }
        if (event.type === 'effect-completed' && event.effectId === 'trigger') {
            return { state, next: { type: 'complete', output: event.result } };
        }
        if (event.type === 'effect-failed' && event.effectId === 'trigger') {
            return { state, next: { type: 'fail', error: event.error } };
        }
        return {
            state,
            next: state.fired
                ? { type: 'wait', on: { type: 'effect', id: 'trigger' } }
                : { type: 'wait', on: { type: 'timer', id: 'superadmin-due', at: state.nextRunAt } },
        };
    },
};

export function createSuperadminTriggerEffect(
    scheduler: () => SuperadminScheduler | undefined,
): EffectAdapter<SuperadminTimerInput & { firedAt?: number }, { status: string }> {
    return {
        kind: TRIGGER_EFFECT_KIND,
        version: '1',
        recoveryPolicy: 'idempotent-retry',
        async execute(request, context) {
            if (context.abortSignal.aborted) throw new Error('SUPERADMIN_SCHEDULE_INTERRUPTED');
            const instance = scheduler();
            if (!instance) return { status: 'scheduler-unavailable' };
            await instance.handleTimerFired(request.scheduleId, request.controlRevision, request.nextRunAt);
            return { status: 'triggered' };
        },
    };
}

export interface SuperadminSchedulerDeps {
    authorizer: SuperadminAuthorizer;
    hostPort: SuperadminHostPort;
    store: SuperadminStore;
    projects: ProjectService;
    dispatcher: SuperadminDispatcher;
    kernel?: Kernel;
    sessionRepository?: ISessionRepository;
    prepareSession?: (sessionId: string) => Promise<void>;
    acquireLease?: (sessionId: string) => Promise<boolean>;
    events?: UserEventService;
    onChanged?: (kind: 'schedule' | 'run', resourceId: string) => void;
}

/** Persistent schedule manager with quota checks, serial slots, mount revalidation, and deduplicated notifications. */
export class SuperadminScheduler implements SuperadminScheduleController {
    private stopped = false;
    private readonly notifiedKeys = new Set<string>();
    private readonly activeReconciles = new Map<string, Promise<void>>();
    private dispatchQueue = Promise.resolve<unknown>(undefined);
    private monitor?: ReturnType<typeof setInterval>;
    private settling?: Promise<void>;

    constructor(private readonly deps: SuperadminSchedulerDeps) {}

    async start(): Promise<void> {
        if (this.stopped) return;
        const schedules = await this.deps.store.listSchedules();
        for (const schedule of schedules) {
            if (this.stopped) break;
            if (schedule.status === 'active') {
                await this.reconcileSchedule(schedule.scheduleId).catch(error => {
                    log.warn('superadmin.schedule.recover.failed', {
                        operation: 'superadmin.schedule.recover',
                        scheduleId: schedule.scheduleId,
                        code: error instanceof Error ? error.message : 'SCHEDULE_RECOVER_FAILED',
                    });
                });
            }
        }
        await this.syncHostIndex();
        this.watchRuns();
    }

    watchRuns(): void {
        if (this.stopped || this.monitor) return;
        this.monitor = setInterval(() => {void this.settlePendingRuns();}, 15_000);
        void this.settlePendingRuns();
    }

    async quiesce(): Promise<void> {
        this.stopped = true;
        if (this.monitor) clearInterval(this.monitor);
        await this.settling?.catch(() => {});
        await Promise.allSettled(this.activeReconciles.values());
        await this.dispatchQueue.catch(() => {});
    }

    async createFromProposal(input: SuperadminScheduleInput, authRevision: number): Promise<SuperadminScheduleRecord> {
        const existing = await this.deps.store.listSchedules();
        const activeCount = existing.filter(row => row.status === 'active').length;
        const maxSchedules = this.deps.hostPort.limits?.maxActiveSchedulesPerUser ?? DEFAULT_MAX_SCHEDULES;
        if (activeCount >= maxSchedules) {
            throw Object.assign(
                new FSError('EACCES', `Active schedule limit reached (${maxSchedules})`),
                { remoteCode: 'SCHEDULE_QUOTA_EXCEEDED' },
            );
        }

        const minInterval = this.deps.hostPort.limits?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
        const nextRunAt = validateAndComputeInitialRunAt(input.trigger, Date.now(), minInterval);
        const target = await resolveProjectTarget(this.deps.projects, input.targetProjectRef, this.deps.hostPort.actorId);
        requireDispatchEnvironment(target, true, input.gitCommit);
        const maxDuration = this.deps.hostPort.limits?.defaultExecutionTimeoutMs ?? DEFAULT_TIMEOUT_MS;
        if (input.executionTimeoutMs !== undefined && (!Number.isSafeInteger(input.executionTimeoutMs)
            || input.executionTimeoutMs < 1 || input.executionTimeoutMs > maxDuration)) {
            throw new FSError('EINVAL', 'Execution duration exceeds the host limit');
        }

        const now = Date.now();
        const schedule: SuperadminScheduleRecord = {
            scheduleId: randomUUID(),
            ownerId: this.deps.hostPort.actorId,
            title: input.title.trim(),
            status: 'active',
            controlRevision: 1,
            authorizationRevision: authRevision,
            projectBinding: target.binding,
            target: target.ref,
            trigger: input.trigger,
            profileId: input.profileId,
            agentId: input.agentId,
            flowId: input.flowId,
            prompt: input.prompt,
            gitCommit: input.gitCommit,
            unattended: true,
            readonlyIsolated: false,
            executionTimeoutMs: input.executionTimeoutMs ?? maxDuration,
            maxRuns: input.maxRuns,
            runCount: 0,
            consecutiveSkips: 0,
            nextRunAt,
            createdAt: now,
            updatedAt: now,
        };
        await this.deps.store.saveSchedule(schedule);
        await this.reconcileSchedule(schedule.scheduleId);
        await this.syncHostIndex();
        this.deps.onChanged?.('schedule', schedule.scheduleId);
        return schedule;
    }

    async pause(scheduleId: string, expectedControlRevision?: number): Promise<SuperadminScheduleRecord> {
        const updated = await this.deps.store.updateSchedule(scheduleId, current => {
            if (!current) throw new FSError('ENOENT', `Schedule not found: ${scheduleId}`);
            if (expectedControlRevision !== undefined && current.controlRevision !== expectedControlRevision) {
                throw new FSError('ECONFLICT', `Schedule ${current.title} revision changed`);
            }
            return {
                ...current,
                status: 'paused',
                controlRevision: current.controlRevision + 1,
                updatedAt: Date.now(),
            };
        });
        await this.cancelScheduleTasks(scheduleId, updated.controlRevision - 1);
        await this.syncHostIndex();
        this.deps.onChanged?.('schedule', scheduleId);
        return updated;
    }

    async resume(scheduleId: string, expectedControlRevision?: number, authRevision?: number): Promise<SuperadminScheduleRecord> {
        const minInterval = this.deps.hostPort.limits?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
        const effectiveAuthRev = authRevision ?? this.deps.hostPort.authorizationRevision();
        const updated = await this.deps.store.updateSchedule(scheduleId, current => {
            if (!current) throw new FSError('ENOENT', `Schedule not found: ${scheduleId}`);
            if (expectedControlRevision !== undefined && current.controlRevision !== expectedControlRevision) {
                throw new FSError('ECONFLICT', `Schedule ${current.title} revision changed`);
            }
            const nextRunAt = computeNextRunAt(current.trigger, Date.now(), current.nextRunAt, minInterval);
            if (!nextRunAt) {
                throw new FSError('EINVAL', 'Schedule has no remaining future runs');
            }
            return {
                ...current,
                status: 'active',
                authorizationRevision: effectiveAuthRev,
                controlRevision: current.controlRevision + 1,
                lastErrorCode: undefined,
                lastErrorMessage: undefined,
                nextRunAt,
                updatedAt: Date.now(),
            };
        });
        await this.reconcileSchedule(scheduleId);
        await this.syncHostIndex();
        this.deps.onChanged?.('schedule', scheduleId);
        return updated;
    }

    async cancel(scheduleId: string, expectedControlRevision?: number): Promise<SuperadminScheduleRecord> {
        const updated = await this.deps.store.updateSchedule(scheduleId, current => {
            if (!current) throw new FSError('ENOENT', `Schedule not found: ${scheduleId}`);
            if (expectedControlRevision !== undefined && current.controlRevision !== expectedControlRevision) {
                throw new FSError('ECONFLICT', `Schedule ${current.title} revision changed`);
            }
            return {
                ...current,
                status: 'cancelled',
                controlRevision: current.controlRevision + 1,
                updatedAt: Date.now(),
            };
        });
        await this.cancelScheduleTasks(scheduleId, updated.controlRevision - 1);
        await this.syncHostIndex();
        this.deps.onChanged?.('schedule', scheduleId);
        return updated;
    }

    async runNow(scheduleId: string, operationId: string): Promise<SuperadminRunRecord> {
        const schedule = await this.deps.store.getSchedule(scheduleId);
        if (!schedule) throw new FSError('ENOENT', `Schedule not found: ${scheduleId}`);
        return this.queueDispatch(() => this.executeDue(schedule, Date.now(), operationId));
    }

    async handleTimerFired(scheduleId: string, expectedRevision: number, scheduledAt: number): Promise<void> {
        if (this.stopped) return;
        const schedule = await this.deps.store.getSchedule(scheduleId);
        if (!schedule || schedule.status !== 'active' || schedule.controlRevision !== expectedRevision) return;
        const operationId = 'sched-' + sha256HexSync(JSON.stringify([scheduleId, expectedRevision, scheduledAt]));
        await this.queueDispatch(() => this.executeDue(schedule, scheduledAt, operationId));

        const refreshed = await this.deps.store.getSchedule(scheduleId);
        if (refreshed && refreshed.status === 'active' && refreshed.controlRevision === expectedRevision) {
            const minInterval = this.deps.hostPort.limits?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
            const reachedMax = refreshed.maxRuns !== undefined && refreshed.runCount >= refreshed.maxRuns;
            const nextRunAt = reachedMax ? undefined : computeNextRunAt(refreshed.trigger, Date.now(), scheduledAt, minInterval);
            await this.deps.store.updateSchedule(scheduleId, current => {
                if (!current || current.controlRevision !== expectedRevision) return current!;
                if (!nextRunAt) {
                    return { ...current, status: 'completed', nextRunAt: undefined, updatedAt: Date.now() };
                }
                return { ...current, nextRunAt, updatedAt: Date.now() };
            });
            if (nextRunAt) await this.reconcileSchedule(scheduleId);
            await this.syncHostIndex();
            this.deps.onChanged?.('schedule', scheduleId);
        }
    }

    private async executeDue(schedule: SuperadminScheduleRecord, scheduledAt: number, operationId: string): Promise<SuperadminRunRecord> {
        const existingReceipt = await this.deps.store.getReceipt(operationId);
        if (existingReceipt?.runId) {
            const existingRun = await this.deps.store.getRun(existingReceipt.runId);
            if (existingRun) return existingRun;
        }

        const auth = await this.deps.authorizer.authorize({
            capability: 'operate',
            ownerId: schedule.ownerId,
            target: schedule.target,
            operation: 'superadmin.schedule.trigger',
        });
        if (!auth.allowed || auth.revision !== schedule.authorizationRevision) {
            return this.pauseForReconfirmation(schedule, scheduledAt, operationId, 'SUPERADMIN_AUTHORIZATION_REVOKED', auth.reason ?? 'Authorization changed');
        }
        const latest = await this.deps.store.getSchedule(schedule.scheduleId);
        if (this.stopped || latest?.status !== 'active' || latest.controlRevision !== schedule.controlRevision) {
            throw new FSError('ECONFLICT', 'Schedule is no longer authorized for this dispatch');
        }
        if (latest.maxRuns !== undefined && latest.runCount >= latest.maxRuns) {
            throw new FSError('ECONFLICT', 'Schedule already reached its run limit');
        }

        const mountConflict = await this.checkMountRevision(schedule);
        if (mountConflict) {
            return this.pauseForReconfirmation(schedule, scheduledAt, operationId, 'PROJECT_BINDING_CHANGED', mountConflict);
        }

        const active = await this.deps.store.listActiveRuns();
        const held = active.find(row => row.scheduleId === schedule.scheduleId);
        if (held || active.length >= (this.deps.hostPort.limits?.maxInFlightRuns ?? 4)) {
            const skipped = await this.recordSkippedRun(schedule, scheduledAt, operationId, held?.runId);
            return skipped;
        }

        const run = await this.deps.dispatcher.dispatchSession({
            operationId,
            target: schedule.target,
            prompt: schedule.prompt ?? `Run scheduled analysis for ${schedule.title}`,
            title: `${schedule.title} (${new Date(scheduledAt).toISOString()})`,
            profileId: schedule.profileId,
            agentId: schedule.agentId,
            gitCommit: schedule.gitCommit,
            expectedProjectBinding: schedule.projectBinding,
            expectedAuthorizationRevision: schedule.authorizationRevision,
            unattended: schedule.unattended,
            readonlyIsolated: schedule.readonlyIsolated,
            executionTimeoutMs: schedule.executionTimeoutMs,
            scheduleId: schedule.scheduleId,
            scheduleRevision: schedule.controlRevision,
            scheduledAt,
        });

        await this.deps.store.saveReceipt({
            operationId,
            action: 'schedule.run_now',
            actorId: schedule.ownerId,
            status: run.stage === 'failed' ? 'failed' : run.stage === 'unknown' ? 'unknown' : 'succeeded',
            code: run.errorCode,
            message: run.errorMessage,
            target: schedule.target,
            targetSessionId: run.targetSessionId,
            targetSessionUrl: run.targetSessionUrl,
            runId: run.runId,
            scheduleId: schedule.scheduleId,
            updatedAt: Date.now(),
        });

        await this.deps.store.updateSchedule(schedule.scheduleId, current => {
            if (!current) return schedule;
            return {
                ...current,
                runCount: current.runCount + 1,
                consecutiveSkips: 0,
                lastRunId: run.runId,
                lastErrorCode: run.errorCode,
                lastErrorMessage: run.errorMessage,
                updatedAt: Date.now(),
            };
        });

        if (run.stage === 'failed' || run.stage === 'waiting_approval' || run.stage === 'unknown') {
            await this.emitNotification(schedule.scheduleId, schedule.controlRevision, run.stage, run.runId, run.stage === 'failed' ? 'error' : 'info');
        }
        await this.syncHostIndex();
        return run;
    }

    private queueDispatch<T>(work: () => Promise<T>): Promise<T> {
        const next = this.dispatchQueue.then(work);
        this.dispatchQueue = next.catch(() => {});
        return next;
    }

    private settlePendingRuns(): Promise<void> {
        if (this.stopped) return Promise.resolve();
        return this.settling ??= this.observeRuns().catch(() => {}).finally(() => {this.settling = undefined;});
    }

    private async observeRuns(): Promise<void> {
        const held = await this.deps.store.listActiveRuns();
        if (!held.length && this.monitor) {
            clearInterval(this.monitor);
            this.monitor = undefined;
        }
        for (const run of held) {
            if (this.stopped) break;
            const observed = await this.deps.dispatcher.reconcileOwnedRun(run.runId).catch(() => run);
            if (run.stage !== observed.stage && observed.scheduleId) await this.auditRun(observed, 'observe');
            const deadline = Math.min(observed.approvalDeadlineAt ?? Infinity, observed.executionDeadlineAt ?? Infinity);
            if (observed.slotHeld && deadline !== undefined && deadline <= Date.now() && !observed.cancelRequestedAt) {
                await this.deps.dispatcher.cancelOwnedRun(observed.runId).catch(() => {});
            }
            if (run.stage !== observed.stage && observed.scheduleId && ['failed', 'waiting_approval', 'unknown'].includes(observed.stage)) {
                await this.emitNotification(observed.scheduleId, observed.scheduleRevision ?? 0, observed.stage, observed.runId, 'error');
            }
        }
        await this.syncHostIndex();
    }

    private async pauseForReconfirmation(
        schedule: SuperadminScheduleRecord,
        scheduledAt: number,
        operationId: string,
        code: string,
        message: string,
    ): Promise<SuperadminRunRecord> {
        const now = Date.now();
        await this.deps.store.updateSchedule(schedule.scheduleId, current => ({
            ...(current ?? schedule),
            status: 'needs_reconfirmation',
            controlRevision: (current ?? schedule).controlRevision + 1,
            lastErrorCode: code,
            lastErrorMessage: message,
            updatedAt: now,
        }));
        const run: SuperadminRunRecord = {
            runId: randomUUID(),
            scheduleId: schedule.scheduleId,
            scheduleRevision: schedule.controlRevision,
            ownerId: schedule.ownerId,
            operationId,
            scheduledAt,
            createdAt: now,
            updatedAt: now,
            target: schedule.target,
            profileId: schedule.profileId,
            stage: 'failed',
            errorCode: code,
            errorMessage: message,
            slotHeld: false,
        };
        await this.deps.store.saveRun(run);
        await this.auditRun(run, 'admission');
        await this.emitNotification(schedule.scheduleId, schedule.controlRevision, 'needs_reconfirmation', run.runId, 'error');
        this.deps.onChanged?.('schedule', schedule.scheduleId);
        this.deps.onChanged?.('run', run.runId);
        await this.syncHostIndex();
        return run;
    }

    private async recordSkippedRun(
        schedule: SuperadminScheduleRecord,
        scheduledAt: number,
        operationId: string,
        blockingRunId?: string,
    ): Promise<SuperadminRunRecord> {
        const now = Date.now();
        const run: SuperadminRunRecord = {
            runId: randomUUID(),
            scheduleId: schedule.scheduleId,
            scheduleRevision: schedule.controlRevision,
            ownerId: schedule.ownerId,
            operationId,
            scheduledAt,
            createdAt: now,
            updatedAt: now,
            target: schedule.target,
            profileId: schedule.profileId,
            stage: 'skipped',
            errorCode: blockingRunId ? 'PREVIOUS_RUN_ACTIVE' : 'RUN_QUOTA_EXCEEDED',
            errorMessage: blockingRunId ? `Run ${blockingRunId} is active or awaiting reconciliation` : 'Concurrent run limit reached',
            slotHeld: false,
        };
        await this.deps.store.saveRun(run);
        await this.auditRun(run, 'admission');
        const updated = await this.deps.store.updateSchedule(schedule.scheduleId, current => ({
            ...(current ?? schedule),
            consecutiveSkips: (current ?? schedule).consecutiveSkips + 1,
            lastRunId: run.runId,
            lastErrorCode: run.errorCode,
            updatedAt: now,
        }));
        if (updated.consecutiveSkips >= 2) {
            await this.emitNotification(schedule.scheduleId, schedule.controlRevision, `skipped:${updated.consecutiveSkips}`, run.runId, 'error');
        }
        this.deps.onChanged?.('run', run.runId);
        return run;
    }

    private auditRun(run: SuperadminRunRecord, stage: string): Promise<void> {
        return recordSuperadminAudit(this.deps.hostPort, {event: 'superadmin.schedule', operation: 'superadmin.schedule.run',
            operationId: run.operationId, runId: run.runId, scheduleId: run.scheduleId, initiatorId: run.ownerId,
            ...auditTarget(run.target), stage, result: run.stage, code: run.errorCode, durationMs: Date.now() - run.createdAt});
    }

    private async checkMountRevision(schedule: SuperadminScheduleRecord): Promise<string | undefined> {
        const target = await resolveProjectTarget(this.deps.projects, schedule.target, this.deps.hostPort.actorId).catch(() => undefined);
        if (!target || target.binding !== schedule.projectBinding) return 'Original project binding cannot be verified';
        try { requireDispatchEnvironment(target, true, schedule.gitCommit); } catch (error) {
            return error instanceof Error ? error.message : 'Dispatch environment unavailable';
        }
    }

    async reconcileSchedule(scheduleId: string): Promise<void> {
        if (this.stopped || !this.deps.kernel || !this.deps.sessionRepository) return;
        const existing = this.activeReconciles.get(scheduleId);
        if (existing) return existing;
        const job = this.reconcileScheduleInternal(scheduleId).finally(() => this.activeReconciles.delete(scheduleId));
        this.activeReconciles.set(scheduleId, job);
        return job;
    }

    private async reconcileScheduleInternal(scheduleId: string): Promise<void> {
        const schedule = await this.deps.store.getSchedule(scheduleId);
        if (!schedule || schedule.status !== 'active' || schedule.nextRunAt === undefined) return;
        if (!this.deps.kernel || !this.deps.sessionRepository) return;
        const kernelSessionId = schedulerSessionId(schedule.ownerId);
        await this.deps.sessionRepository.ensureSession(kernelSessionId, 'Superadmin schedule');
        await this.deps.prepareSession?.(kernelSessionId);
        if (this.deps.acquireLease && !await this.deps.acquireLease(kernelSessionId)) {
            throw new FSError('EBUSY', 'Superadmin scheduler lease unavailable');
        }
        const session = await this.deps.kernel.openSession(kernelSessionId, sessionDirectoryStorage(kernelSessionId));
        const task = await session.submit({
            program: SCHEDULE_PROGRAM_REF,
            requestId: `superadmin-sched-${schedule.scheduleId}-${schedule.controlRevision}-${schedule.nextRunAt}`,
            input: {
                scheduleId: schedule.scheduleId,
                ownerId: schedule.ownerId,
                controlRevision: schedule.controlRevision,
                nextRunAt: schedule.nextRunAt,
            },
            deferStart: true,
        });
        const status = (await task.status()).task.status;
        if (status === 'created') await task.start();
    }

    private async cancelScheduleTasks(scheduleId: string, revision: number): Promise<void> {
        if (!this.deps.kernel) return;
        const schedule = await this.deps.store.getSchedule(scheduleId);
        if (!schedule) return;
        const kernelSessionId = schedulerSessionId(schedule.ownerId);
        const tasks = await this.deps.kernel.listSessionTasks(kernelSessionId).catch(() => []);
        for (const row of tasks) {
            if (row.program.kind === SCHEDULE_PROGRAM_REF.kind && !['succeeded', 'failed', 'cancelled'].includes(row.status)) {
                const input = row.input as Partial<SuperadminTimerInput> | undefined;
                if (input?.scheduleId === scheduleId && input.controlRevision === revision) {
                    await this.deps.kernel.cancel(kernelSessionId, row.id, `cancel-${scheduleId}-${revision}`).catch(() => {});
                }
            }
        }
    }

    private async emitNotification(
        scheduleId: string,
        revision: number,
        stage: string,
        resourceId: string,
        level: 'info' | 'error',
    ): Promise<void> {
        const dedupKey = `superadmin:${scheduleId}:${revision}:${stage}`;
        if (this.notifiedKeys.has(dedupKey)) return;
        this.notifiedKeys.add(dedupKey);
        if (!this.deps.events) return;
        await this.deps.events.journal.append(dedupKey, {
            type: 'superadmin.schedule.alert',
            resourceId,
            operationId: dedupKey,
            notification: level,
        }).catch(() => {});
    }

    private async syncHostIndex(): Promise<void> {
        if (!this.deps.hostPort.updateScheduleIndex) return;
        const [schedules, runs] = await Promise.all([this.deps.store.listSchedules(), this.deps.store.listActiveRuns()]);
        const activeCount = schedules.filter(row => row.status === 'active').length;
        const pendingRuns = runs.length;
        await this.deps.hostPort.updateScheduleIndex(activeCount, pendingRuns).catch(() => {});
    }
}

export function schedulerSessionId(ownerId: string): string {
    return 'superadmin-schedule-' + sha256HexSync(ownerId);
}

function validateAndComputeInitialRunAt(trigger: SuperadminScheduleTrigger, now: number, minIntervalMs: number): number {
    if (trigger.kind === 'once') {
        const runAt = Date.parse(trigger.runAtUtc);
        if (!Number.isFinite(runAt)) throw new FSError('EINVAL', 'Invalid runAtUtc timestamp');
        return runAt;
    }
    if (!Number.isSafeInteger(trigger.intervalMs) || trigger.intervalMs < minIntervalMs) {
        throw Object.assign(
            new FSError('EINVAL', `Schedule interval must be at least ${minIntervalMs}ms`),
            { remoteCode: 'SCHEDULE_INTERVAL_TOO_SHORT' },
        );
    }
    const startAt = trigger.startAtUtc ? Date.parse(trigger.startAtUtc) : now + trigger.intervalMs;
    if (!Number.isFinite(startAt)) throw new FSError('EINVAL', 'Invalid startAtUtc timestamp');
    if (trigger.expiresAtUtc && !Number.isFinite(Date.parse(trigger.expiresAtUtc))) {
        throw new FSError('EINVAL', 'Invalid expiresAtUtc timestamp');
    }
    return startAt;
}

function computeNextRunAt(
    trigger: SuperadminScheduleTrigger,
    now: number,
    lastScheduledAt: number | undefined,
    minIntervalMs: number,
): number | undefined {
    if (trigger.kind === 'once') {
        const runAt = Date.parse(trigger.runAtUtc);
        return Number.isFinite(runAt) && (lastScheduledAt === undefined || runAt > lastScheduledAt) ? runAt : undefined;
    }
    const step = Math.max(trigger.intervalMs, minIntervalMs);
    let candidate = (lastScheduledAt ?? now) + step;
    if (candidate <= now) {
        // Coalesce missed offline slots to at most the next valid aligned slot.
        const missed = Math.floor((now - candidate) / step);
        candidate += missed * step;
    }
    if (trigger.expiresAtUtc) {
        const expiresAt = Date.parse(trigger.expiresAtUtc);
        if (Number.isFinite(expiresAt) && candidate > expiresAt) return undefined;
    }
    return candidate;
}

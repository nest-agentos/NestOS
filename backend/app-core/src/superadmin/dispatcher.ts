import { createModuleLogger, diagnosticContext, randomUUID } from '@nestos/common';
import { FSError } from '@nestos/vfs-core';
import {taskExecutionStat} from '@nestos/durable-kernel';
import {folderBrowserPath, remoteSessionPath} from '@nestos/app-contracts';
import type { ISessionRepository, SubmissionReceipt, SubmissionRequest } from '@nestos/llm-session/contracts';
import type { KernelViewPort } from '@nestos/durable-kernel/contracts';
import type {
    ResourceRef,
    SuperadminRunRecord,
    SuperadminRunStage,
} from '@nestos/app-contracts/superadmin';
import type { LocalApplicationServices } from '@nestos/app-contracts/services';
import type { ProjectFolder, ProjectService } from '../projects/project-service';
import { createSessionDraft } from '../session/create-session-draft';
import { sessionResponse } from '../session/session-response';
import { submitSession } from '../session/submit-session';
import type { SuperadminAuthorizer } from './authorization';
import type { SuperadminHostPort } from './host-port';
import type { SuperadminStore } from './store';
import {requireDispatchEnvironment, resolveProjectTarget} from './project-target';
import type {HarnessSession} from '@nestos/cells-driver';
import {auditTarget, recordSuperadminAudit} from './audit';

const log = createModuleLogger('superadmin-dispatch');

export interface DispatchSessionParams {
    operationId: string;
    target: ResourceRef;
    prompt: string;
    title?: string;
    profileId?: string;
    agentId?: string;
    gitCommit?: string;
    unattended?: boolean;
    readonlyIsolated?: boolean;
    executionTimeoutMs?: number;
    scheduleId?: string;
    scheduleRevision?: number;
    scheduledAt?: number;
    expectedProjectBinding?: string;
    expectedAuthorizationRevision?: number;
}

export interface SuperadminDispatcherDeps {
    authorizer: SuperadminAuthorizer;
    hostPort: SuperadminHostPort;
    store: SuperadminStore;
    projects: ProjectService;
    sessionRepository: ISessionRepository;
    kernel: KernelViewPort;
    localServices: () => LocalApplicationServices;
    onChanged?: (kind: 'run', resourceId: string) => void;
}

/** Unified dispatch, receipt reconciliation, managed cancellation, and abandonment for local and Cells/DSH runs. */
export class SuperadminDispatcher {
    private dispatchQueue = Promise.resolve<unknown>(undefined);
    private readonly sending = new Set<string>();

    constructor(private readonly deps: SuperadminDispatcherDeps) {}

    dispatchSession(params: DispatchSessionParams): Promise<SuperadminRunRecord> {
        const work = this.dispatchQueue.then(() => this.dispatch(params));
        this.dispatchQueue = work.catch(() => {});
        return work;
    }

    private async dispatch(params: DispatchSessionParams): Promise<SuperadminRunRecord> {
        const now = Date.now();
        await this.checkDispatchAuthorization(params);
        const target = await resolveProjectTarget(this.deps.projects, params.target, this.deps.hostPort.actorId);
        const {project, remote} = target;
        if (params.expectedProjectBinding && target.binding !== params.expectedProjectBinding) throw new FSError('ECONFLICT', 'Project binding changed');
        requireDispatchEnvironment(target, Boolean(params.scheduleId || params.unattended), params.gitCommit);

        const runId = randomUUID();
        const reservedSessionId = remote ? undefined : randomUUID();
        const timeoutMs = params.executionTimeoutMs ?? this.deps.hostPort.limits?.defaultExecutionTimeoutMs ?? 30 * 60 * 1000;
        let run: SuperadminRunRecord = {
            runId,
            scheduleId: params.scheduleId,
            scheduleRevision: params.scheduleRevision,
            ownerId: this.deps.hostPort.actorId,
            operationId: params.operationId,
            scheduledAt: params.scheduledAt ?? now,
            createdAt: now,
            updatedAt: now,
            target: target.ref,
            projectBinding: target.binding,
            profileId: params.profileId,
            reservedSessionId,
            stage: 'reserved',
            executionDeadlineAt: now + timeoutMs,
            slotHeld: true,
        };
        this.sending.add(runId);
        try {
            const reserved = await this.deps.store.reserveRun(run);
            if (!reserved.created) return reserved.run;
            this.deps.onChanged?.('run', runId);
            return await this.sendReserved(run, project, remote, params);
        } finally {
            this.sending.delete(runId);
        }
    }

    private async sendReserved(run: SuperadminRunRecord, project: ProjectFolder, remote: boolean, params: DispatchSessionParams): Promise<SuperadminRunRecord> {
        const {runId, createdAt} = run;
        try {
            await this.checkDispatchAuthorization(params);
            const active = (await this.deps.store.listActiveRuns()).filter(row => row.runId !== runId);
            if (active.length >= (this.deps.hostPort.limits?.maxInFlightRuns ?? 4)) throw new FSError('EBUSY', 'Concurrent run limit reached');
            run = await this.deps.store.updateRun(runId, current => ({...(current ?? run), stage: 'submitting', updatedAt: Date.now()}));
            if (remote) {
                run = await this.dispatchRemoteDsh(run, project, params);
            } else {
                run = await this.dispatchLocalSession(run, project, params);
            }
            this.deps.onChanged?.('run', runId);
            await this.auditDispatch(run, createdAt);
            return run;
        } catch (error) {
            const code = extractErrorCode(error, 'SUPERADMIN_DISPATCH_UNKNOWN');
            const unknown = isAmbiguousTransportError(error);
            const nextStage: SuperadminRunStage = unknown ? 'unknown' : 'failed';
            const updated = await this.deps.store.updateRun(runId, current => ({
                ...(current ?? run),
                stage: nextStage,
                errorCode: code,
                errorMessage: error instanceof Error ? error.message : 'Dispatch failed',
                slotHeld: unknown,
                updatedAt: Date.now(),
            }));
            this.deps.onChanged?.('run', runId);
            await this.auditDispatch(updated, createdAt);
            log.warn('superadmin.dispatch.failed', {
                ...diagnosticContext(),
                operation: 'superadmin.dispatch',
                operationId: params.operationId,
                runId,
                stage: nextStage,
                result: 'failure',
                code,
                durationMs: Date.now() - createdAt,
            });
            return updated;
        }
    }

    private auditDispatch(run: SuperadminRunRecord, started: number): Promise<void> {
        return recordSuperadminAudit(this.deps.hostPort, {event: 'superadmin.dispatch', operation: 'superadmin.dispatch',
            operationId: run.operationId, runId: run.runId, scheduleId: run.scheduleId, sessionId: run.targetSessionId,
            initiatorId: run.ownerId, ...auditTarget(run.target), stage: 'dispatch', result: run.stage, code: run.errorCode,
            durationMs: Date.now() - started});
    }

    private async checkDispatchAuthorization(params: DispatchSessionParams): Promise<void> {
        const revision = await this.deps.authorizer.require({capability: 'operate', target: params.target, operation: 'superadmin.dispatch'});
        if (params.expectedAuthorizationRevision !== undefined && revision !== params.expectedAuthorizationRevision) {
            throw new FSError('EACCES', 'Dispatch authorization changed');
        }
    }

    private async dispatchLocalSession(
        run: SuperadminRunRecord,
        project: ProjectFolder,
        params: DispatchSessionParams,
    ): Promise<SuperadminRunRecord> {
        run = await this.prepareLocalSession(run, project, params);
        const request = localSubmission(run, params, this.deps.hostPort.actorId);
        await this.checkDispatchAuthorization(params);
        await this.verifyRunTarget(run);
        const receipt: SubmissionReceipt = await submitSession(this.deps.localServices(), request);
        const accepted = receipt.status === 'accepted';
        return this.deps.store.updateRun(run.runId, current => ({
            ...(current ?? run),
            stage: accepted ? 'accepted' : 'unknown',
            errorCode: accepted ? undefined : 'SUBMISSION_STATUS_UNKNOWN',
            slotHeld: true,
            updatedAt: Date.now(),
        }));
    }

    private async prepareLocalSession(run: SuperadminRunRecord, project: ProjectFolder, params: DispatchSessionParams) {
        const sessionId = run.reservedSessionId ?? randomUUID();
        const title = params.title?.trim() || `Superadmin: ${project.name}`;
        await createSessionDraft(this.deps.projects, this.deps.sessionRepository, {
            sessionId,
            branchName: 'main',
            title,
            inputText: params.prompt,
            source: { projectFolder: project.path },
        });
        const manifest = await this.deps.sessionRepository.getManifest(sessionId);
        const folder = manifest.folder ?? project.path + '/@sessions';
        return this.deps.store.updateRun(run.runId, current => ({
            ...(current ?? run),
            targetSessionId: sessionId,
            targetSessionUrl: `#/workbench/${encodeURIComponent(`${folderBrowserPath(folder)}/${sessionId}`)}`,
            updatedAt: Date.now(),
        }));
    }

    private async dispatchRemoteDsh(
        run: SuperadminRunRecord,
        project: ProjectFolder,
        params: DispatchSessionParams,
    ): Promise<SuperadminRunRecord> {
        const remote = this.deps.projects.remoteMounts;
        if (!remote) throw new FSError('ECAPABILITY', 'Cells remote mounts are unavailable');
        const client = await remote.projectHarness(project.project.id, { timeoutMs: 10000 });
        try {
            const descriptor = await client.profiles({ timeoutMs: 5000 });
            const profile = params.profileId
                ? descriptor.profiles.find(p => p.id === params.profileId && p.projectRuntime)
                : descriptor.profiles.find(p => p.projectRuntime);
            if (!profile) throw new FSError('ECAPABILITY', `DSH profile unavailable: ${params.profileId ?? 'default'}`);
            if (profile.workspaces.length !== 1) throw new FSError('ECAPABILITY', 'A unique Cells workspace is required');
            await this.deps.store.updateRun(run.runId, current => ({...(current ?? run), profileId: profile.id}));

            await this.checkDispatchAuthorization(params);
            await this.verifyRunTarget(run);
            const created = await client.create(profile.id, profile.workspaces[0].id, {
                requestId: `${params.operationId}:create`,
                timeoutMs: 10000,
            });
            const sessionUrl = `#/workbench/${encodeURIComponent(remoteSessionPath(project.path, profile.id, created.session.id))}`;
            await this.deps.store.updateRun(run.runId, current => ({
                ...(current ?? run), profileId: profile.id, targetSessionId: created.session.id, targetSessionUrl: sessionUrl,
            }));
            await this.checkDispatchAuthorization(params);
            const turn = await client.turn(profile.id, created.session.id, params.prompt, {
                requestId: params.operationId,
                timeoutMs: 15000,
            });
            return this.deps.store.updateRun(run.runId, current => ({
                ...(current ?? run),
                profileId: profile.id,
                targetSessionId: created.session.id,
                targetSessionUrl: sessionUrl,
                targetTurnId: turn.turnId,
                stage: turn.turnId ? 'accepted' : 'unknown',
                slotHeld: true,
                updatedAt: Date.now(),
            }));
        } finally {
            await client.close();
        }
    }

    async reconcileRun(runId: string): Promise<SuperadminRunRecord> {
        await this.deps.authorizer.require({ capability: 'view', operation: 'superadmin.run.reconcile' });
        return this.reconcileOwnedRun(runId);
    }

    async reconcileOwnedRun(runId: string): Promise<SuperadminRunRecord> {
        const run = await this.deps.store.getRun(runId);
        if (!run) throw new FSError('ENOENT', `Run not found: ${runId}`);
        if (run.ownerId !== this.deps.hostPort.actorId && !this.deps.hostPort.isAdmin) {
            throw new FSError('EACCES', 'Cannot reconcile another user run');
        }
        if (!run.slotHeld || this.sending.has(run.runId)) return run;
        const now = Date.now();
        if (run.stage === 'reserved') {
            return this.deps.store.updateRun(runId, current => {
                if (!current || current.stage !== 'reserved') return current ?? run;
                return {...current, stage: 'failed', slotHeld: false, errorCode: 'DISPATCH_NOT_STARTED', updatedAt: now};
            });
        }
        await this.verifyRunTarget(run);
        if (run.target.scope.startsWith('cells:')) {
            return this.reconcileRemoteRun(run, now);
        }
        return this.reconcileLocalRun(run, now);
    }

    private async reconcileLocalRun(run: SuperadminRunRecord, now: number): Promise<SuperadminRunRecord> {
        const sessionId = run.targetSessionId ?? run.reservedSessionId;
        if (!sessionId) {
            return this.deps.store.updateRun(run.runId, current => ({
                ...(current ?? run),
                lastReconciledAt: now,
                updatedAt: now,
            }));
        }
        try {
            const response = await sessionResponse(this.deps.sessionRepository, sessionId, { branch: 'main', operationId: run.operationId });
            const tasks = await this.deps.kernel.listSessionTasks(sessionId);
            const roots = tasks.filter(task => task.labels?.roundId === response?.roundId && response?.roundId !== undefined);
            const interactions = await this.deps.kernel.listSessionPendingInteractionTasks(sessionId);
            const waiting = roots.some(root => interactions.some(task => task.id === root.id || task.labels?.roundId === response?.roundId));
            const settled = roots.length > 0 && roots.every(task => taskExecutionStat(task, tasks).settled);
            let stage: SuperadminRunStage = run.stage;
            let slotHeld = run.slotHeld;
            if (settled && response?.status === 'completed') { stage = 'succeeded'; slotHeld = false; }
            else if (settled && response?.status === 'failed') { stage = 'failed'; slotHeld = false; }
            else if (settled && response?.status === 'cancelled') { stage = 'cancelled'; slotHeld = false; }
            else if (waiting) { stage = 'waiting_approval'; slotHeld = true; }
            else if (response) { stage = 'running'; slotHeld = true; }
            const updated = await this.deps.store.updateRun(run.runId, current => ({
                ...(current ?? run),
                targetSessionId: sessionId,
                stage,
                slotHeld,
                approvalDeadlineAt: approvalDeadline(current ?? run, stage, now),
                lastReconciledAt: now,
                updatedAt: now,
            }));
            this.deps.onChanged?.('run', run.runId);
            return updated;
        } catch (error) {
            return this.deps.store.updateRun(run.runId, current => ({
                ...(current ?? run),
                errorCode: extractErrorCode(error, 'RECONCILE_FAILED'),
                lastReconciledAt: now,
                updatedAt: now,
            }));
        }
    }

    private async reconcileRemoteRun(run: SuperadminRunRecord, now: number): Promise<SuperadminRunRecord> {
        const remote = this.deps.projects.remoteMounts;
        if (!remote) throw new FSError('ECAPABILITY', 'Cells remote mounts are unavailable');
        const profileId = run.profileId;
        if (!profileId) return run;
        const client = await remote.projectHarness(run.target.id, { timeoutMs: 10000 });
        try {
            const creation = run.targetSessionId ? undefined : await client.operation(profileId, `${run.operationId}:create`, {timeoutMs: 5000});
            const nativeSessionId = run.targetSessionId ?? createdSessionId(creation?.result);
            if (!nativeSessionId) {
                return this.updateRemoteRun(run, now, creation?.outcome === 'not-committed' ? 'failed' : 'unknown');
            }
            const receipt = await client.operation(profileId, run.operationId, { timeoutMs: 5000 });
            if (receipt.outcome === 'not-committed') {
                return this.updateRemoteRun(run, now, 'failed', nativeSessionId, undefined, receipt.code ?? 'REMOTE_NOT_COMMITTED');
            }
            const turnId = run.targetTurnId ?? outcomeId(receipt.result, 'turnId');
            if (!turnId || !client.inspect) return this.updateRemoteRun(run, now, 'unknown', nativeSessionId, turnId);
            const {session} = await client.inspect(profileId, nativeSessionId, {timeoutMs: 5000});
            return this.updateRemoteRun(run, now, nativeStage(session, turnId), nativeSessionId, turnId);
        } finally {
            await client.close();
        }
    }

    private async updateRemoteRun(run: SuperadminRunRecord, now: number, stage: SuperadminRunStage, sessionId?: string, turnId?: string, code?: string) {
        const target = await this.verifyRunTarget(run);
        const updated = await this.deps.store.updateRun(run.runId, current => {
            if (current && !current.slotHeld) return current;
            return {...(current ?? run), stage, slotHeld: !['succeeded', 'failed', 'cancelled'].includes(stage),
                targetSessionId: sessionId ?? run.targetSessionId, targetTurnId: turnId ?? run.targetTurnId,
                targetSessionUrl: sessionId && run.profileId ? `#/workbench/${encodeURIComponent(remoteSessionPath(target.project.path, run.profileId, sessionId))}` : run.targetSessionUrl,
                approvalDeadlineAt: approvalDeadline(current ?? run, stage, now),
                errorCode: code ?? (stage === 'unknown' ? 'REMOTE_TURN_UNCONFIRMED' : undefined), lastReconciledAt: now, updatedAt: now};
        });
        this.deps.onChanged?.('run', run.runId);
        return updated;
    }

    private async verifyRunTarget(run: SuperadminRunRecord) {
        const target = await resolveProjectTarget(this.deps.projects, run.target, this.deps.hostPort.actorId);
        if (!run.projectBinding || run.projectBinding !== target.binding) throw new FSError('ECONFLICT', 'Original project binding cannot be verified');
        return target;
    }

    async cancelRun(runId: string): Promise<SuperadminRunRecord> {
        await this.deps.authorizer.require({ capability: 'operate', operation: 'superadmin.run.cancel' });
        return this.cancelOwnedRun(runId);
    }

    async cancelOwnedRun(runId: string): Promise<SuperadminRunRecord> {
        const run = await this.deps.store.getRun(runId);
        if (!run || run.ownerId !== this.deps.hostPort.actorId) throw new FSError('ENOENT', 'Run not found or unauthorized');
        if (!run.slotHeld || this.sending.has(run.runId)) return run;
        await this.verifyRunTarget(run);
        const now = Date.now();
        const controlOperationId = run.controlOperationId ?? randomUUID();
        await this.deps.store.updateRun(runId, current => ({
            ...(current ?? run),
            controlOperationId,
            cancelRequestedAt: now,
            updatedAt: now,
        }));

        if (run.target.scope.startsWith('cells:')) {
            return this.cancelRemoteRun(run, controlOperationId, now);
        }
        return this.cancelLocalRun(run, controlOperationId);
    }

    private async cancelLocalRun(run: SuperadminRunRecord, controlOperationId: string): Promise<SuperadminRunRecord> {
        const sessionId = run.targetSessionId ?? run.reservedSessionId;
        const observed = sessionId && await this.stopLocalTurn(run, sessionId, controlOperationId).catch(() => false)
            ? await this.reconcileLocalRun(run, Date.now()) : undefined;
        const stage = observed && !observed.slotHeld ? observed.stage : 'unknown';
        const updated = await this.deps.store.updateRun(run.runId, current => ({
            ...(current ?? run),
            controlOperationId,
            stage,
            slotHeld: stage === 'unknown',
            lastReconciledAt: Date.now(),
            updatedAt: Date.now(),
            ...(stage === 'unknown' ? {errorCode: 'CANCEL_UNCONFIRMED', errorMessage: 'Cancellation requested; target result is not confirmed'} : {}),
        }));
        this.deps.onChanged?.('run', run.runId);
        return updated;
    }

    private async stopLocalTurn(run: SuperadminRunRecord, sessionId: string, controlOperationId: string): Promise<boolean> {
        const response = await sessionResponse(this.deps.sessionRepository, sessionId, {branch: 'main', operationId: run.operationId});
        if (!response) return false;
        const tasks = await this.deps.kernel.listSessionTasks(sessionId);
        const roots = tasks.filter(task => task.labels?.roundId === response.roundId);
        for (const task of roots) {
            if (!taskExecutionStat(task, tasks).settled) {
                await this.deps.kernel.cancel(sessionId, task.id, 'Superadmin run cancellation', {requestId: controlOperationId});
            }
        }
        const after = await this.deps.kernel.listSessionTasks(sessionId);
        return roots.length > 0 && roots.every(root => {
            const task = after.find(row => row.id === root.id);
            return task && taskExecutionStat(task, after).settled;
        });
    }

    private async cancelRemoteRun(run: SuperadminRunRecord, controlOperationId: string, now: number): Promise<SuperadminRunRecord> {
        const remote = this.deps.projects.remoteMounts;
        if (!remote) throw new FSError('ECAPABILITY', 'Cells remote mounts are unavailable');
        const profileId = run.profileId;
        if (!profileId) return run;
        const client = await remote.projectHarness(run.target.id, { timeoutMs: 10000 });
        try {
            if (run.targetSessionId && run.targetTurnId && client.inspect) {
                const session = (await client.inspect(profileId, run.targetSessionId, {timeoutMs: 5000})).session;
                if (session.activeTurnId === run.targetTurnId) {
                    await client.interrupt(profileId, run.targetSessionId, run.targetTurnId, {requestId: controlOperationId, timeoutMs: 5000}).catch(() => {});
                }
            }
        } finally {
            await client.close();
        }
        return this.reconcileRemoteRun(run, now);
    }

    async abandonRun(runId: string, reason: string): Promise<SuperadminRunRecord> {
        await this.deps.authorizer.require({ capability: 'admin-host', operation: 'superadmin.run.abandon' });
        const run = await this.deps.store.getRun(runId);
        if (!run) throw new FSError('ENOENT', `Run not found: ${runId}`);
        if (!reason.trim()) throw new FSError('EINVAL', 'An abandonment reason is required');
        const now = Date.now();
        const updated = await this.deps.store.updateRun(runId, current => ({
            ...(current ?? run),
            stage: 'unknown',
            abandonedReason: reason.trim(),
            abandonedBy: this.deps.hostPort.actorId,
            abandonedAt: now,
            slotHeld: true,
            updatedAt: now,
        }));
        this.deps.onChanged?.('run', runId);
        return updated;
    }
}

function outcomeId(result: unknown, key: string): string | undefined {
    if (!result || typeof result !== 'object') return;
    const value = (result as Record<string, unknown>)[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function createdSessionId(result: unknown): string | undefined {
    if (result && typeof result === 'object') return outcomeId((result as {session?: unknown}).session, 'id');
}

function nativeStage(session: HarnessSession, turnId: string): SuperadminRunStage {
    if (session.activeTurnId === turnId) {
        return session.status === 'waiting' || session.statusDetails?.activeFlags?.includes('waitingOnApproval') ? 'waiting_approval' : 'running';
    }
    if (session.activeTurnId || session.lastTurnId !== turnId || session.writerLock?.status !== 'not-held') return 'unknown';
    if (session.lastTurnResult === 'completed') return 'succeeded';
    return session.lastTurnResult ?? 'unknown';
}

function approvalDeadline(run: SuperadminRunRecord, stage: SuperadminRunStage, now: number): number | undefined {
    if (stage !== 'waiting_approval') return undefined;
    return run.approvalDeadlineAt ?? Math.min(run.executionDeadlineAt ?? Infinity, now + 10 * 60_000);
}

function localSubmission(run: SuperadminRunRecord, params: DispatchSessionParams, actorId: string): SubmissionRequest {
    return {
        expectedSessionId: run.targetSessionId,
        expectedBranch: 'main',
        target: {kind: 'agent', id: params.agentId || 'default'},
        source: {kind: 'composer', text: params.prompt, attachments: [], values: {}},
        submission: {id: params.operationId, source: {kind: 'superadmin', ownerId: actorId, id: run.target.id}},
        overrides: {executionMode: 'agent'},
    };
}

function extractErrorCode(error: unknown, fallback: string): string {
    const code = (error as { remoteCode?: string; code?: string })?.remoteCode ?? (error as { code?: string })?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}

function isAmbiguousTransportError(error: unknown): boolean {
    const outcome = (error as {outcome?: string})?.outcome;
    if (outcome) return outcome !== 'not-committed';
    const code = extractErrorCode(error, '');
    if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EIO', 'SUBMISSION_STATUS_UNKNOWN'].includes(code)) return true;
    return (error as { outcome?: string })?.outcome === 'unknown';
}

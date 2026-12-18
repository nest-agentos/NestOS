import type {ArchiveAction,ResourceDelegation} from '../resource-gateway/contracts';
import { createModuleLogger, diagnosticContext, randomUUID, sha256HexSync } from '@nestos/common';
import { FSError } from '@nestos/vfs-core';
import {SUPERADMIN_ACTIONS} from '@nestos/app-contracts/superadmin';
import type {
    PendingConfirmationRecord,
    ResourceRef,
    SuperadminActionName,
    SuperadminActionProposalInput,
    SuperadminActionReceipt,
    SuperadminBatchItemRecord,
    SuperadminBatchProposalInput,
    SuperadminConfirmRequest,
    SuperadminOperationReceipt,
    SuperadminScheduleInput,
    SuperadminSwarmProjectRequest,
    SuperadminRunRecord,
} from '@nestos/app-contracts/superadmin';
import type { ProjectService } from '../projects/project-service';
import type { SuperadminAuthorizer } from './authorization';
import type { SuperadminDispatcher } from './dispatcher';
import type { SuperadminHostPort } from './host-port';
import type { SuperadminStore } from './store';
import {requireDispatchEnvironment, resolveProjectTarget} from './project-target';
import type {ISessionRepository} from '@nestos/llm-session/contracts';
import type {SuperadminManagedAction} from './action-modules';
import {auditErrorCode, auditTarget, recordSuperadminAudit} from './audit';

const log = createModuleLogger('superadmin-confirm');

import {CONFIRMATION_TTL_MS,proposalDigest} from '../kanban/proposal-confirmation';
const MAX_BATCH_SIZE = 50;
const ALLOWED_ACTIONS = new Set<SuperadminActionName>(SUPERADMIN_ACTIONS);

const FORBIDDEN_PARAM_KEYS = new Set(['rpcMethod', 'rpcUrl', 'shell', 'command', 'argv', 'url', 'endpoint', 'credential', 'token']);

export interface SuperadminScheduleController {
    createFromProposal(input: SuperadminScheduleInput, authRevision: number): Promise<{ scheduleId: string }>;
    pause(scheduleId: string, expectedControlRevision?: number): Promise<{ scheduleId: string }>;
    resume(scheduleId: string, expectedControlRevision?: number, authRevision?: number): Promise<{ scheduleId: string }>;
    cancel(scheduleId: string, expectedControlRevision?: number): Promise<{ scheduleId: string }>;
    runNow(scheduleId: string, operationId: string): Promise<SuperadminRunRecord>;
}

export interface SuperadminConfirmationDeps {
    authorizer: SuperadminAuthorizer;
    hostPort: SuperadminHostPort;
    store: SuperadminStore;
    projects: ProjectService;
    dispatcher: SuperadminDispatcher;
    schedules: () => SuperadminScheduleController;
    actions: {getAction(id: string): SuperadminManagedAction | undefined};
    sessions?: Pick<ISessionRepository, 'getManifest'>;
    checkSource?(sessionId:string,branch:string):Promise<void>;
    stopSession?: (id: string) => Promise<void>;
    onChanged?: (kind: 'confirmation', resourceId: string, proposal?: PendingConfirmationRecord) => void;
    onArchiveChanged?: (operationId: string, stage: 'admitted' | 'settled') => Promise<void>;
}

type ReceiptListener = (receipt: SuperadminActionReceipt) => void;
type ConfirmationJob = {completion: Promise<SuperadminActionReceipt>; admission: Promise<SuperadminActionReceipt>};
type FrozenMailTarget = {target: ResourceRef; title: string; revision: string};
type ProposalInput = {
    action: SuperadminActionName; targets: ResourceRef[]; params?: Record<string, unknown>;
    delegation?: ResourceDelegation;
    sessionId?: string; summary?: string; isBatch: boolean; frozenTrash?: boolean; collectionBranch?: string; mailSnapshot?: readonly FrozenMailTarget[];
};

/** Host-owned proposal, freeze, confirmation, and batch execution coordinator. */
export class SuperadminConfirmationService {
    private readonly inflightConfirm = new Map<string, ConfirmationJob>();

    constructor(private readonly deps: SuperadminConfirmationDeps) {}

    async propose(input: SuperadminActionProposalInput): Promise<PendingConfirmationRecord> {
        return this.createProposal({
            action: input.action,
            targets: [input.target],
            params: input.params,
            sessionId: input.sessionId,
            summary: input.summary,
            isBatch: false,
        });
    }

    async proposeBatch(input: SuperadminBatchProposalInput): Promise<PendingConfirmationRecord> {
        if (input.queryComplete === false) {
            throw Object.assign(
                new FSError('EINVAL', input.incompleteReason ?? 'Query result is incomplete; narrow filters or select explicit targets'),
                { remoteCode: 'BATCH_QUERY_INCOMPLETE' },
            );
        }
        if (!Array.isArray(input.targets) || input.targets.length === 0) {
            throw new FSError('EINVAL', 'Batch action requires at least one target');
        }
        if (input.targets.length > MAX_BATCH_SIZE) {
            throw Object.assign(
                new FSError('EINVAL', `Batch exceeds maximum size (${MAX_BATCH_SIZE}); narrow your selection`),
                { remoteCode: 'BATCH_LIMIT_EXCEEDED' },
            );
        }
        return this.createProposal({
            action: input.action,
            targets: input.targets,
            params: input.params,
            sessionId: input.sessionId,
            summary: input.summary,
            isBatch: true,
        });
    }

    proposeArchive(sessionId:string,action:ArchiveAction,targets:ResourceRef[],archived:boolean,delegation:ResourceDelegation) {
        if (!targets.length || targets.length>MAX_BATCH_SIZE || new Set(targets.map(t=>t.id)).size!==targets.length)
            throw new FSError('EINVAL','Invalid archive selection');
        if (typeof archived!=='boolean' || delegation.scope!==action+'.propose' ||
            targets.some(t=>t.scope!=='user:'+this.deps.hostPort.actorId || t.parentId!==sessionId))
            throw new FSError('EACCES','Invalid archive delegation');
        return this.createProposal({sessionId,targets,action,params:{archived},delegation,isBatch:true});
    }

    proposeGmailTrash(sessionId:string,targets:ResourceRef[],delegation?:ResourceDelegation) {
        if (!targets.length || targets.length>MAX_BATCH_SIZE || new Set(targets.map(t=>t.id)).size!==targets.length)
            throw new FSError('EINVAL','Invalid frozen Gmail selection');
        return this.createProposal({sessionId,targets,delegation,action:'mail.google',isBatch:true,frozenTrash:true});
    }

    proposeMailSnapshot(sessionId: string, params: Record<string, unknown>, mailSnapshot: readonly FrozenMailTarget[], collectionBranch?: string, delegation?:ResourceDelegation) {
        return this.createProposal({sessionId, params, mailSnapshot, collectionBranch, delegation, action: 'mail.delete', targets: [], isBatch: true});
    }

    async repreviewSwarmProject(request: SuperadminSwarmProjectRequest, sessionId: string, target: ResourceRef,
        swarm: object): Promise<PendingConfirmationRecord> {
        const started = Date.now();
        const authRevision = await this.deps.authorizer.require({capability: 'operate', sessionId, operation: 'superadmin.swarm.repreview'});
        const {targetTitle, decisionReview: _unused, mailPreview: _mail, ...expectedRevisions} = await this.snapshotTargetRevisions('swarm.create', target, authRevision, {});
        const params = {swarm: {...swarm, previewId: randomUUID()}};
        const next = await this.deps.store.updateConfirmation(request.requestId, row => {
            if (!row || row.action !== 'swarm.create' || row.sessionId !== sessionId || row.isBatch || row.items.length !== 1
                || row.initiatorId !== this.deps.hostPort.actorId || row.digest !== request.expectedDigest
                || !['pending', 'expired', 'conflicted'].includes(row.status))
                throw new FSError('ECONFLICT', 'Swarm confirmation changed; reload preview');
            const items: SuperadminBatchItemRecord[] = [{operationId: row.items[0].operationId, target, targetTitle,
                expectedRevisions, status: 'pending'}];
            return {...row, params, items, digest: computeDigest(row.action, items, params), authorizationRevision: authRevision,
                status: 'pending', conflictReason: undefined, expiresAt: Date.now() + CONFIRMATION_TTL_MS};
        });
        await this.auditConfirmation(next, 'preview', 'pending', Date.now() - started);
        this.deps.onChanged?.('confirmation', next.requestId);
        return next;
    }

    async confirm(request: SuperadminConfirmRequest): Promise<SuperadminActionReceipt> {
        const started = Date.now();
        try { return await this.confirmRequested(request); }
        catch (error) {
            const known = await this.deps.store.getConfirmation(request.requestId).catch(() => undefined);
            const record = known?.initiatorId === this.deps.hostPort.actorId ? known : undefined;
            await recordSuperadminAudit(this.deps.hostPort, {event: 'superadmin.confirmation', operation: 'superadmin.confirm',
                operationId: record?.operationId ?? randomUUID(), confirmationId: request.requestId, sessionId: record?.sessionId,
                initiatorId: record?.initiatorId, ...auditTarget(record?.items.length === 1 ? record.items[0].target : undefined),
                stage: 'approve', result: 'failure',
                code: auditErrorCode(error), durationMs: Date.now() - started});
            throw error;
        }
    }

    private async confirmRequested(request: SuperadminConfirmRequest): Promise<SuperadminActionReceipt> {
        await this.deps.authorizer.require({capability: 'operate', operation: 'superadmin.confirm'});
        const record = await this.deps.store.getConfirmation(request.requestId);
        if (!record) throw new FSError('ENOENT', 'Confirmation request not found');
        this.assertActorAllowed(record);
        if (record.digest !== request.expectedDigest || (request.expectedAuthorizationRevision !== undefined
            && request.expectedAuthorizationRevision !== record.authorizationRevision)) {
            throw new FSError('ECONFLICT', 'Confirmation parameters changed; reload preview');
        }
        const job = this.inflightConfirm.get(request.requestId) ?? this.startConfirmation(request);
        return request.background && record.action === 'mail.delete' ? job.admission : job.completion;
    }

    private startConfirmation(request: SuperadminConfirmRequest): ConfirmationJob {
        const key = request.requestId;
        let admitted!: ReceiptListener;
        const accepted = new Promise<SuperadminActionReceipt>(resolve => {admitted = resolve;});
        const completion = this.executeConfirm(request, admitted).finally(() => this.inflightConfirm.delete(key));
        const admission = Promise.race([accepted, completion]);
        const job = {completion, admission};
        this.inflightConfirm.set(key, job);
        void admission.catch(() => {});
        void completion.catch(error => log.warn('superadmin.confirm.execute', {...diagnosticContext(),
            operation: 'superadmin.confirm', requestId: key, stage: 'background', result: 'failure', code: auditErrorCode(error)}));
        return job;
    }

    async recover(backgroundOnly = false): Promise<void> {
        const pending = await this.deps.store.listConfirmations(Infinity, record =>
            record.status === 'confirmed' && !record.receipt && (!backgroundOnly || record.background === true));
        for (const record of pending) {
            await this.confirm({requestId: record.requestId, expectedDigest: record.digest, background: record.background}).catch(() => {});
        }
    }

    async drain(): Promise<void> {
        await Promise.allSettled([...this.inflightConfirm.values()].map(job => job.completion));
    }

    async reject(requestId: string, reason?: string): Promise<PendingConfirmationRecord> {
        const started = Date.now();
        await this.deps.authorizer.require({ capability: 'operate', operation: 'superadmin.confirm.reject' });
        const current = await this.deps.store.getConfirmation(requestId);
        if (!current) throw new FSError('ENOENT', `Confirmation request not found: ${requestId}`);
        this.assertActorAllowed(current);
        if (current.status !== 'pending') return current;
        const updated = await this.deps.store.updateConfirmation(requestId, row => {
            if (!row) throw new FSError('ENOENT', 'Confirmation request missing');
            if (row.status !== 'pending') return row;
            return {
                ...row,
                status: 'rejected',
                rejectedBy: this.deps.hostPort.actorId,
                rejectedAt: Date.now(),
                rejectionReason: reason?.trim() || undefined,
            };
        });
        await this.auditConfirmation(updated, 'reject', 'rejected', Date.now() - started);
        this.deps.onChanged?.('confirmation', requestId);
        return updated;
    }

    private async createProposal(input: ProposalInput): Promise<PendingConfirmationRecord> {
        const started = Date.now();
        try {
            const proposal = await this.freezeProposal(input);
            await this.auditConfirmation(proposal, 'preview', 'pending', Date.now() - started);
            return proposal;
        } catch (error) {
            await recordSuperadminAudit(this.deps.hostPort, {event: 'superadmin.proposal', operation: 'superadmin.propose',
                operationId: randomUUID(), sessionId: input.sessionId, stage: 'preview', result: 'failure',
                code: auditErrorCode(error), durationMs: Date.now() - started});
            throw error;
        }
    }

    private async freezeProposal(input: ProposalInput): Promise<PendingConfirmationRecord> {
        if (!ALLOWED_ACTIONS.has(input.action)) throw new FSError('EINVAL', 'Unsupported superadmin action');
        if (input.action === 'mail.google' && ((input.isBatch && !input.frozenTrash) || !input.sessionId
            || input.targets.some(target=>target.parentId!==input.sessionId)))
            throw new FSError('EACCES', 'Gmail proposal requires its originating Session');
        if (input.action.endsWith('.archive') && !input.delegation)
            throw new FSError('EACCES','Archiving requires an authorized resource proposal');
        const capability = actionCapability(input.action);
        const authRevision = await this.deps.authorizer.require({
            capability,
            sessionId: input.sessionId,
            operation: `superadmin.propose.${input.action}`,
        });
        const params = sanitizeParams(input.action, input.params ?? {});
        if(input.delegation)params.mcpDelegation=input.delegation;
        if(input.mailSnapshot && input.collectionBranch!==undefined)params.collectionBranch=input.collectionBranch;
        const items = await this.freezeTargets(input, authRevision, params);
        if (input.frozenTrash && items.some(item=>item.mailPreview?.action!=='trash'
            || item.mailPreview.account!==items[0].mailPreview?.account)) throw new FSError('EACCES','Only one Gmail trash selection is allowed');
        return this.savePreview(input, params, authRevision, items);
    }

    private async freezeTargets(input: ProposalInput, authRevision: number, params: Record<string, unknown>): Promise<SuperadminBatchItemRecord[]> {
        if (input.mailSnapshot) return input.mailSnapshot.map(({target, title, revision}) => ({operationId: randomUUID(),
            target, targetTitle: title, expectedRevisions: {authorizationRevision: authRevision, controlRevision: revision}, status: 'pending'}));
        const items: SuperadminBatchItemRecord[] = [];
        for (const target of input.targets) {
            const {targetTitle, decisionReview, mailPreview, ...expectedRevisions} = await this.snapshotTargetRevisions(input.action, target, authRevision, params);
            items.push({
                operationId: randomUUID(),
                target: structuredClone(target),
                targetTitle,
                ...(mailPreview && {mailPreview}),
                ...(decisionReview && {decisionReview}),
                expectedRevisions,
                status: 'pending',
            });
        }
        return items;
    }

    private async savePreview(input: ProposalInput, params: Record<string, unknown>, authRevision: number,
        items: SuperadminBatchItemRecord[]): Promise<PendingConfirmationRecord> {
        const now = Date.now();
        const stableProposal = input.delegation || input.mailSnapshot || ['swarm.create', 'mail.google'].includes(input.action);
        const requestId = input.frozenTrash ? sha256HexSync(JSON.stringify(['gmail.trash',input.sessionId,items.map(i=>i.target)]))
            : input.action === 'mail.google' ? sha256HexSync(JSON.stringify([input.action, input.sessionId, items[0].target.id]))
            : stableProposal ? sha256HexSync(JSON.stringify([input.sessionId, authRevision, params,
            items.map(item => item.target)])) : randomUUID();
        const operationId = items.length === 1 ? items[0].operationId : randomUUID();
        const actor = this.deps.hostPort.actorId;
        const digest = computeDigest(input.action, items, params, input.delegation
            ? {requestId,initiatorId:actor,sessionId:input.sessionId,expiresAt:now+CONFIRMATION_TTL_MS} : undefined);
        const record: PendingConfirmationRecord = {
            requestId,
            operationId,
            action: input.action,
            initiatorId: this.deps.hostPort.actorId,
            sessionId: input.sessionId,
            summary: input.action === 'swarm.create' ? input.summary ?? formatSummary(input.action, items) : formatSummary(input.action, items),
            impact: formatImpact(input.action, items, params),
            digest,
            authorizationRevision: authRevision,
            isBatch: input.isBatch,
            items,
            params,
            status: 'pending',
            createdAt: now,
            expiresAt: now + CONFIRMATION_TTL_MS,
        };
        if (stableProposal) {
            const saved = await this.deps.store.updateConfirmation(requestId, current =>
                ((input.action === 'mail.google' || input.delegation) && current) || current?.status === 'pending' && current.expiresAt > now || current?.status === 'confirmed' ? current : record);
            if (saved !== record) return saved;
        } else await this.deps.store.saveConfirmation(record);
        if (input.isBatch && input.action !== 'mail.delete') {
            await this.deps.store.saveBatch({
                batchId: randomUUID(),
                requestId,
                initiatorId: this.deps.hostPort.actorId,
                createdAt: now,
                itemOperationIds: items.map(item => item.operationId),
            });
        }
        this.deps.onChanged?.('confirmation', requestId, record);
        return record;
    }

    private async executeConfirm(request: SuperadminConfirmRequest, admitted: ReceiptListener): Promise<SuperadminActionReceipt> {
        const started = Date.now();
        const authRevision = await this.deps.authorizer.require({ capability: 'operate', operation: 'superadmin.confirm' });
        const current = await this.deps.store.getConfirmation(request.requestId);
        if (!current) throw new FSError('ENOENT', `Confirmation request not found: ${request.requestId}`);
        this.assertActorAllowed(current);

        if (request.expectedDigest !== current.digest || !validPreview(current)) {
            throw new FSError('ECONFLICT', 'Confirmation parameters changed; reload preview');
        }
        if (current.status === 'confirmed' && current.receipt) {
            return current.receipt;
        }
        if (current.status === 'invalidated' || current.authorizationRevision !== authRevision) {
            await this.markInvalidated(current, 'Authorization changed since preview; refresh and preview again');
            throw Object.assign(new FSError('EACCES', 'Authorization changed; confirmation invalidated'), { remoteCode: 'CONFIRMATION_REVOKED' });
        }
        if (current.status === 'expired' || (current.status === 'pending' && Date.now() > current.expiresAt)) {
            await this.markExpired(current);
            throw Object.assign(new FSError('ETIMEDOUT', 'Confirmation request expired; preview again'), { remoteCode: 'CONFIRMATION_EXPIRED' });
        }
        if (current.status !== 'pending' && current.status !== 'confirmed') {
            throw new FSError('ECONFLICT', `Confirmation request is already ${current.status}`);
        }
        if (current.status === 'pending' && current.action === 'kanban.decision.review' && current.items.some(item => !item.decisionReview)) {
            throw new FSError('ECONFLICT', 'Decision contents are missing from this review; preview again');
        }
        if (current.status === 'pending' && current.sessionId) {
            await this.deps.authorizer.require({capability: 'operate', sessionId: current.sessionId, operation: 'superadmin.confirm.source'});
        }
        if (request.expectedAuthorizationRevision !== undefined && request.expectedAuthorizationRevision !== authRevision) {
            throw new FSError('ECONFLICT', 'Authorization revision changed; reload preview');
        }
        if (current.action === 'run.abandon' && !this.deps.hostPort.isAdmin) {
            throw new FSError('EACCES', 'Host administrator role is required to abandon a run');
        }

        const drift = current.isBatch || current.status === 'confirmed' ? undefined : await this.detectRevisionsDrift(current, authRevision);
        if (drift) {
            await this.deps.store.updateConfirmation(current.requestId, row => row && row.digest !== current.digest ? row : ({
                ...(row ?? current), status: 'conflicted', conflictReason: drift,
            }));
            this.deps.onChanged?.('confirmation', current.requestId);
            throw Object.assign(new FSError('ECONFLICT', drift), { remoteCode: 'CONFIRMATION_CONFLICT', latestRevision: authRevision });
        }

        // Recovery must still collect durable results after the issuing grant expires.
        if (current.status === 'pending') await this.checkDelegation(current, 'authorize');
        const approved = await this.approve(current, request, started);
        const admissionError = await this.admitBackground(approved, admitted, started);
        return this.executeBatch(approved, started, admissionError);
    }

    async verifyDelegatedWrite(record: PendingConfirmationRecord) {
        try {await this.checkDelegation(record);}
        catch {
            throw Object.assign(new FSError('EACCES', 'Delegated access denied'), {remoteCode: 'MCP_DELEGATION_DENIED'});
        }
    }

    private async checkDelegation(record: PendingConfirmationRecord, stage?: string, itemId?: string) {
        const grant = record.params.mcpDelegation as ResourceDelegation | undefined;
        if (grant === undefined) return;
        const {hostPort, sessions} = this.deps;
        const sessionId = record.sessionId;
        if (!sessionId || !validPreview(record) || !hostPort.verifyDelegation || !hostPort.recordAudit || record.initiatorId !== hostPort.actorId
            || record.authorizationRevision !== hostPort.authorizationRevision() || !validDelegation(record, grant)
            || (await sessions?.getManifest(sessionId))?.currentBranch !== grant.branch)
            throw new FSError('EACCES', 'Delegated approval is unavailable');
        await this.deps.checkSource?.(sessionId,grant.branch);
        await hostPort.verifyDelegation(sessionId, grant);
        if (!stage) return;
        await hostPort.recordAudit({event:'mcp.operation', operation:record.action, operationId:grant.operationId,
            sessionId, confirmationId:record.requestId, confirmedBy:hostPort.actorId, targetId:itemId,
            clientId:grant.clientId, grantId:grant.grantId, initiatorId:grant.clientId, targetScope:grant.grantId,
            stage, result:'admitted'});
        await hostPort.verifyDelegation(sessionId, grant);
    }

    private async approve(current: PendingConfirmationRecord, request: SuperadminConfirmRequest, started: number) {
        if (current.status === 'confirmed') return current;
        const approved = await this.deps.store.updateConfirmation(current.requestId, row => {
            if (!row || row.status !== 'pending' || row.digest !== request.expectedDigest || !validPreview(row))
                throw new FSError('ECONFLICT', 'Confirmation state changed concurrently');
            return {...row, status: 'confirmed', confirmedBy: this.deps.hostPort.actorId, confirmedAt: Date.now(),
                ...(request.background && row.action === 'mail.delete' && {background: true})};
        });
        await this.auditConfirmation(approved, 'approve', 'approved', Date.now() - started);
        return approved;
    }

    private async admitBackground(record: PendingConfirmationRecord, admitted: ReceiptListener, started: number) {
        if (!record.background) return;
        try {
            const admit = this.deps.actions.getAction(record.action)?.admit;
            if (!admit) throw new FSError('ECAPABILITY', 'Background admission unavailable');
            await admit(record);
        } catch (error) {
            if (error instanceof FSError && ['ECONFLICT', 'ENOENT', 'EINVAL', 'EACCES', 'ECAPABILITY'].includes(error.code)) return error;
            throw error;
        }
        await this.auditConfirmation(record, 'admit', 'accepted', Date.now() - started);
        this.deps.onChanged?.('confirmation', record.requestId);
        await this.deps.onArchiveChanged?.(record.operationId, 'admitted');
        admitted({requestId: record.requestId, operationId: record.operationId, action: record.action,
            status: 'executing', confirmedAt: record.confirmedAt!, confirmedBy: record.confirmedBy!, items: record.items});
    }

    private async executeBatch(current: PendingConfirmationRecord, started: number, admissionError?: FSError): Promise<SuperadminActionReceipt> {
        const results: SuperadminBatchItemRecord[] = [];
        for (const item of current.items) {
            const itemStarted = Date.now();
            const outcome = await this.continueItem(current, item, admissionError);
            results.push(outcome);
            const opReceipt: SuperadminOperationReceipt = {
                operationId: outcome.operationId,
                action: current.action,
                actorId: this.deps.hostPort.actorId,
                status: outcome.status,
                code: outcome.code,
                message: outcome.message,
                target: outcome.target,
                resultRef: outcome.resultRef,
                resultUrl: outcome.resultUrl,
                targetSessionId: outcome.targetSessionId,
                targetSessionUrl: outcome.targetSessionUrl,
                runId: outcome.runId,
                scheduleId: outcome.scheduleId,
                updatedAt: Date.now(),
            };
            await this.deps.store.saveReceipt(opReceipt);
            await this.persistItem(current.requestId, outcome);
            await recordSuperadminAudit(this.deps.hostPort, {event: 'superadmin.item', operation: current.action,
                operationId: outcome.operationId, confirmationId: current.requestId, sessionId: current.sessionId,
                runId: outcome.runId, scheduleId: outcome.scheduleId,
                initiatorId: current.initiatorId, confirmedBy: current.confirmedBy ?? this.deps.hostPort.actorId,
                ...auditTarget(outcome.target), authorizationRevision: current.authorizationRevision,
                stage: 'execute', result: outcome.status, code: outcome.code, durationMs: Date.now() - itemStarted});
        }

        const receipt: SuperadminActionReceipt = {
            requestId: current.requestId,
            operationId: current.operationId,
            action: current.action,
            status: summarizeBatchStatus(results),
            confirmedBy: this.deps.hostPort.actorId,
            confirmedAt: current.confirmedAt ?? Date.now(),
            items: results,
        };
        await this.deps.store.updateConfirmation(current.requestId, row => ({
            ...(row ?? current),
            receipt,
        }));
        this.deps.onChanged?.('confirmation', current.requestId);
        if ((current.action === 'mail.delete' || current.action === 'mail.archive') && results.some(item => item.status === 'succeeded' || item.status === 'unknown')) {
            await this.deps.onArchiveChanged?.(current.operationId, 'settled');
        }
        await this.auditConfirmation({...current, confirmedBy: receipt.confirmedBy}, 'commit', receipt.status, Date.now() - started);
        log.info('superadmin.confirm.executed', {
            ...diagnosticContext(),
            operation: `superadmin.confirm.${current.action}`,
            operationId: current.operationId,
            requestId: current.requestId,
            stage: 'commit',
            result: receipt.status,
            count: results.length,
            durationMs: Date.now() - started,
        });
        return receipt;
    }

    private auditConfirmation(record: PendingConfirmationRecord, stage: string, result: string, durationMs: number): Promise<void> {
        return recordSuperadminAudit(this.deps.hostPort, {event: stage === 'preview' ? 'superadmin.proposal' : 'superadmin.confirmation',
            operation: record.action, operationId: record.operationId, confirmationId: record.requestId, sessionId: record.sessionId,
            initiatorId: record.initiatorId, confirmedBy: record.confirmedBy, authorizationRevision: record.authorizationRevision,
            ...auditTarget(record.items.length === 1 ? record.items[0].target : undefined), stage, result, durationMs, count: record.items.length});
    }

    async googleStatus(record: PendingConfirmationRecord, branch: string) {
        const handler = this.deps.actions.getAction('mail.google');
        const item = record.items[0];
        if (record.action !== 'mail.google' || !record.sessionId || !handler?.reconcile ||
            (await this.deps.sessions?.getManifest(record.sessionId))?.currentBranch !== branch)
            throw new FSError('EACCES','Invalid Gmail operation');
        await handler.inspect(item.target);
        const status = record.status === 'pending' && record.expiresAt <= Date.now() ? 'expired' : record.status;
        if (record.isBatch) return {requestId:record.requestId,status,result:record.receipt?.status,
            items:record.receipt?.items.map(({status,code,resultRef})=>({status,code,id:resultRef?.id}))};
        const receipt = record.receipt?.items[0];
        const result = receipt?.status === 'unknown' ? await handler.reconcile(record,item) : receipt;
        return {requestId:record.requestId,status,result:result?.status,code:result?.code,id:result?.resultRef?.id};
    }

    private async continueItem(record: PendingConfirmationRecord, item: SuperadminBatchItemRecord,
        admissionError?: FSError): Promise<SuperadminBatchItemRecord> {
        if (item.status !== 'pending') return item;
        const receipt = await this.deps.store.getReceipt(item.operationId);
        if (receipt) {
            const {status, code, message, runId, scheduleId, targetSessionId, targetSessionUrl, resultRef, resultUrl} = receipt;
            return {...item, status, code, message, runId, scheduleId, targetSessionId, targetSessionUrl, resultRef, resultUrl};
        }
        if (item.dispatchStarted) {
            const reconcile = this.deps.actions.getAction(record.action)?.reconcile;
            const recovered = await reconcile?.(record, item);
            if (recovered) return recovered;
            const run = await this.deps.store.getRunByOperation(item.operationId);
            return {...item, status: 'unknown', code: 'ACTION_OUTCOME_UNKNOWN', runId: run?.runId,
                targetSessionId: run?.targetSessionId, targetSessionUrl: run?.targetSessionUrl};
        }
        if (admissionError) return {...item, status: admissionError.code === 'ECONFLICT' ? 'conflict' : 'failed',
            code: auditErrorCode(admissionError), message: admissionError.message};
        try {await this.checkDelegation(record, 'dispatch', item.operationId);}
        catch {return {...item, status: 'failed', code: 'MCP_DELEGATION_DENIED'};}
        await this.persistItem(record.requestId, {...item, dispatchStarted: true});
        return this.executeItem(record, item);
    }

    private async persistItem(requestId: string, item: SuperadminBatchItemRecord): Promise<void> {
        await this.deps.store.updateConfirmation(requestId, row => {
            if (!row || row.status !== 'confirmed') throw new FSError('ECONFLICT', 'Confirmation state changed');
            return {...row, items: row.items.map(entry => entry.operationId === item.operationId ? item : entry)};
        });
    }

    private async executeItem(
        record: PendingConfirmationRecord,
        item: SuperadminBatchItemRecord,
    ): Promise<SuperadminBatchItemRecord> {
        const capability = actionCapability(record.action);
        const started = Date.now();
        try {
            const authRevision = await this.deps.authorizer.require({ capability, operation: `superadmin.exec.${record.action}` });
            if (authRevision !== record.authorizationRevision) {
                return { ...item, status: 'conflict', code: 'AUTHORIZATION_CHANGED', message: 'Authorization changed before item execution' };
            }
            const itemDrift = record.background ? undefined : await this.checkItemDrift(record.action, item, authRevision);
            if (itemDrift) {
                return { ...item, status: 'conflict', code: 'TARGET_REVISION_CONFLICT', message: itemDrift };
            }
            return await this.runAction(record, item, authRevision);
        } catch (error) {
            const code = (error as { remoteCode?: string; code?: string }).remoteCode ?? (error as { code?: string }).code ?? 'ACTION_FAILED';
            const status = code === 'ECONFLICT' || code === 'TARGET_REVISION_CONFLICT' ? 'conflict' : 'failed';
            log.warn('superadmin.confirm.item_failed', {...diagnosticContext(), operation: record.action, operationId: item.operationId,
                requestId: record.requestId, stage: 'execute', result: status, code, durationMs: Date.now() - started});
            return { ...item, status, code, message: error instanceof Error ? error.message : 'Execution failed' };
        }
    }

    private async runAction(
        record: PendingConfirmationRecord,
        item: SuperadminBatchItemRecord,
        authRevision: number,
    ): Promise<SuperadminBatchItemRecord> {
        const params = record.params;
        const handler = this.deps.actions.getAction(record.action);
        if (handler) return handler.apply(record, item);
        switch (record.action) {
            case 'session.create': {
                const run = await this.deps.dispatcher.dispatchSession({
                    operationId: item.operationId,
                    target: item.target,
                    prompt: String(params.prompt ?? ''),
                    title: typeof params.title === 'string' ? params.title : undefined,
                    profileId: typeof params.profileId === 'string' ? params.profileId : undefined,
                    agentId: typeof params.agentId === 'string' ? params.agentId : undefined,
                    gitCommit: typeof params.gitCommit === 'string' ? params.gitCommit : undefined,
                    expectedProjectBinding: String(item.expectedRevisions.projectBinding),
                    expectedAuthorizationRevision: authRevision,
                    unattended: false,
                });
                const status = run.stage === 'failed' ? 'failed' : run.stage === 'unknown' ? 'unknown' : 'succeeded';
                return {
                    ...item,
                    status,
                    code: run.errorCode,
                    message: run.errorMessage,
                    runId: run.runId,
                    targetSessionId: run.targetSessionId,
                    targetSessionUrl: run.targetSessionUrl,
                };
            }
            case 'schedule.create': {
                const scheduleInput = buildScheduleInput(item.target, params);
                const created = await this.deps.schedules().createFromProposal(scheduleInput, authRevision);
                return { ...item, status: 'succeeded', scheduleId: created.scheduleId };
            }
            case 'session.stop': {
                if (!this.deps.stopSession) throw new FSError('ECAPABILITY', 'Session stop is unavailable');
                await this.deps.stopSession(item.target.id);
                return {...item, status: 'succeeded'};
            }
            case 'schedule.pause': {
                const rev = Number(item.expectedRevisions.controlRevision);
                const updated = await this.deps.schedules().pause(item.target.id, Number.isFinite(rev) ? rev : undefined);
                return { ...item, status: 'succeeded', scheduleId: updated.scheduleId };
            }
            case 'schedule.resume': {
                const rev = Number(item.expectedRevisions.controlRevision);
                const updated = await this.deps.schedules().resume(item.target.id, Number.isFinite(rev) ? rev : undefined, authRevision);
                return { ...item, status: 'succeeded', scheduleId: updated.scheduleId };
            }
            case 'schedule.cancel': {
                const rev = Number(item.expectedRevisions.controlRevision);
                const updated = await this.deps.schedules().cancel(item.target.id, Number.isFinite(rev) ? rev : undefined);
                return { ...item, status: 'succeeded', scheduleId: updated.scheduleId };
            }
            case 'schedule.run_now': {
                const run = await this.deps.schedules().runNow(item.target.id, item.operationId);
                const status = run.stage === 'unknown' ? 'unknown' : ['failed', 'skipped'].includes(run.stage) ? 'failed' : 'succeeded';
                return { ...item, status, code: run.errorCode, runId: run.runId, targetSessionId: run.targetSessionId, targetSessionUrl: run.targetSessionUrl };
            }
            case 'run.reconcile': {
                const run = await this.deps.dispatcher.reconcileRun(item.target.id);
                return { ...item, status: run.stage === 'unknown' ? 'unknown' : 'succeeded', runId: run.runId, targetSessionId: run.targetSessionId, targetSessionUrl: run.targetSessionUrl };
            }
            case 'run.cancel': {
                const run = await this.deps.dispatcher.cancelRun(item.target.id);
                if (run.stage === 'cancelled') return {...item, status: 'succeeded', runId: run.runId};
                return {...item, status: run.slotHeld ? 'unknown' : 'failed', code: run.slotHeld ? 'CANCEL_UNCONFIRMED' : 'RUN_ALREADY_SETTLED', runId: run.runId};
            }
            case 'run.abandon': {
                const run = await this.deps.dispatcher.abandonRun(item.target.id, String(params.reason ?? 'Node unreachable; abandoned by administrator'));
                return { ...item, status: 'succeeded', runId: run.runId };
            }
            default: throw new FSError('EINVAL', 'Unsupported action');
        }
    }

    private async snapshotTargetRevisions(
        action: SuperadminActionName,
        target: ResourceRef,
        authRevision: number,
        params: Record<string, unknown>,
    ): Promise<{targetTitle?: string; authorizationRevision: number; projectBinding?: string; controlRevision?: string | number; mountRevision?: string;
        mailPreview?: SuperadminBatchItemRecord['mailPreview']; decisionReview?: SuperadminBatchItemRecord['decisionReview']}> {
        if (action === 'session.create' || action === 'schedule.create') {
            const project = await resolveProjectTarget(this.deps.projects, target, this.deps.hostPort.actorId);
            requireDispatchEnvironment(project, action === 'schedule.create', typeof params.gitCommit === 'string' ? params.gitCommit : undefined);
            return {authorizationRevision: authRevision, projectBinding: project.binding, targetTitle: project.project.displayName};
        }
        if (action.startsWith('schedule.')) {
            if (target.kind !== 'schedule') throw new FSError('EINVAL', `Action ${action} requires a schedule target`);
            const schedule = await this.deps.store.getSchedule(target.id);
            if (!schedule || target.scope !== `user:${schedule.ownerId}` || schedule.ownerId !== this.deps.hostPort.actorId) {
                throw new FSError('ENOENT', 'Schedule not found or unauthorized');
            }
            return {
                authorizationRevision: authRevision,
                targetTitle: schedule.title,
                controlRevision: schedule.controlRevision,
                ...(schedule.mountRevision ? { mountRevision: schedule.mountRevision } : {}),
            };
        }
        const handler = this.deps.actions.getAction(action);
        if (handler) {
            const current = await handler.inspect(target);
            return {authorizationRevision: authRevision, controlRevision: current.revision, targetTitle: current.title, mailPreview:current.mailPreview, decisionReview: current.decisionReview};
        }
        if (action === 'session.stop') return {authorizationRevision: authRevision, controlRevision: await this.sessionRevision(target)};
        if (target.kind !== 'run') throw new FSError('EINVAL', `Action ${action} requires a run target`);
        const run = await this.deps.store.getRun(target.id);
        if (!run || target.scope !== `user:${run.ownerId}` || run.ownerId !== this.deps.hostPort.actorId) {
            throw new FSError('ENOENT', 'Run not found or unauthorized');
        }
        return { authorizationRevision: authRevision };
    }

    private async detectRevisionsDrift(record: PendingConfirmationRecord, authRevision: number): Promise<string | undefined> {
        for (const item of record.items) {
            const msg = await this.checkItemDrift(record.action, item, authRevision);
            if (msg) return msg;
        }
        return undefined;
    }

    private async checkItemDrift(
        action: SuperadminActionName,
        item: SuperadminBatchItemRecord,
        authRevision: number,
    ): Promise<string | undefined> {
        if (item.expectedRevisions.authorizationRevision !== authRevision) {
            return 'Authorization revision changed; preview again';
        }
        if (action === 'session.create' || action === 'schedule.create') {
            const project = await resolveProjectTarget(this.deps.projects, item.target, this.deps.hostPort.actorId).catch(() => undefined);
            return project?.binding === item.expectedRevisions.projectBinding ? undefined : `Project binding changed for ${item.target.id}`;
        }
        if (action.startsWith('schedule.')) {
            const schedule = await this.deps.store.getSchedule(item.target.id);
            if (!schedule) return `Schedule ${item.target.id} no longer exists`;
            if (schedule.controlRevision !== item.expectedRevisions.controlRevision) {
                return `Schedule ${schedule.title} was modified (revision ${schedule.controlRevision})`;
            }
        }
        const handler = this.deps.actions.getAction(action);
        if (handler) return this.checkManagedResourceDrift(handler, item);
        if (action === 'session.stop' && await this.sessionRevision(item.target) !== item.expectedRevisions.controlRevision) {
            return 'Session changed; preview again';
        }
        return undefined;
    }

    private async checkManagedResourceDrift(handler: SuperadminManagedAction, item: SuperadminBatchItemRecord) {
        try {
            const current = await handler.inspect(item.target);
            const snapshotMatches = (!item.decisionReview || JSON.stringify(item.decisionReview) === JSON.stringify(current.decisionReview))
                && JSON.stringify(item.mailPreview) === JSON.stringify(current.mailPreview);
            return current.revision === item.expectedRevisions.controlRevision && snapshotMatches ? undefined : 'Target state changed; preview again';
        } catch (error) {
            if (error instanceof FSError && ['ENOENT', 'ECONFLICT'].includes(error.code)) return error.message;
            throw error;
        }
    }

    private async sessionRevision(target: ResourceRef): Promise<number | string> {
        if (!this.deps.sessions || target.kind !== 'session' || target.scope !== `user:${this.deps.hostPort.actorId}`) {
            throw new FSError('EACCES', 'Session not available in this scope');
        }
        const manifest = await this.deps.sessions.getManifest(target.id);
        if (manifest.folder === '/@superadmin/@sessions') throw new FSError('EACCES', 'Use the management session controls');
        return sha256HexSync(JSON.stringify([manifest.folder ?? null, manifest.currentBranch, manifest.currentHead, manifest.branches]));
    }

    private assertActorAllowed(record: PendingConfirmationRecord): void {
        if (record.initiatorId !== this.deps.hostPort.actorId && !this.deps.hostPort.isAdmin) {
            throw new FSError('EACCES', 'Confirmation belongs to another operator');
        }
    }

    private async markInvalidated(record: PendingConfirmationRecord, reason: string): Promise<void> {
        await this.deps.store.updateConfirmation(record.requestId, row => row && row.digest !== record.digest ? row : ({
            ...(row ?? record),
            status: 'invalidated',
            conflictReason: reason,
        }));
        this.deps.onChanged?.('confirmation', record.requestId);
    }

    private async markExpired(record: PendingConfirmationRecord): Promise<void> {
        await this.deps.store.updateConfirmation(record.requestId, row => row && row.digest !== record.digest ? row : ({
            ...(row ?? record),
            status: 'expired',
            conflictReason: 'Confirmation expired',
        }));
        this.deps.onChanged?.('confirmation', record.requestId);
    }
}

function sanitizeParams(action: SuperadminActionName, raw: Record<string, unknown>): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FSError('EINVAL', 'Action params must be a JSON object');
    if (action === 'swarm.create') {
        if (!raw.swarm || typeof raw.swarm !== 'object' || Object.keys(raw).length !== 1)
            throw new FSError('EINVAL', 'A resolved swarm preview is required');
        return structuredClone(raw);
    }
    const text = action === 'session.create' || action === 'schedule.create'
        ? new Set(['prompt', 'title', 'profileId', 'agentId', 'gitCommit']) : new Set(action === 'run.abandon' ? ['reason'] : []);
    for (const [key, value] of Object.entries(raw)) validateParameter(action, key, value, text);
    if (action === 'session.create' && !String(raw.prompt ?? '').trim()) throw new FSError('EINVAL', 'Session creation needs a prompt');
    if (action === 'kanban.decision.discuss' && ['projectId', 'title', 'content'].some(key => !String(raw[key] ?? '').trim())) {
        throw new FSError('EINVAL', 'Kanban discussion needs a projectId, title, and content');
    }
    if (action === 'kanban.decision.create' && ['title', 'content', 'rationale'].some(key => !String(raw[key] ?? '').trim())) {
        throw new FSError('EINVAL', 'Kanban decision needs a title, content, and rationale');
    }
    if (action === 'kanban.decision.review' && typeof raw.accept !== 'boolean') throw new FSError('EINVAL', 'Decision review needs accept=true or false');
    return structuredClone(action === 'kanban.decision.create' ? {...raw, manualStart: raw.manualStart === true} : raw);
}

function validateParameter(action: SuperadminActionName, key: string, value: unknown, text: ReadonlySet<string>): void {
    if (FORBIDDEN_PARAM_KEYS.has(key)) throw new FSError('EACCES', `Forbidden parameter key: ${key}`);
    if (text.has(key) && typeof value === 'string' && value.length <= (key === 'prompt' ? 32_768 : 512)) return;
    if (action.endsWith('.archive') && key === 'archived' && typeof value === 'boolean') return;
    if (action === 'mail.delete' && typeof value === 'string' && (key === 'matchField' && ['subject', 'sender', 'body'].includes(value)
        || key === 'matchTerm' && value.trim() && value.length <= 120)) return;
    if ((action === 'kanban.decision.create' || action === 'kanban.decision.discuss') && typeof value === 'string'
        && (['title', 'content', 'rationale'].includes(key) && value.length <= 8000
            || key === 'projectId' && value.length <= 64 && value.trim())) return;
    if ((action === 'kanban.decision.create' || action === 'kanban.decision.discuss') && key === 'manualStart' && typeof value === 'boolean') return;
    if (action === 'kanban.decision.discuss' && key === 'moduleId' && typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)) return;
    if (action === 'kanban.decision.review' && key === 'accept' && typeof value === 'boolean') return;
    if (action === 'schedule.create') {
        if ((key === 'unattended' || key === 'readonlyIsolated') && typeof value === 'boolean') return;
        if ((key === 'executionTimeoutMs' || key === 'maxRuns') && typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return;
        if (key === 'trigger' && validScheduleTrigger(value)) return;
    }
    throw new FSError('EINVAL', `Unsupported or invalid parameter: ${key}`);
}

function actionCapability(action: SuperadminActionName): 'admin-host' | 'operate' {
    return action === 'run.abandon' ? 'admin-host' : 'operate';
}

function validScheduleTrigger(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const {kind, ...fields} = value as Record<string, unknown>;
    if (kind === 'once') return typeof fields.runAtUtc === 'string' && Object.keys(fields).every(key => ['runAtUtc', 'timezone'].includes(key) && typeof fields[key] === 'string');
    if (kind === 'interval') return Number.isSafeInteger(fields.intervalMs) && Object.keys(fields)
        .every(key => key === 'intervalMs' || ['startAtUtc', 'expiresAtUtc', 'timezone'].includes(key) && typeof fields[key] === 'string');
    return false;
}

type PreviewIdentity = Pick<PendingConfirmationRecord,'requestId'|'initiatorId'|'sessionId'|'expiresAt'>;

function validPreview(record: PendingConfirmationRecord) {
    if(!record.params.mcpDelegation) return true;
    const {requestId,initiatorId,sessionId,expiresAt}=record;
    return record.digest===computeDigest(record.action,record.items,record.params,{requestId,initiatorId,sessionId,expiresAt});
}

function computeDigest(action: SuperadminActionName, items: SuperadminBatchItemRecord[], params: Record<string, unknown>, identity?:PreviewIdentity): string {
    return proposalDigest({
        action,
        identity,
        items: items.map(item => ({target: item.target, targetTitle:identity ? item.targetTitle:undefined,
            expectedRevisions: item.expectedRevisions, mailPreview:item.mailPreview, decisionReview: item.decisionReview})),
        params,
    });
}

function validDelegation(record: PendingConfirmationRecord, grant: ResourceDelegation) {
    if (!record.isBatch || !grant?.branch || !grant.grantId || !grant.clientId || !grant.operationId) return false;
    if (record.action.endsWith('.archive')) return validArchive(record,grant);
    if (record.action === 'mail.delete') return grant.scope === 'mail.delete.propose' && grant.branch === record.params.collectionBranch;
    return record.action === 'mail.google' && grant.scope === 'mail.trash.propose'
        && record.items.every(item => item.mailPreview?.action === 'trash');
}

function validArchive(record: PendingConfirmationRecord,grant: ResourceDelegation) {
    const kind = record.action === 'mail.archive' ? 'mail-message' : record.action === 'session.archive' ? 'session' : 'swarm';
    return grant.scope === record.action+'.propose' && typeof record.params.archived === 'boolean'
        && record.items.length>0 && record.items.every(({target})=>target.kind===kind
            && target.scope==='user:'+record.initiatorId && target.parentId===record.sessionId);
}

function summarizeBatchStatus(items: SuperadminBatchItemRecord[]): SuperadminActionReceipt['status'] {
    if (items.every(i => i.status === 'succeeded')) return 'succeeded';
    if (items.every(i => i.status === 'conflict')) return 'conflict';
    if (items.every(i => i.status === 'unknown')) return 'unknown';
    if (items.some(i => i.status === 'succeeded')) return 'partial';
    return 'failed';
}

function formatSummary(action: SuperadminActionName, items: SuperadminBatchItemRecord[]): string {
    if (items.length === 1) return `${action} → ${items[0].targetTitle ?? items[0].target.id}`;
    return `${action} (${items.length} targets)`;
}

function formatImpact(action: SuperadminActionName, items: SuperadminBatchItemRecord[], params: Record<string, unknown>): string {
    const scopeSummary = items.slice(0, 3).map(i => `${i.target.kind}:${i.target.id}`).join(', ')
        + (items.length > 3 ? ` (+${items.length - 3})` : '');
    if (action === 'swarm.create') return (params.swarm as {mode: string}).mode === 'discussion'
        ? 'Start the discussion with the confirmed members.' : 'Start the workflow with the confirmed stages and members.';
    if (action.endsWith('.archive')) return params.archived ? 'Archive the listed resources.' : 'Restore the listed resources from the archive.';
    if (action === 'mail.google') return 'Confirm the exact action on the selected Gmail account.';
    if (action === 'mail.delete') return 'Remove the listed messages from the local archive and suppress future collection from their sources.';
    if (action === 'kanban.decision.discuss') return 'Open a Kanban decision Session for discussion and confirmation in that Session.';
    if (action === 'schedule.create') {
        return `Create schedule on ${scopeSummary}${params.unattended ? ' [unattended]' : ''}`;
    }
    return `Execute ${action} on ${scopeSummary}`;
}

function buildScheduleInput(target: ResourceRef, params: Record<string, unknown>): SuperadminScheduleInput {
    const trigger = params.trigger as SuperadminScheduleInput['trigger'] | undefined;
    if (!trigger || (trigger.kind !== 'once' && trigger.kind !== 'interval')) {
        throw new FSError('EINVAL', 'schedule.create requires a valid trigger');
    }
    return {
        title: typeof params.title === 'string' && params.title.trim() ? params.title.trim() : `Scheduled ${target.id}`,
        targetProjectRef: target,
        trigger,
        profileId: typeof params.profileId === 'string' ? params.profileId : undefined,
        agentId: typeof params.agentId === 'string' ? params.agentId : undefined,
        flowId: typeof params.flowId === 'string' ? params.flowId : undefined,
        prompt: typeof params.prompt === 'string' ? params.prompt : '',
        gitCommit: typeof params.gitCommit === 'string' ? params.gitCommit : undefined,
        unattended: true,
        executionTimeoutMs: typeof params.executionTimeoutMs === 'number' ? params.executionTimeoutMs : undefined,
        maxRuns: typeof params.maxRuns === 'number' ? params.maxRuns : undefined,
    };
}

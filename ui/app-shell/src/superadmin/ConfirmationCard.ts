import { createModuleLogger, escapeHTML, t } from '@nestos/common';
import {Modal} from '@nestos/ui-common';
import {renderDetailList} from '@nestos/workbench-ui';
import {mailConfirmationMatch} from '@nestos/app-contracts/superadmin';
import type {
    PendingConfirmationRecord,
    SuperadminBatchItemRecord,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';

export interface ConfirmationCardOptions {
    superadmin: SuperadminPort;
    getRecord: (requestId: string) => PendingConfirmationRecord | undefined;
    onChanged: (record: PendingConfirmationRecord) => void;
    onOpenSession?: (url: string) => void;
    onOpenApprovedDecision?: (url: string) => Promise<void>;
    onDiscuss?: (record: PendingConfirmationRecord) => Promise<PendingConfirmationRecord | undefined>;
    onReviewDecision?: (record: PendingConfirmationRecord) => Promise<PendingConfirmationRecord>;
}

const log = createModuleLogger('superadmin-confirmations');
const decisions = new Set<PendingConfirmationRecord['action']>(['kanban.decision.create', 'kanban.decision.review', 'kanban.decision.run']);

export function confirmationStatus(record: PendingConfirmationRecord): PendingConfirmationRecord['status'] {
    return record.status === 'pending' && record.expiresAt <= Date.now() ? 'expired' : record.status;
}

export function canDiscussDecision(record: PendingConfirmationRecord): boolean {
    return decisions.has(record.action) && ['pending', 'conflicted', 'expired'].includes(confirmationStatus(record));
}

export function decisionReviewTarget(record: PendingConfirmationRecord) {
    if (record.action !== 'kanban.decision.create' || record.status !== 'confirmed' || record.isBatch || record.receipt?.status !== 'succeeded') return;
    const target = record.receipt.items[0]?.resultRef;
    return target?.kind === 'kanban-decision' && target.parentId ? target : undefined;
}

/** Renders a structured pending confirmation card and handles idempotent confirm/reject actions. */
export function renderConfirmationCard(record: PendingConfirmationRecord, canOperate = false, review = false): string {
    const status = confirmationStatus(record);
    const pending = status === 'pending', deleteMail = record.action === 'mail.delete';
    const summary = record.action === 'swarm.create' ? t('superadmin.confirm.swarmTitle', {title: record.summary}) : deleteMail ? t('superadmin.action.mail.delete') : record.summary;
    const impact = record.action === 'swarm.create' ? t('superadmin.confirm.swarmImpact') : deleteMail ? t('superadmin.confirm.mailDeleteImpact') : record.impact;
    return `<section class="superadmin__confirm-card" data-request-id="${escapeHTML(record.requestId)}" data-status="${status}">
        <header class="superadmin__confirm-header">
            <strong class="superadmin__confirm-title">${escapeHTML(summary)}</strong>
            <span class="superadmin__badge">${escapeHTML(formatStatus(record, status))}</span>
        </header>
        ${pending ? `<p class="superadmin__confirm-impact">${escapeHTML(impact)}</p>
            ${renderParameters(record)}` : ''}
        <div class="superadmin__confirm-meta">
            ${pending ? `<span>${escapeHTML(t('superadmin.confirm.expires', {time: new Date(record.expiresAt).toLocaleTimeString()}))}</span>` : ''}
            ${record.isBatch ? `<span>${escapeHTML(t('superadmin.confirm.batchCount', {count: record.items.length}))}</span>` : ''}
        </div>
        ${record.conflictReason ? `<p class="superadmin__error">${escapeHTML(record.conflictReason)}</p>` : ''}
        ${needsMailScope(record, status) ? `<p>${escapeHTML(t('superadmin.confirm.mailMatchRequired'))}</p>` : ''}
        ${renderItems(record, pending)}
        ${renderActions(record, status, canOperate, review && !!decisionReviewTarget(record))}
        <p class="superadmin__confirm-feedback" role="status" data-confirm-feedback="${escapeHTML(record.requestId)}"></p>
    </section>`;
}

function renderItems(record: PendingConfirmationRecord, pending: boolean): string {
    const list = `<ul class="superadmin__confirm-items">${record.items.map(item => renderItem(item, pending, record.params.accept === true)).join('')}</ul>`;
    if (record.action !== 'mail.delete' || !record.params.matchField || record.items.length <= 12 || !pending) return list;
    const label = escapeHTML(t('superadmin.confirm.mailMatchItems', {count: record.items.length}));
    return `<details><summary>${label}</summary>${list}</details>`;
}

function renderParameters(record: PendingConfirmationRecord): string {
    if (record.action === 'swarm.create') {
        const swarm = record.params.swarm as {roster?: string[]; request?: {initialInput?: string; playbook?: {policy: {rootTokenBudget: number}}}};
        const roster = (swarm.roster ?? []).map((stage, index): [string, string] => [String(index + 1), stage]);
        const topic = swarm.request?.initialInput;
        const item = record.items[0];
        const project = item.target.id === 'root' ? t('superadmin.title') : item.targetTitle ?? item.target.id;
        const rows: [string, string][] = [[t('superadmin.confirm.swarmProject'), project], ...roster];
        const tokens = swarm.request?.playbook?.policy.rootTokenBudget;
        if (tokens !== undefined) rows.push([t('room.workflow.policy.rootTokenBudget'), String(tokens)]);
        return renderDetailList(rows) + (topic ? `<details><summary>${escapeHTML(t('room.chain.input'))}</summary><p>${escapeHTML(topic)}</p></details>` : '');
    }
    if (record.action === 'mail.delete') {
        const {matchField, matchTerm} = record.params;
        const field = matchField === 'subject' ? t('mail.subject') : matchField === 'sender' ? t('mail.sender')
            : matchField === 'body' ? t('superadmin.confirm.mailMatchBody') : '';
        return field && typeof matchTerm === 'string' ? renderDetailList([[field, matchTerm]]) : '';
    }
    if (record.action === 'kanban.decision.review') {
        return renderDetailList([[t('superadmin.confirm.decisionAction'), t(decisionReviewLabel(record))]]);
    }
    const decision = record.action === 'kanban.decision.create';
    const rows: [string, string][] = Object.entries(record.params).filter(([key]) => !decision || key !== 'manualStart')
        .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value) ?? '']);
    if (decision) rows.push([t('kanban.recurrence.mode'), t(record.params.manualStart === false
        ? 'superadmin.confirm.startAfterApproval' : 'kanban.recurrence.manual')]);
    return renderDetailList(rows);
}

function needsMailScope(record: PendingConfirmationRecord, status: PendingConfirmationRecord['status']): boolean {
    return record.action === 'mail.delete' && (status === 'expired' || status === 'conflicted') && !mailConfirmationMatch(record.params);
}

function renderDecisionReview(review: NonNullable<SuperadminBatchItemRecord['decisionReview']>, accepting: boolean): string {
    return `<div class="superadmin__decision-review">${renderDetailList([
        [t('superadmin.confirm.decisionTitle'), review.title],
        [t('superadmin.confirm.decisionContent'), review.content],
        ...(review.rationale ? [[t('superadmin.confirm.decisionRationale'), review.rationale] as [string, string]] : []),
        [t('superadmin.confirm.decisionRevision'), String(review.revision)],
        ...(accepting ? [[t('kanban.recurrence.mode'), t(review.startAfterConfirmation
            ? 'superadmin.confirm.startAfterApproval' : 'superadmin.confirm.reviewOnly')] as [string, string]] : []),
    ])}</div>`;
}

function renderItem(item: SuperadminBatchItemRecord, pending: boolean, accepting: boolean): string {
    return `
        <li class="superadmin__confirm-item" data-status="${escapeHTML(item.status)}">
            <span class="superadmin__confirm-target">${escapeHTML(item.targetTitle ?? item.target.id)}</span>
            <span>${escapeHTML(item.target.scope)}</span>
            <span class="superadmin__confirm-outcome">${escapeHTML(t(`superadmin.confirm.status.${item.status}`))}${item.code ? ` · ${escapeHTML(item.code)}` : ''}</span>
            ${item.targetSessionUrl ? `<a class="superadmin__link" href="${escapeHTML(item.targetSessionUrl)}" data-confirm-session>${escapeHTML(t(item.target.kind === 'kanban-board' ? 'kanban.enterDecisionSession' : 'superadmin.runs.openSession'))}</a>` : ''}
            ${item.resultUrl ? `<a class="superadmin__link" href="${escapeHTML(item.resultUrl)}">${escapeHTML(t('superadmin.resources.open'))}</a>` : ''}
            ${item.message ? `<span>${escapeHTML(item.message)}</span>` : ''}
            ${pending && item.decisionReview ? renderDecisionReview(item.decisionReview, accepting) : ''}
        </li>`;
}

function renderActions(record: PendingConfirmationRecord, status: PendingConfirmationRecord['status'], canOperate: boolean, review: boolean): string {
    const id = escapeHTML(record.requestId);
    const button = (action: string, label: Parameters<typeof t>[0], primary = false) =>
        `<button type="button" class="superadmin__btn${primary ? ' superadmin__btn--primary' : ''}" data-confirm-${action}="${id}">${escapeHTML(t(label))}</button>`;
    const buttons = [];
    const discuss = canOperate && canDiscussDecision(record);
    const needsPreview = record.action === 'kanban.decision.review' && record.items.some(item => !item.decisionReview);
    const approve = record.action === 'kanban.decision.discuss' ? 'superadmin.confirm.startAndEnterDecision'
        : record.action === 'kanban.decision.review' ? decisionReviewLabel(record) : 'superadmin.confirm.approve';
    const legacyHandoff = discuss && record.action === 'kanban.decision.create';
    if (status === 'pending' && !legacyHandoff) buttons.push(needsPreview ? button('repreview', 'superadmin.confirm.repreview', true) : button('approve', approve, true));
    if (!legacyHandoff && record.action !== 'swarm.create' && !needsMailScope(record, status) && (status === 'conflicted' || status === 'expired'))
        buttons.push(button('repreview', 'superadmin.confirm.repreview', true));
    if (discuss) buttons.push(button('discuss', legacyHandoff ? 'superadmin.action.kanban.decision.discuss' : 'superadmin.confirm.discuss', legacyHandoff));
    if (canOperate && record.action === 'swarm.create' && ['pending', 'expired', 'conflicted'].includes(status))
        buttons.push(button('swarm-project', 'superadmin.confirm.chooseSwarmProject'));
    if (status === 'pending') buttons.push(button('reject', 'superadmin.confirm.reject'));
    if (review) buttons.push(button('review', 'superadmin.confirm.prepareDecisionReview', true));
    return buttons.length ? `<div class="superadmin__confirm-actions">${buttons.join('')}</div>` : '';
}

function decisionReviewLabel(record: PendingConfirmationRecord) {
    if (!record.params.accept) return 'superadmin.action.decision.reject';
    return record.items.length > 0 && record.items.every(item => item.decisionReview?.startAfterConfirmation)
        ? 'superadmin.confirm.approveAndRun' : 'superadmin.action.decision.accept';
}

export function bindConfirmationCards(container: HTMLElement, options: ConfirmationCardOptions): () => void {
    const inflight = new Set<string>();
    const onClick = async (event: MouseEvent) => {
        const link = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>('[data-confirm-session]');
        if (link && options.onOpenSession && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
            event.preventDefault(); options.onOpenSession(link.hash); return;
        }
        const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
        if (!target || !container.contains(target)) return;
        const discussId = target.dataset.confirmDiscuss;
        if (discussId) {
            if (inflight.has(discussId)) return;
            inflight.add(discussId); target.disabled = true;
            try {await discussDecision(target, options, discussId);}
            finally {inflight.delete(discussId); target.disabled = false;}
            return;
        }
        const approveId = target.dataset.confirmApprove;
        const rejectId = target.dataset.confirmReject;
        const repreviewId = target.dataset.confirmRepreview;
        const reviewId = target.dataset.confirmReview;
        const swarmProjectId = target.dataset.confirmSwarmProject;
        const requestId = approveId ?? rejectId ?? repreviewId ?? reviewId ?? swarmProjectId;
        if (!requestId || inflight.has(requestId)) return;

        inflight.add(requestId);
        const card = target.closest<HTMLElement>('.superadmin__confirm-card');
        setBusy(card, true);
        if (approveId) {
            const feedback = card?.querySelector<HTMLElement>('.superadmin__confirm-feedback');
            if (feedback) feedback.textContent = t('superadmin.confirm.status.executing');
        }
        try {
            const record = options.getRecord(requestId);
            if (!record) return;
            if (swarmProjectId) return await chooseSwarmProject(record, options, target);
            const next = reviewId ? await options.onReviewDecision?.(record)
                : await applyCardAction(record, Boolean(approveId), Boolean(rejectId), options.superadmin);
            if (next) options.onChanged(next);
            const url = approveId && next && approvedDecisionUrl(next);
            if (url) await options.onOpenApprovedDecision?.(url);
        } catch (error) {
            const currentCard = [...container.querySelectorAll<HTMLElement>('[data-request-id]')].find(row => row.dataset.requestId === requestId);
            const feedback = currentCard?.querySelector<HTMLElement>('.superadmin__confirm-feedback');
            if (feedback) feedback.textContent = confirmationError(error);
        } finally {
            setBusy(card, false);
            inflight.delete(requestId);
        }
    };
    container.addEventListener('click', onClick);
    return () => container.removeEventListener('click', onClick);
}

async function chooseSwarmProject(record: PendingConfirmationRecord, options: ConfirmationCardOptions, anchor: HTMLElement) {
    const {superadmin: port} = options;
    const projects = await port.listSwarmProjects?.();
    if (!anchor.isConnected || anchor.closest('[hidden], [inert]')) return;
    if (!projects?.length || !port.repreviewSwarmProject) throw new Error(t('superadmin.confirm.noSwarmProjects'));
    const label = escapeHTML(t('superadmin.confirm.swarmProject'));
    const current = record.items[0].target.id;
    const choices = projects.map(({id, name}) => `<option value="${escapeHTML(id)}"${id === current ? ' selected' : ''}>${escapeHTML(id === 'root' ? t('superadmin.title') : name)}</option>`);
    const form = `<form class="superadmin__decision-fields"><label>${label}<select name="projectId">${choices.join('')}</select></label></form>`;
    new Modal(t('superadmin.confirm.chooseSwarmProject'), form, {
        confirmText: t('room.chain.recheck'), cancelText: t('action.cancel'), closeLabel: t('action.close'),
        onConfirm: async element => {
            const projectId = element.querySelector<HTMLSelectElement>('select[name=projectId]')!.value;
            const {requestId, digest: expectedDigest} = record;
            options.onChanged(await port.repreviewSwarmProject!({requestId, expectedDigest, projectId}));
        },
    }).show();
}

async function discussDecision(target: HTMLButtonElement, options: ConfirmationCardOptions, requestId: string): Promise<void> {
    const record = options.getRecord(requestId);
    const feedback = target.closest('.superadmin__confirm-card')?.querySelector<HTMLElement>('.superadmin__confirm-feedback');
    if (!record || !options.onDiscuss || !canDiscussDecision(record)) {
        if (feedback) feedback.textContent = t('superadmin.confirm.discussUnavailable');
        return;
    }
    const started = performance.now();
    const fields = () => ({operationId: record.operationId, requestId, stage: 'handoff', durationMs: Math.round(performance.now() - started)});
    try {
        const next = await options.onDiscuss(record);
        if (next) options.onChanged(next);
        log.debug('decision.discuss', {...fields(), result: 'success'});
    } catch (error) {
        if (feedback) feedback.textContent = error instanceof Error ? error.message : t('superadmin.confirm.discussUnavailable');
        const code = (error as {code?: unknown})?.code;
        log.warn('decision.discuss', {...fields(), result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code) ? code : 'DECISION_DISCUSSION_DRAFT_FAILED'});
    }
}

function approvedDecisionUrl(record: PendingConfirmationRecord): string | undefined {
    const receipt = record.receipt;
    if (record.action !== 'kanban.decision.discuss' || record.isBatch || receipt?.status !== 'succeeded' || receipt.items.length !== 1) return;
    const [item] = receipt.items;
    return item.status === 'succeeded' && item.targetSessionId ? item.targetSessionUrl : undefined;
}

async function applyCardAction(record: PendingConfirmationRecord, approve: boolean, reject: boolean, port: SuperadminPort) {
    if (approve) {
        const receipt = await port.confirmAction({requestId: record.requestId, expectedDigest: record.digest,
            expectedAuthorizationRevision: record.authorizationRevision, ...(record.action === 'mail.delete' && {background: true})});
        if (receipt.status === 'executing') return {...record, status: 'confirmed' as const, confirmedAt: receipt.confirmedAt};
        return {...record, status: 'confirmed' as const, receipt, items: receipt.items};
    }
    if (reject) return port.rejectAction(record.requestId);
    const {action, params, sessionId} = record;
    if (action === 'mail.delete') {
        if (!port.repreviewMailDeletion) throw new Error(t('superadmin.confirm.mailMatchRequired'));
        return port.repreviewMailDeletion({requestId: record.requestId, expectedDigest: record.digest});
    }
    const targets = record.items.map(item => ({...item.target, revision: undefined}));
    return record.isBatch
        ? port.proposeBatchAction({action, targets, params, sessionId, queryComplete: true})
        : port.proposeAction({action, target: targets[0], params, sessionId});
}

function confirmationError(error: unknown): string {
    const code = (error as {remoteCode?: string; code?: string})?.remoteCode ?? (error as {code?: string})?.code;
    if (code === 'MAIL_MATCH_REQUIRED') return t('superadmin.confirm.mailMatchRequired');
    if (code === 'MAIL_MATCH_EMPTY') return t('superadmin.confirm.mailMatchEmpty');
    if (code === 'BATCH_QUERY_INCOMPLETE') return t('superadmin.confirm.mailMatchIncomplete');
    if (code === 'BATCH_LIMIT_EXCEEDED') return t('superadmin.confirm.mailMatchTooLarge');
    return error instanceof Error ? error.message : String(error);
}

function setBusy(card: HTMLElement | null, busy: boolean): void {
    card?.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = busy; });
}

function formatStatus(record: PendingConfirmationRecord, status: PendingConfirmationRecord['status']): string {
    const outcome = status === 'confirmed' ? record.receipt?.status ?? 'executing' : status;
    if (outcome === 'executing' && record.action === 'mail.delete') return t('superadmin.confirm.mailCleaning');
    return t(`superadmin.confirm.status.${outcome}`);
}

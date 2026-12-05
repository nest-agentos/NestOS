import { createModuleLogger, escapeHTML, t } from '@nestos/common';
import {renderDetailList} from '@nestos/workbench-ui';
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
    onDiscuss?: (record: PendingConfirmationRecord) => void;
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
export function renderConfirmationCard(record: PendingConfirmationRecord, discuss = false, review = false): string {
    const status = confirmationStatus(record);
    const pending = status === 'pending';
    return `<section class="superadmin__confirm-card" data-request-id="${escapeHTML(record.requestId)}" data-status="${status}">
        <header class="superadmin__confirm-header">
            <strong class="superadmin__confirm-title">${escapeHTML(record.summary)}</strong>
            <span class="superadmin__badge">${escapeHTML(formatStatus(record, status))}</span>
        </header>
        ${pending ? `<p class="superadmin__confirm-impact">${escapeHTML(record.impact)}</p>
            ${renderParameters(record)}` : ''}
        <div class="superadmin__confirm-meta">
            ${pending ? `<span>${escapeHTML(t('superadmin.confirm.expires', {time: new Date(record.expiresAt).toLocaleTimeString()}))}</span>` : ''}
            ${record.isBatch ? `<span>${escapeHTML(t('superadmin.confirm.batchCount', {count: record.items.length}))}</span>` : ''}
        </div>
        ${record.conflictReason ? `<p class="superadmin__error">${escapeHTML(record.conflictReason)}</p>` : ''}
        <ul class="superadmin__confirm-items">${record.items.map(item => renderItem(item, pending)).join('')}</ul>
        ${renderActions(record, status, discuss && canDiscussDecision(record), review && !!decisionReviewTarget(record))}
        <p class="superadmin__confirm-feedback" role="status" data-confirm-feedback="${escapeHTML(record.requestId)}"></p>
    </section>`;
}

function renderParameters(record: PendingConfirmationRecord): string {
    if (record.action === 'kanban.decision.review') {
        return renderDetailList([[t('superadmin.confirm.decisionAction'), t(decisionReviewLabel(record))]]);
    }
    return renderDetailList(Object.entries(record.params).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value) ?? '']));
}

function renderDecisionReview(review: NonNullable<SuperadminBatchItemRecord['decisionReview']>): string {
    return `<div class="superadmin__decision-review">${renderDetailList([
        [t('superadmin.confirm.decisionTitle'), review.title],
        [t('superadmin.confirm.decisionContent'), review.content],
        ...(review.rationale ? [[t('superadmin.confirm.decisionRationale'), review.rationale] as [string, string]] : []),
        [t('superadmin.confirm.decisionRevision'), String(review.revision)],
    ])}</div>`;
}

function renderItem(item: SuperadminBatchItemRecord, pending: boolean): string {
    return `
        <li class="superadmin__confirm-item" data-status="${escapeHTML(item.status)}">
            <span class="superadmin__confirm-target">${escapeHTML(item.targetTitle ?? item.target.id)}</span>
            <span>${escapeHTML(item.target.scope)}</span>
            <span class="superadmin__confirm-outcome">${escapeHTML(t(`superadmin.confirm.status.${item.status}`))}${item.code ? ` · ${escapeHTML(item.code)}` : ''}</span>
            ${item.targetSessionUrl ? `<a class="superadmin__link" href="${escapeHTML(item.targetSessionUrl)}" data-confirm-session>${escapeHTML(t('superadmin.runs.openSession'))}</a>` : ''}
            ${item.resultUrl ? `<a class="superadmin__link" href="${escapeHTML(item.resultUrl)}">${escapeHTML(t('superadmin.resources.open'))}</a>` : ''}
            ${item.message ? `<span>${escapeHTML(item.message)}</span>` : ''}
            ${pending && item.decisionReview ? renderDecisionReview(item.decisionReview) : ''}
        </li>`;
}

function renderActions(record: PendingConfirmationRecord, status: PendingConfirmationRecord['status'], discuss: boolean, review: boolean): string {
    const id = escapeHTML(record.requestId);
    const button = (action: string, label: Parameters<typeof t>[0], primary = false) =>
        `<button type="button" class="superadmin__btn${primary ? ' superadmin__btn--primary' : ''}" data-confirm-${action}="${id}">${escapeHTML(t(label))}</button>`;
    const buttons = [];
    const needsPreview = record.action === 'kanban.decision.review' && record.items.some(item => !item.decisionReview);
    const approve = record.action === 'kanban.decision.review' ? decisionReviewLabel(record) : 'superadmin.confirm.approve';
    if (status === 'pending') buttons.push(needsPreview ? button('repreview', 'superadmin.confirm.repreview', true) : button('approve', approve, true));
    if (status === 'conflicted' || status === 'expired') buttons.push(button('repreview', 'superadmin.confirm.repreview', true));
    if (discuss) buttons.push(button('discuss', 'superadmin.confirm.discuss'));
    if (status === 'pending') buttons.push(button('reject', 'superadmin.confirm.reject'));
    if (review) buttons.push(button('review', 'superadmin.confirm.prepareDecisionReview', true));
    return buttons.length ? `<div class="superadmin__confirm-actions">${buttons.join('')}</div>` : '';
}

function decisionReviewLabel(record: PendingConfirmationRecord) {
    return record.params.accept ? 'superadmin.action.decision.accept' : 'superadmin.action.decision.reject';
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
        if (discussId) {if (!inflight.has(discussId)) discussDecision(target, options, discussId); return;}
        const approveId = target.dataset.confirmApprove;
        const rejectId = target.dataset.confirmReject;
        const repreviewId = target.dataset.confirmRepreview;
        const reviewId = target.dataset.confirmReview;
        const requestId = approveId ?? rejectId ?? repreviewId ?? reviewId;
        if (!requestId || inflight.has(requestId)) return;

        inflight.add(requestId);
        const card = target.closest<HTMLElement>('.superadmin__confirm-card');
        setBusy(card, true);
        try {
            const record = options.getRecord(requestId);
            if (!record) return;
            const next = reviewId ? await options.onReviewDecision?.(record)
                : await applyCardAction(record, Boolean(approveId), Boolean(rejectId), options.superadmin);
            if (next) options.onChanged(next);
        } catch (error) {
            const currentCard = [...container.querySelectorAll<HTMLElement>('[data-request-id]')].find(row => row.dataset.requestId === requestId);
            const feedback = currentCard?.querySelector<HTMLElement>('.superadmin__confirm-feedback');
            if (feedback) feedback.textContent = error instanceof Error ? error.message : String(error);
        } finally {
            setBusy(card, false);
            inflight.delete(requestId);
        }
    };
    container.addEventListener('click', onClick);
    return () => container.removeEventListener('click', onClick);
}

function discussDecision(target: HTMLButtonElement, options: ConfirmationCardOptions, requestId: string): void {
    const record = options.getRecord(requestId);
    const feedback = target.closest('.superadmin__confirm-card')?.querySelector<HTMLElement>('.superadmin__confirm-feedback');
    if (!record || !options.onDiscuss || !canDiscussDecision(record)) {
        if (feedback) feedback.textContent = t('superadmin.confirm.discussUnavailable');
        return;
    }
    const started = performance.now();
    const fields = () => ({operationId: record.operationId, requestId, stage: 'prepare-draft', durationMs: Math.round(performance.now() - started)});
    try {
        options.onDiscuss(record);
        if (feedback) feedback.textContent = t('superadmin.confirm.discussReady');
        log.debug('decision.discuss', {...fields(), result: 'success'});
    } catch (error) {
        if (feedback) feedback.textContent = error instanceof Error ? error.message : t('superadmin.confirm.discussUnavailable');
        const code = (error as {code?: unknown})?.code;
        log.warn('decision.discuss', {...fields(), result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code) ? code : 'DECISION_DISCUSSION_DRAFT_FAILED'});
    }
}

async function applyCardAction(record: PendingConfirmationRecord, approve: boolean, reject: boolean, port: SuperadminPort) {
    if (approve) {
        const receipt = await port.confirmAction({requestId: record.requestId, expectedDigest: record.digest,
            expectedAuthorizationRevision: record.authorizationRevision});
        return {...record, status: 'confirmed' as const, receipt, items: receipt.items};
    }
    if (reject) return port.rejectAction(record.requestId);
    const {action, params, sessionId} = record;
    const targets = record.items.map(item => ({...item.target, revision: undefined}));
    return record.isBatch
        ? port.proposeBatchAction({action, targets, params, sessionId, queryComplete: true})
        : port.proposeAction({action, target: targets[0], params, sessionId});
}

function setBusy(card: HTMLElement | null, busy: boolean): void {
    card?.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = busy; });
}

function formatStatus(record: PendingConfirmationRecord, status: PendingConfirmationRecord['status']): string {
    const outcome = status === 'confirmed' ? record.receipt?.status ?? 'executing' : status;
    return t(`superadmin.confirm.status.${outcome}`);
}

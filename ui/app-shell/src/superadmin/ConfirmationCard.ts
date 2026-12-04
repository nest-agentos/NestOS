import { escapeHTML, t } from '@nestos/common';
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
}

/** Renders a structured pending confirmation card and handles idempotent confirm/reject actions. */
export function renderConfirmationCard(record: PendingConfirmationRecord): string {
    const status = record.status === 'pending' && record.expiresAt <= Date.now() ? 'expired' : record.status;
    const pending = status === 'pending';
    return `<section class="superadmin__confirm-card" data-request-id="${escapeHTML(record.requestId)}" data-status="${status}">
        <header class="superadmin__confirm-header">
            <strong class="superadmin__confirm-title">${escapeHTML(record.summary)}</strong>
            <span class="superadmin__badge">${escapeHTML(formatStatus(record, status))}</span>
        </header>
        ${pending ? `<p class="superadmin__confirm-impact">${escapeHTML(record.impact)}</p>
            ${renderDetailList(Object.entries(record.params).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value) ?? '']))}` : ''}
        <div class="superadmin__confirm-meta">
            ${pending ? `<span>${escapeHTML(t('superadmin.confirm.expires', {time: new Date(record.expiresAt).toLocaleTimeString()}))}</span>` : ''}
            ${record.isBatch ? `<span>${escapeHTML(t('superadmin.confirm.batchCount', {count: record.items.length}))}</span>` : ''}
        </div>
        ${record.conflictReason ? `<p class="superadmin__error">${escapeHTML(record.conflictReason)}</p>` : ''}
        <ul class="superadmin__confirm-items">${record.items.map(renderItem).join('')}</ul>
        ${renderActions(record, status)}
        <p class="superadmin__confirm-feedback" role="status" data-confirm-feedback="${escapeHTML(record.requestId)}"></p>
    </section>`;
}

function renderItem(item: SuperadminBatchItemRecord): string {
    return `
        <li class="superadmin__confirm-item" data-status="${escapeHTML(item.status)}">
            <span class="superadmin__confirm-target">${escapeHTML(item.targetTitle ?? item.target.id)}</span>
            <span>${escapeHTML(item.target.scope)}</span>
            <span class="superadmin__confirm-outcome">${escapeHTML(t(`superadmin.confirm.status.${item.status}`))}${item.code ? ` · ${escapeHTML(item.code)}` : ''}</span>
            ${item.targetSessionUrl ? `<a class="superadmin__link" href="${escapeHTML(item.targetSessionUrl)}" data-confirm-session>${escapeHTML(t('superadmin.runs.openSession'))}</a>` : ''}
            ${item.resultUrl ? `<a class="superadmin__link" href="${escapeHTML(item.resultUrl)}">${escapeHTML(t('superadmin.resources.open'))}</a>` : ''}
            ${item.message ? `<span>${escapeHTML(item.message)}</span>` : ''}
        </li>`;
}

function renderActions(record: PendingConfirmationRecord, status: PendingConfirmationRecord['status']): string {
    return status === 'pending'
        ? `<div class="superadmin__confirm-actions">
                <button type="button" class="superadmin__btn superadmin__btn--primary" data-confirm-approve="${escapeHTML(record.requestId)}" data-confirm-digest="${escapeHTML(record.digest)}" data-confirm-revision="${record.authorizationRevision}">${escapeHTML(t('superadmin.confirm.approve'))}</button>
            <button type="button" class="superadmin__btn" data-confirm-reject="${escapeHTML(record.requestId)}">${escapeHTML(t('superadmin.confirm.reject'))}</button>
        </div>`
        : status === 'conflicted' || status === 'expired'
            ? `<div class="superadmin__confirm-actions">
                <button type="button" class="superadmin__btn superadmin__btn--primary" data-confirm-repreview="${escapeHTML(record.requestId)}">${escapeHTML(t('superadmin.confirm.repreview'))}</button>
            </div>`
            : '';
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
        const approveId = target.dataset.confirmApprove;
        const rejectId = target.dataset.confirmReject;
        const repreviewId = target.dataset.confirmRepreview;
        const requestId = approveId ?? rejectId ?? repreviewId;
        if (!requestId || inflight.has(requestId)) return;

        inflight.add(requestId);
        const card = target.closest<HTMLElement>('.superadmin__confirm-card');
        setBusy(card, true);
        try {
            const record = options.getRecord(requestId);
            if (record) options.onChanged(await applyCardAction(record, Boolean(approveId), Boolean(rejectId), options.superadmin));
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

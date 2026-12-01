import { escapeHTML, t } from '@nestos/common';
import {renderDetailList} from '@nestos/workbench-ui';
import type {
    PendingConfirmationRecord,
    SuperadminActionReceipt,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';

export interface ConfirmationCardOptions {
    superadmin: SuperadminPort;
    onResolved?: (receipt?: SuperadminActionReceipt) => void;
    onRepreview?: (record: PendingConfirmationRecord) => void;
}

/** Renders a structured pending confirmation card and handles idempotent confirm/reject actions. */
export function renderConfirmationCard(record: PendingConfirmationRecord): string {
    const expiry = new Date(record.expiresAt).toLocaleTimeString();
    const statusLabel = formatStatus(record);
    const itemsHtml = record.items.map(item => `
        <li class="superadmin__confirm-item" data-status="${escapeHTML(item.status)}">
            <span class="superadmin__confirm-target">${escapeHTML(item.target.kind)}:${escapeHTML(item.target.id)}</span>
            <span>${escapeHTML(item.target.scope)}</span>
            <span class="superadmin__confirm-outcome">${escapeHTML(item.status)}${item.code ? ` · ${escapeHTML(item.code)}` : ''}</span>
            ${item.targetSessionUrl ? `<a class="superadmin__link" href="${escapeHTML(item.targetSessionUrl)}">${escapeHTML(t('superadmin.runs.openSession'))}</a>` : ''}
        </li>
    `).join('');

    const actionsHtml = record.status === 'pending'
        ? `<div class="superadmin__confirm-actions">
                <button type="button" class="superadmin__btn superadmin__btn--primary" data-confirm-approve="${escapeHTML(record.requestId)}" data-confirm-digest="${escapeHTML(record.digest)}" data-confirm-revision="${record.authorizationRevision}">${escapeHTML(t('superadmin.confirm.approve'))}</button>
            <button type="button" class="superadmin__btn" data-confirm-reject="${escapeHTML(record.requestId)}">${escapeHTML(t('superadmin.confirm.reject'))}</button>
        </div>`
        : record.status === 'conflicted'
            ? `<div class="superadmin__confirm-actions">
                <button type="button" class="superadmin__btn superadmin__btn--primary" data-confirm-repreview="${escapeHTML(record.requestId)}">${escapeHTML(t('superadmin.confirm.repreview'))}</button>
            </div>`
            : '';

    return `<section class="superadmin__confirm-card" data-request-id="${escapeHTML(record.requestId)}" data-status="${escapeHTML(record.status)}">
        <header class="superadmin__confirm-header">
            <strong class="superadmin__confirm-title">${escapeHTML(t('superadmin.confirm.title'))}: ${escapeHTML(record.action)}</strong>
            <span class="superadmin__badge">${escapeHTML(statusLabel)}</span>
        </header>
        <p class="superadmin__confirm-summary">${escapeHTML(record.summary)}</p>
        <p class="superadmin__confirm-impact">${escapeHTML(record.impact)}</p>
        ${renderDetailList(Object.entries(record.params).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value) ?? '']))}
        <div class="superadmin__confirm-meta">
            <span>${escapeHTML(t('superadmin.confirm.expires', { time: expiry }))}</span>
            ${record.isBatch ? `<span>${escapeHTML(t('superadmin.confirm.batchCount', { count: record.items.length }))}</span>` : ''}
        </div>
        ${record.conflictReason ? `<p class="superadmin__error">${escapeHTML(t('superadmin.confirm.conflict', { reason: record.conflictReason }))}</p>` : ''}
        <ul class="superadmin__confirm-items">${itemsHtml}</ul>
        ${actionsHtml}
        <p class="superadmin__confirm-feedback" data-confirm-feedback="${escapeHTML(record.requestId)}"></p>
    </section>`;
}

export function bindConfirmationCards(container: HTMLElement, options: ConfirmationCardOptions): () => void {
    const inflight = new Set<string>();
    const onClick = async (event: Event) => {
        const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
        if (!target || !container.contains(target)) return;
        const approveId = target.dataset.confirmApprove;
        const rejectId = target.dataset.confirmReject;
        const repreviewId = target.dataset.confirmRepreview;
        const requestId = approveId ?? rejectId ?? repreviewId;
        if (!requestId || inflight.has(requestId)) return;

        if (repreviewId) {
            const record = await options.superadmin.getConfirmation(repreviewId).catch(() => undefined);
            if (record) options.onRepreview?.(record);
            return;
        }

        inflight.add(requestId);
        const card = target.closest<HTMLElement>('.superadmin__confirm-card');
        card?.querySelectorAll<HTMLButtonElement>('button').forEach(btn => { btn.disabled = true; });
        const feedback = card?.querySelector<HTMLElement>('.superadmin__confirm-feedback');
        try {
            if (approveId) {
                const receipt = await options.superadmin.confirmAction({
                    requestId: approveId,
                    expectedDigest: target.dataset.confirmDigest ?? '',
                    expectedAuthorizationRevision: Number(target.dataset.confirmRevision),
                });
                if (feedback) feedback.textContent = t('superadmin.confirm.confirmed', { status: receipt.status });
                options.onResolved?.(receipt);
            } else if (rejectId) {
                await options.superadmin.rejectAction(rejectId);
                if (feedback) feedback.textContent = t('superadmin.confirm.rejected');
                options.onResolved?.();
            }
        } catch (error) {
            if (feedback) feedback.textContent = error instanceof Error ? error.message : String(error);
            card?.querySelectorAll<HTMLButtonElement>('button').forEach(btn => { btn.disabled = false; });
        } finally {
            inflight.delete(requestId);
        }
    };
    container.addEventListener('click', onClick);
    return () => container.removeEventListener('click', onClick);
}

function formatStatus(record: PendingConfirmationRecord): string {
    if (record.status === 'confirmed' && record.receipt) {
        return t('superadmin.confirm.confirmed', { status: record.receipt.status });
    }
    if (record.status === 'rejected') return t('superadmin.confirm.rejected');
    return record.status;
}

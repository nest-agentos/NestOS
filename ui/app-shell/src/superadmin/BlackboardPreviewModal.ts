import {escapeHTML, t} from '@nestos/common';
import type {
    BlackboardItemPreview,
    SuperadminActionName,
    SuperadminBlackboardItem,
} from '@nestos/app-contracts/superadmin';
import {renderBlackboardMarkdown} from './blackboard-markdown';

export interface PreviewModalItem {
    datasetId: string;
    collectionId?: string;
    item: SuperadminBlackboardItem;
}

export interface PreviewModalCallbacks {
    loadPreview(entry: PreviewModalItem): Promise<BlackboardItemPreview>;
    isSelected(entry: PreviewModalItem): boolean;
    isPinned(entry: PreviewModalItem): boolean;
    actionsFor(entry: PreviewModalItem): Array<{action: SuperadminActionName; label: string; danger: boolean}>;
    onToggleSelect(entry: PreviewModalItem): void;
    onTogglePin(entry: PreviewModalItem): void;
    onReference(entry: PreviewModalItem): void;
    onDirectAction(entry: PreviewModalItem, action: SuperadminActionName): Promise<void>;
    onOpenUrl?: (url: string) => void;
}

export interface BlackboardPreviewModal {
    open(entries: readonly PreviewModalItem[], index: number): void;
    refreshMeta(): void;
    close(): void;
}

/** Creates a scrollable floating preview modal for blackboard table/list records with keyboard navigation. */
export function createBlackboardPreviewModal(callbacks: PreviewModalCallbacks): BlackboardPreviewModal {
    const backdrop = document.createElement('div');
    backdrop.className = 'superadmin__bb-preview-backdrop';
    backdrop.hidden = true;
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    let entries: PreviewModalItem[] = [];
    let currentIndex = 0;
    let loadSeq = 0;
    let loading = false;
    let preview: BlackboardItemPreview | undefined;
    let errorText = '';
    let isOpen = false;

    function current(): PreviewModalItem | undefined {
        return entries[currentIndex];
    }

    function render(): void {
        const entry = current();
        if (!entry) return;
        const {item} = entry;
        const selected = callbacks.isSelected(entry);
        const pinned = callbacks.isPinned(entry);
        const actions = callbacks.actionsFor(entry);
        const time = item.timestamp ? new Date(item.timestamp).toLocaleString() : '';
        const meta = [preview?.subtitle ?? item.subtitle, preview?.source ?? item.source, time].filter(Boolean).join(' · ');
        const status = preview?.status ?? item.status;

        let bodyHtml = '';
        if (loading) {
            bodyHtml = `<div class="superadmin__bb-preview-loading">${escapeHTML(t('superadmin.blackboard.previewLoading'))}</div>`;
        } else if (errorText) {
            bodyHtml = `<div class="superadmin__bb-preview-error">
                <p>${escapeHTML(errorText)}</p>
                <button type="button" class="superadmin__blackboard-act" data-bb-preview-retry>${escapeHTML(t('superadmin.blackboard.previewRetry'))}</button>
            </div>`;
        } else if (preview) {
            const contentHtml = preview.format === 'markdown'
                ? `<div class="superadmin__bb-md">${renderBlackboardMarkdown(preview.content, new Set(), false)}</div>`
                : `<pre class="superadmin__bb-preview-text">${escapeHTML(preview.content)}</pre>`;
            const truncated = preview.truncated
                ? `<p class="superadmin__bb-preview-truncated">${escapeHTML(t('superadmin.blackboard.previewTruncated'))}</p>` : '';
            bodyHtml = contentHtml + truncated;
        }

        const directButtons = actions.map(act =>
            `<button type="button" class="superadmin__blackboard-act${act.danger ? ' is-danger' : ' is-primary'}" data-bb-preview-action="${escapeHTML(act.action)}">${escapeHTML(act.label)}</button>`,
        ).join('');

        backdrop.innerHTML = `<div class="superadmin__bb-preview-dialog">
            <header class="superadmin__bb-preview-header">
                <div class="superadmin__bb-preview-heading">
                    <h3 class="superadmin__bb-preview-title">${escapeHTML(preview?.title ?? item.title)}</h3>
                    ${status ? `<span class="superadmin__blackboard-status">${escapeHTML(status)}</span>` : ''}
                </div>
                <div class="superadmin__bb-preview-nav">
                    <span class="superadmin__bb-preview-counter">${currentIndex + 1} / ${entries.length}</span>
                    <button type="button" class="superadmin__blackboard-mini-btn" data-bb-preview-prev${currentIndex <= 0 ? ' disabled' : ''}>↑</button>
                    <button type="button" class="superadmin__blackboard-mini-btn" data-bb-preview-next${currentIndex >= entries.length - 1 ? ' disabled' : ''}>↓</button>
                    ${item.url ? `<a class="superadmin__blackboard-mini-btn" href="${escapeHTML(item.url)}" data-bb-preview-link>${escapeHTML(t('superadmin.blackboard.openLink'))} ↗</a>` : ''}
                    <button type="button" class="superadmin__blackboard-mini-btn" data-bb-preview-close aria-label="${escapeHTML(t('superadmin.blackboard.previewClose'))}">✕</button>
                </div>
            </header>
            ${meta ? `<div class="superadmin__bb-preview-meta">${escapeHTML(meta)}</div>` : ''}
            <div class="superadmin__bb-preview-body" tabindex="0">${bodyHtml}</div>
            <footer class="superadmin__bb-preview-footer">
                <button type="button" class="superadmin__blackboard-act${selected ? ' is-primary' : ''}" data-bb-preview-select>${escapeHTML(t(selected ? 'superadmin.blackboard.previewDeselect' : 'superadmin.blackboard.previewSelect'))}</button>
                <button type="button" class="superadmin__blackboard-act" data-bb-preview-pin>${escapeHTML(t(pinned ? 'superadmin.blackboard.unpin' : 'superadmin.blackboard.pin'))}</button>
                <button type="button" class="superadmin__blackboard-act" data-bb-preview-ref>${escapeHTML(t('superadmin.blackboard.referenceToChat'))}</button>
                ${directButtons}
            </footer>
        </div>`;
    }

    async function loadCurrent(): Promise<void> {
        const entry = current();
        if (!entry) return;
        const seq = ++loadSeq;
        loading = true;
        preview = undefined;
        errorText = '';
        render();
        try {
            const loaded = await callbacks.loadPreview(entry);
            if (!isOpen || seq !== loadSeq) return;
            preview = loaded;
        } catch (error) {
            if (!isOpen || seq !== loadSeq) return;
            errorText = error instanceof Error ? error.message : String(error);
        } finally {
            if (isOpen && seq === loadSeq) {
                loading = false;
                render();
            }
        }
    }

    function move(delta: number): void {
        const next = currentIndex + delta;
        if (next < 0 || next >= entries.length) return;
        currentIndex = next;
        void loadCurrent();
    }

    function close(): void {
        if (!isOpen) return;
        isOpen = false;
        loadSeq++;
        backdrop.hidden = true;
        backdrop.remove();
        document.removeEventListener('keydown', onKeyDown);
    }

    const onKeyDown = (event: KeyboardEvent) => {
        if (!isOpen) return;
        if (event.key === 'Escape') {event.preventDefault(); close();}
        else if (event.key === 'ArrowUp') {event.preventDefault(); move(-1);}
        else if (event.key === 'ArrowDown') {event.preventDefault(); move(1);}
        else if (event.key === ' ' && !(event.target instanceof HTMLButtonElement)) {
            const entry = current();
            if (entry) {event.preventDefault(); callbacks.onToggleSelect(entry); render();}
        }
    };

    backdrop.addEventListener('click', event => {
        if (event.target === backdrop) {close(); return;}
        const target = event.target as HTMLElement | null;
        if (!target) return;
        const entry = current();
        if (!entry) return;
        const link = target.closest<HTMLAnchorElement>('[data-bb-preview-link], [data-bb-link]');
        if (link && callbacks.onOpenUrl && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            const href = link.hash || link.getAttribute('href') || '';
            close();
            callbacks.onOpenUrl(href);
            return;
        }
        if (target.closest('[data-bb-preview-close]')) {close(); return;}
        if (target.closest('[data-bb-preview-prev]')) {move(-1); return;}
        if (target.closest('[data-bb-preview-next]')) {move(1); return;}
        if (target.closest('[data-bb-preview-retry]')) {void loadCurrent(); return;}
        if (target.closest('[data-bb-preview-select]')) {callbacks.onToggleSelect(entry); render(); return;}
        if (target.closest('[data-bb-preview-pin]')) {callbacks.onTogglePin(entry); render(); return;}
        if (target.closest('[data-bb-preview-ref]')) {callbacks.onReference(entry); close(); return;}
        const actBtn = target.closest<HTMLButtonElement>('[data-bb-preview-action]');
        if (actBtn?.dataset.bbPreviewAction) {
            const action = actBtn.dataset.bbPreviewAction as SuperadminActionName;
            close();
            void callbacks.onDirectAction(entry, action);
        }
    });

    return {
        open(list, index) {
            entries = [...list];
            currentIndex = Math.max(0, Math.min(index, entries.length - 1));
            isOpen = true;
            backdrop.hidden = false;
            if (!backdrop.isConnected) document.body.append(backdrop);
            document.addEventListener('keydown', onKeyDown);
            void loadCurrent();
        },
        refreshMeta() {
            if (isOpen) render();
        },
        close,
    };
}

import {createModuleLogger, escapeHTML, randomUUID, t} from '@nestos/common';
import type {
    PendingConfirmationRecord,
    SuperadminActionName,
    SuperadminBlackboardDataset,
    SuperadminBlackboardItem,
    SuperadminBlackboardSnapshot,
    SuperadminChangeEvent,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';
import {ViewRefresh} from '../lifecycle/view-refresh';

const log = createModuleLogger('superadmin-blackboard');
const PINNED_TAB = '__pinned__';
const BLOCKED_DIRECT_ACTIONS = new Set<SuperadminActionName>(['swarm.create', 'mail.archive', 'session.archive', 'swarm.archive']);
const DANGER_ACTIONS = new Set<SuperadminActionName>(['mail.delete', 'mail.google', 'session.stop', 'schedule.cancel', 'run.cancel', 'kanban.task.cancel']);

const ACTION_LABEL_KEYS: Partial<Record<SuperadminActionName, Parameters<typeof t>[0]>> = {
    'mail.delete': 'superadmin.blackboard.action.mail.delete',
    'mail.google': 'superadmin.blackboard.action.mail.google',
    'session.stop': 'superadmin.blackboard.action.session.stop',
    'schedule.pause': 'superadmin.blackboard.action.schedule.pause',
    'schedule.resume': 'superadmin.blackboard.action.schedule.resume',
    'schedule.cancel': 'superadmin.blackboard.action.schedule.cancel',
    'schedule.run_now': 'superadmin.blackboard.action.schedule.run_now',
    'run.cancel': 'superadmin.blackboard.action.run.cancel',
    'run.reconcile': 'superadmin.blackboard.action.run.reconcile',
    'notification.mark_read': 'superadmin.blackboard.action.notification.mark_read',
    'notification.mark_unread': 'superadmin.blackboard.action.notification.mark_unread',
    'kanban.pause': 'superadmin.blackboard.action.kanban.pause',
    'kanban.resume': 'superadmin.blackboard.action.kanban.resume',
    'kanban.task.run': 'superadmin.blackboard.action.kanban.task.run',
    'kanban.task.pause': 'superadmin.blackboard.action.kanban.task.pause',
    'kanban.task.resume': 'superadmin.blackboard.action.kanban.task.resume',
    'kanban.task.cancel': 'superadmin.blackboard.action.kanban.task.cancel',
    'kanban.decision.run': 'superadmin.blackboard.action.kanban.decision.run',
};

export interface ManagementBlackboardOptions {
    port: SuperadminPort;
    sessionId: string;
    branch: string;
    canOperate: boolean;
    isActive?: () => boolean;
    onProposed: (record: PendingConfirmationRecord) => void;
    onOpenUrl?: (url: string) => void;
    onInsertPrompt?: (text: string) => Promise<void> | void;
    onSendPrompt?: (text: string) => Promise<void> | void;
    report?: (error: unknown) => void;
}

export interface ManagementBlackboardHandle {
    element: HTMLElement;
    invalidate(event: SuperadminChangeEvent): void;
    syncConfirmations(records: readonly PendingConfirmationRecord[]): void;
    start(): void;
    close(): void;
}

interface PinnedEntry {
    datasetId: string;
    collectionId?: string;
    item: SuperadminBlackboardItem;
}

function refKey(ref: NonNullable<SuperadminBlackboardItem['ref']>): string {
    return `${ref.kind}:${ref.scope}:${ref.id}`;
}

function formatSelectionPrompt(header: string, entries: readonly PinnedEntry[]): string {
    const lines = entries.map((entry, idx) => {
        const {item, collectionId} = entry;
        const locator = collectionId && item.collectionIndex !== undefined
            ? `collectionId=${collectionId} index=${item.collectionIndex}`
            : item.ref ? `ref=${item.ref.kind}:${item.ref.scope}:${item.ref.id}` : `id=${item.id}`;
        const meta = [item.subtitle, item.status, item.source].filter(Boolean).join(' · ');
        return `${idx + 1}. ${item.title}${meta ? ` (${meta})` : ''} [${locator}]`;
    });
    return `${header}\n${lines.join('\n')}`;
}

function actionLabel(action: SuperadminActionName): string {
    const key = ACTION_LABEL_KEYS[action];
    return key ? t(key) : action;
}

function commonActions(items: readonly SuperadminBlackboardItem[]): SuperadminActionName[] {
    if (!items.length) return [];
    let shared = new Set((items[0].availableActions ?? []).filter(action => !BLOCKED_DIRECT_ACTIONS.has(action)));
    for (const item of items.slice(1)) {
        const next = new Set(item.availableActions ?? []);
        shared = new Set([...shared].filter(action => next.has(action)));
        if (!shared.size) break;
    }
    return [...shared];
}

function matchesFilter(item: SuperadminBlackboardItem, query: string): boolean {
    if (!query) return true;
    const haystack = [item.title, item.subtitle, item.status, item.source].filter(Boolean).join(' ').toLowerCase();
    return query.toLowerCase().split(/\s+/).every(token => haystack.includes(token));
}

function renderItemRow(item: SuperadminBlackboardItem, checked: boolean, pinned: boolean, liveStatus?: string): string {
    const id = escapeHTML(item.id);
    const status = liveStatus ?? item.status;
    const time = item.timestamp ? new Date(item.timestamp).toLocaleString() : '';
    const meta = [item.subtitle, item.source, time].filter(Boolean).join(' · ');
    return `<li class="superadmin__blackboard-item" data-bb-item="${id}" data-selected="${checked}"${liveStatus ? ` data-op-status="${escapeHTML(liveStatus)}"` : ''}>
        <label class="superadmin__blackboard-check">
            <input type="checkbox" data-bb-select="${id}"${checked ? ' checked' : ''}>
        </label>
        <div class="superadmin__blackboard-item-content">
            <div class="superadmin__blackboard-item-top">
                <bdi class="superadmin__blackboard-item-title">${escapeHTML(item.title)}</bdi>
                ${status ? `<span class="superadmin__blackboard-status">${escapeHTML(status)}</span>` : ''}
            </div>
            ${meta ? `<div class="superadmin__blackboard-item-meta">${escapeHTML(meta)}</div>` : ''}
        </div>
        <div class="superadmin__blackboard-item-tools">
            ${item.url ? `<a class="superadmin__blackboard-icon-btn" href="${escapeHTML(item.url)}" data-bb-link title="${escapeHTML(t('superadmin.blackboard.openLink'))}" aria-label="${escapeHTML(t('superadmin.blackboard.openLink'))}">↗</a>` : ''}
            <button type="button" class="superadmin__blackboard-icon-btn" data-bb-pin="${id}" data-pinned="${pinned}" title="${escapeHTML(t(pinned ? 'superadmin.blackboard.unpin' : 'superadmin.blackboard.pin'))}" aria-pressed="${pinned}">${pinned ? '★' : '☆'}</button>
        </div>
    </li>`;
}

/** Mounts the collaborative superadmin blackboard panel inside a management session tab. */
export function mountManagementBlackboard(host: HTMLElement, options: ManagementBlackboardOptions): ManagementBlackboardHandle {
    const root = document.createElement('aside');
    root.className = 'superadmin__blackboard';
    root.hidden = true;
    root.setAttribute('aria-label', t('superadmin.blackboard.title'));

    let snapshot: SuperadminBlackboardSnapshot | undefined;
    let activeTab = '';
    let collapsed = false;
    let filterText = '';
    let busy = false;
    let closed = false;
    let revision = 0;
    let feedback: {text: string; error?: boolean} | undefined;
    const selectedByTab = new Map<string, Set<string>>();
    const pinnedMap = new Map<string, PinnedEntry>();
    const liveStatuses = new Map<string, string>();

    const visible = () => !closed && !document.hidden && !host.hidden && !host.inert && (options.isActive?.() ?? true);

    const refresh = new ViewRefresh({
        visible,
        delay: 150,
        report: () => {},
        run: async () => {
            if (!options.port.readBlackboard) return;
            const started = performance.now(), operationId = randomUUID(), requested = revision;
            const fields = {operation: 'superadmin.blackboard.read', operationId, sessionId: options.sessionId, stage: 'read'};
            try {
                const next = await options.port.readBlackboard(options.sessionId, options.branch);
                if (closed || requested !== revision) return;
                applySnapshot(next);
                log.debug('blackboard.read', {...fields, result: 'success', count: next?.datasets.length ?? 0, durationMs: Math.round(performance.now() - started)});
            } catch (error) {
                const code = String((error as {code?: unknown})?.code ?? 'BLACKBOARD_READ_FAILED');
                log.warn('blackboard.read', {...fields, result: 'failure', code: /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'BLACKBOARD_READ_FAILED', durationMs: Math.round(performance.now() - started)});
                if (!closed && snapshot) {
                    feedback = {text: t('superadmin.blackboard.readFailed'), error: true};
                    render();
                }
            }
        },
    });

    function selectionFor(tabId: string): Set<string> {
        let set = selectedByTab.get(tabId);
        if (!set) {
            set = new Set();
            selectedByTab.set(tabId, set);
        }
        return set;
    }

    function syncHostClasses(): void {
        const hasBoard = !root.hidden;
        host.classList.toggle('superadmin__has-blackboard', hasBoard);
        host.classList.toggle('superadmin__blackboard-collapsed', hasBoard && collapsed);
    }

    function applySnapshot(next: SuperadminBlackboardSnapshot | undefined): void {
        const hadData = Boolean(snapshot?.datasets.length);
        snapshot = next;
        const datasets = snapshot?.datasets ?? [];
        if (!datasets.length && !pinnedMap.size) {
            root.hidden = true;
            syncHostClasses();
            return;
        }
        if (!activeTab || (activeTab !== PINNED_TAB && !datasets.some(ds => ds.id === activeTab))) {
            activeTab = datasets[0]?.id ?? PINNED_TAB;
        }
        if (!hadData && datasets.length) collapsed = false;
        for (const ds of datasets) {
            const validIds = new Set(ds.items.map(item => item.id));
            const sel = selectedByTab.get(ds.id);
            if (sel) for (const id of [...sel]) if (!validIds.has(id)) sel.delete(id);
        }
        root.hidden = false;
        render();
    }

    function currentDataset(): SuperadminBlackboardDataset | undefined {
        return activeTab === PINNED_TAB ? undefined : snapshot?.datasets.find(ds => ds.id === activeTab);
    }

    function currentEntries(): PinnedEntry[] {
        if (activeTab === PINNED_TAB) return [...pinnedMap.values()];
        const ds = currentDataset();
        if (!ds) return [];
        return ds.items.map(item => ({datasetId: ds.id, collectionId: ds.collectionId, item}));
    }

    function visibleEntries(): PinnedEntry[] {
        return currentEntries().filter(entry => matchesFilter(entry.item, filterText.trim()));
    }

    function selectedEntries(): PinnedEntry[] {
        const sel = selectionFor(activeTab);
        return currentEntries().filter(entry => sel.has(entry.item.id));
    }

    function renderTabs(datasets: readonly SuperadminBlackboardDataset[]): string {
        const tabs = datasets.map(ds => {
            const active = activeTab === ds.id;
            return `<button type="button" class="superadmin__blackboard-tab" data-bb-tab="${escapeHTML(ds.id)}" role="tab" aria-selected="${active}">${escapeHTML(ds.title)} (${ds.items.length})</button>`;
        });
        const pinActive = activeTab === PINNED_TAB;
        tabs.push(`<button type="button" class="superadmin__blackboard-tab" data-bb-tab="${PINNED_TAB}" role="tab" aria-selected="${pinActive}">${escapeHTML(t('superadmin.blackboard.pinnedTab', {count: pinnedMap.size}))}</button>`);
        return `<div class="superadmin__blackboard-tabs" role="tablist">${tabs.join('')}</div>`;
    }

    function renderActionBar(picked: readonly PinnedEntry[]): string {
        if (!picked.length) return '<div class="superadmin__blackboard-actions" hidden></div>';
        const ds = currentDataset();
        const actions = ds && options.canOperate && options.port.proposeBlackboardAction
            ? commonActions(picked.map(entry => entry.item)) : [];
        const directButtons = actions.map(action => {
            const cls = DANGER_ACTIONS.has(action) ? ' is-danger' : ' is-primary';
            return `<button type="button" class="superadmin__blackboard-act${cls}" data-bb-action="${escapeHTML(action)}"${busy ? ' disabled' : ''}>${escapeHTML(actionLabel(action))}</button>`;
        });
        const promptButtons = [
            `<button type="button" class="superadmin__blackboard-act is-primary" data-bb-prompt="reference"${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.referenceToChat'))}</button>`,
            `<button type="button" class="superadmin__blackboard-act" data-bb-prompt="summarize"${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.summarize'))}</button>`,
            `<button type="button" class="superadmin__blackboard-act" data-bb-prompt="analyze"${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.analyze'))}</button>`,
        ];
        return `<div class="superadmin__blackboard-actions">${[...directButtons, ...promptButtons].join('')}</div>`;
    }

    function render(): void {
        const datasets = snapshot?.datasets ?? [];
        const totalItems = datasets.reduce((sum, ds) => sum + ds.items.length, 0);
        const sel = selectionFor(activeTab);
        const picked = selectedEntries();
        const shown = visibleEntries();
        const ds = currentDataset();

        syncHostClasses();

        const partialText = ds && !ds.complete && ds.totalCount && ds.totalCount > ds.items.length
            ? t('superadmin.blackboard.partialNotice', {total: ds.totalCount}) : '';

        const listMarkup = shown.length
            ? `<ul class="superadmin__blackboard-list">${shown.map(entry => {
                const status = entry.item.ref ? liveStatuses.get(refKey(entry.item.ref)) : undefined;
                return renderItemRow(entry.item, sel.has(entry.item.id), pinnedMap.has(entry.item.id), status);
            }).join('')}</ul>`
            : `<div class="superadmin__blackboard-empty">${escapeHTML(t(activeTab === PINNED_TAB ? 'superadmin.blackboard.pinnedEmpty' : 'superadmin.blackboard.empty'))}</div>`;

        const titleSuffix = picked.length ? ` · ${t('superadmin.blackboard.selectedCount', {count: picked.length})}` : '';
        const activeEl = document.activeElement;
        const preserveFilterFocus = activeEl instanceof HTMLInputElement && activeEl.dataset.bbFilter !== undefined;
        const selectionStart = preserveFilterFocus ? activeEl.selectionStart : null;

        root.innerHTML = `<header class="superadmin__blackboard-header">
            <span class="superadmin__blackboard-title">${escapeHTML(t('superadmin.blackboard.toggle', {count: totalItems}) + titleSuffix)}</span>
            <button type="button" class="superadmin__blackboard-toggle" data-bb-toggle aria-expanded="${!collapsed}">${escapeHTML(t(collapsed ? 'superadmin.blackboard.expand' : 'superadmin.blackboard.collapse'))}</button>
        </header>
        <div class="superadmin__blackboard-body"${collapsed ? ' hidden' : ''}>
            ${renderTabs(datasets)}
            <div class="superadmin__blackboard-controls">
                <input type="search" class="superadmin__blackboard-filter" data-bb-filter value="${escapeHTML(filterText)}" placeholder="${escapeHTML(t('superadmin.blackboard.filterPlaceholder'))}" aria-label="${escapeHTML(t('superadmin.blackboard.filterPlaceholder'))}">
                <div class="superadmin__blackboard-select-tools">
                    <button type="button" class="superadmin__blackboard-mini-btn" data-bb-bulk="all">${escapeHTML(t('superadmin.blackboard.selectAll'))}</button>
                    <button type="button" class="superadmin__blackboard-mini-btn" data-bb-bulk="invert">${escapeHTML(t('superadmin.blackboard.invert'))}</button>
                    <button type="button" class="superadmin__blackboard-mini-btn" data-bb-bulk="clear"${sel.size ? '' : ' disabled'}>${escapeHTML(t('superadmin.blackboard.clearSelection'))}</button>
                </div>
            </div>
            <p class="superadmin__blackboard-notice"${partialText ? '' : ' hidden'}>${escapeHTML(partialText)}</p>
            ${listMarkup}
            ${renderActionBar(picked)}
            <p class="superadmin__blackboard-feedback" role="status"${feedback ? '' : ' hidden'}${feedback?.error ? ' data-state="error"' : ''}>${escapeHTML(feedback?.text ?? '')}</p>
        </div>`;

        if (preserveFilterFocus) {
            const nextInput = root.querySelector<HTMLInputElement>('[data-bb-filter]');
            if (nextInput) {
                nextInput.focus();
                if (selectionStart !== null) nextInput.setSelectionRange(selectionStart, selectionStart);
            }
        }
    }

    async function runDirectAction(action: SuperadminActionName): Promise<void> {
        const ds = currentDataset();
        const picked = selectedEntries();
        if (!ds || !picked.length || !options.port.proposeBlackboardAction || busy) return;
        busy = true;
        feedback = undefined;
        render();
        const started = performance.now(), operationId = randomUUID();
        try {
            const record = await options.port.proposeBlackboardAction({
                sessionId: options.sessionId,
                branch: options.branch,
                datasetId: ds.id,
                action,
                itemIds: picked.map(entry => entry.item.id),
            });
            options.onProposed(record);
            feedback = {text: t('superadmin.blackboard.actionProposed')};
            log.info('blackboard.action', {
                operation: 'superadmin.blackboard.propose', operationId, sessionId: options.sessionId,
                action, count: picked.length, requestId: record.requestId,
                stage: 'propose', result: 'success', durationMs: Math.round(performance.now() - started),
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            feedback = {text: t('superadmin.blackboard.actionFailed', {reason}), error: true};
            options.report?.(error);
            log.warn('blackboard.action', {
                operation: 'superadmin.blackboard.propose', operationId, sessionId: options.sessionId,
                action, count: picked.length, stage: 'propose', result: 'failure',
                code: String((error as {code?: unknown})?.code ?? 'BLACKBOARD_ACTION_FAILED'),
                durationMs: Math.round(performance.now() - started),
            });
        } finally {
            busy = false;
            if (!closed) render();
        }
    }

    async function runPromptAction(mode: 'reference' | 'summarize' | 'analyze'): Promise<void> {
        const picked = selectedEntries();
        if (!picked.length || busy) return;
        const headerKey = mode === 'summarize' ? 'superadmin.blackboard.promptSummarizeHeader'
            : mode === 'analyze' ? 'superadmin.blackboard.promptAnalyzeHeader'
            : 'superadmin.blackboard.promptReferenceHeader';
        const prompt = formatSelectionPrompt(t(headerKey, {count: picked.length}), picked);
        busy = true;
        feedback = undefined;
        render();
        try {
            if (mode === 'summarize' && options.onSendPrompt) {
                await options.onSendPrompt(prompt);
                feedback = {text: t('superadmin.blackboard.promptSent', {count: picked.length})};
            } else if (options.onInsertPrompt) {
                await options.onInsertPrompt(prompt);
                feedback = {text: t('superadmin.blackboard.promptInserted', {count: picked.length})};
            }
        } catch (error) {
            options.report?.(error);
        } finally {
            busy = false;
            if (!closed) render();
        }
    }

    const onClick = (event: MouseEvent) => {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        const link = target.closest<HTMLAnchorElement>('[data-bb-link]');
        if (link && options.onOpenUrl && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
            event.preventDefault();
            options.onOpenUrl(link.hash || link.getAttribute('href') || '');
            return;
        }
        if (target.closest('[data-bb-toggle]')) {
            collapsed = !collapsed;
            render();
            return;
        }
        const tabBtn = target.closest<HTMLButtonElement>('[data-bb-tab]');
        if (tabBtn?.dataset.bbTab) {
            activeTab = tabBtn.dataset.bbTab;
            feedback = undefined;
            render();
            return;
        }
        const pinBtn = target.closest<HTMLButtonElement>('[data-bb-pin]');
        if (pinBtn?.dataset.bbPin) {
            const id = pinBtn.dataset.bbPin;
            if (pinnedMap.has(id)) {
                pinnedMap.delete(id);
                selectionFor(PINNED_TAB).delete(id);
            } else {
                const entry = currentEntries().find(row => row.item.id === id);
                if (entry) pinnedMap.set(id, entry);
            }
            render();
            return;
        }
        const bulkBtn = target.closest<HTMLButtonElement>('[data-bb-bulk]');
        if (bulkBtn?.dataset.bbBulk) {
            const sel = selectionFor(activeTab);
            const shown = visibleEntries();
            if (bulkBtn.dataset.bbBulk === 'all') shown.forEach(entry => sel.add(entry.item.id));
            else if (bulkBtn.dataset.bbBulk === 'clear') sel.clear();
            else if (bulkBtn.dataset.bbBulk === 'invert') {
                for (const entry of shown) {
                    if (sel.has(entry.item.id)) sel.delete(entry.item.id);
                    else sel.add(entry.item.id);
                }
            }
            render();
            return;
        }
        const actionBtn = target.closest<HTMLButtonElement>('[data-bb-action]');
        if (actionBtn?.dataset.bbAction) {
            void runDirectAction(actionBtn.dataset.bbAction as SuperadminActionName);
            return;
        }
        const promptBtn = target.closest<HTMLButtonElement>('[data-bb-prompt]');
        if (promptBtn?.dataset.bbPrompt) {
            void runPromptAction(promptBtn.dataset.bbPrompt as 'reference' | 'summarize' | 'analyze');
        }
    };

    const onChange = (event: Event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || !input.dataset.bbSelect) return;
        const sel = selectionFor(activeTab);
        if (input.checked) sel.add(input.dataset.bbSelect);
        else sel.delete(input.dataset.bbSelect);
        render();
    };

    const onInput = (event: Event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.dataset.bbFilter === undefined) return;
        filterText = input.value;
        render();
    };

    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('input', onInput);
    host.append(root);

    return {
        element: root,
        invalidate(event: SuperadminChangeEvent) {
            if (event.kind === 'permissions') {
                revision++;
                refresh.mark('permissions');
                return;
            }
            if ((event.kind === 'blackboard' && (!event.resourceId || event.resourceId === options.sessionId))
                || event.kind === 'refresh') {
                refresh.mark(event.kind);
            }
        },
        syncConfirmations(records: readonly PendingConfirmationRecord[]) {
            let changed = false;
            for (const record of records) {
                if (record.status !== 'confirmed') continue;
                for (const item of record.items) {
                    const key = refKey(item.target);
                    const nextStatus = item.status === 'pending' && record.receipt?.status === 'executing' ? 'executing' : item.status;
                    if (liveStatuses.get(key) !== nextStatus) {
                        liveStatuses.set(key, nextStatus);
                        changed = true;
                    }
                    if (nextStatus === 'succeeded') {
                        for (const ds of snapshot?.datasets ?? []) {
                            const match = ds.items.find(row => row.ref && refKey(row.ref) === key);
                            if (match && selectionFor(ds.id).delete(match.id)) changed = true;
                        }
                    }
                }
            }
            if (changed && !closed && !root.hidden) render();
        },
        start() {
            refresh.mark('open');
        },
        close() {
            closed = true;
            void refresh.close();
            root.removeEventListener('click', onClick);
            root.removeEventListener('change', onChange);
            root.removeEventListener('input', onInput);
            host.classList.remove('superadmin__has-blackboard', 'superadmin__blackboard-collapsed');
            root.remove();
        },
    };
}

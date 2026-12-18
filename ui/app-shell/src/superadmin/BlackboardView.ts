import './superadmin.css';
import {adjustProposal,handoffPanel,proposeSelection} from './handoff';
import type {HandoffStatus} from '@nestos/app-contracts/services';
import {artifactDirectory,boardActions,reviewBar} from './board-workspace';
import {createModuleLogger, escapeHTML, randomUUID, t} from '@nestos/common';
import type {
    BlackboardItemPreview,
    PendingConfirmationRecord,
    SuperadminActionName,
    SuperadminBlackboardDataset,
    SuperadminBlackboardItem,
    SuperadminBlackboardSnapshot,
} from '@nestos/app-contracts/superadmin';
import type {ManagementBlackboardOptions} from './blackboard';
import {extractMarkdownTasks, renderBlackboardMarkdown} from './blackboard-markdown';
import {createBlackboardPreviewModal, type PreviewModalItem} from './BlackboardPreviewModal';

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

function refKey(ref: NonNullable<SuperadminBlackboardItem['ref']>): string {
    return `${ref.kind}:${ref.scope}:${ref.id}`;
}

function formatSelectionPrompt(header: string, entries: readonly PreviewModalItem[]): string {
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
    const status = liveStatus ? t(`superadmin.confirm.status.${liveStatus}` as Parameters<typeof t>[0]) : item.status;
    const time = item.timestamp ? new Date(item.timestamp).toLocaleString() : '';
    const meta = [item.subtitle, item.source, time].filter(Boolean).join(' · ');
    return `<li class="superadmin__blackboard-item" data-bb-item="${id}" data-selected="${checked}"${liveStatus ? ` data-op-status="${escapeHTML(liveStatus)}"` : ''}>
        <label class="superadmin__blackboard-check">
            <input type="checkbox" data-bb-select="${id}"${checked ? ' checked' : ''}>
        </label>
        <div class="superadmin__blackboard-item-content" data-bb-preview="${id}" role="button" tabindex="0" title="${escapeHTML(t('superadmin.blackboard.previewHint'))}">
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

/** Mounts the collaborative session blackboard (records + interactive Markdown + floating preview). */
export function createBlackboardView(host: HTMLElement, options: ManagementBlackboardOptions) {
    const root = document.createElement('aside');
    root.className = 'superadmin__blackboard';
    root.hidden = true;
    root.setAttribute('aria-label', t('superadmin.blackboard.title'));

    let snapshot: SuperadminBlackboardSnapshot | undefined;
    const workspace=boardActions(options);
    let filesVisible=false;
    let activeTab = '';
    let collapsed = false;
    let filterText = '';
    let selectedQuote = '';
    let busy = false;
    let closed = false;
    let feedback: {text: string; error?: boolean; requestId?: string} | undefined;
    const selectedByTab = new Map<string, Set<string>>();
    const mdTasksByTab = new Map<string, Set<number>>();
    const pinnedMap = new Map<string, PreviewModalItem>();
    const liveStatuses = new Map<string, string>();
    const proposedRows = new Map<string, {datasetId:string; itemId:string}>();
    const rowKey = (datasetId:string,itemId:string) => JSON.stringify([datasetId,itemId]);

    async function fetchPreview(entry: PreviewModalItem): Promise<BlackboardItemPreview> {
        if (entry.item.content) {
            return {
                title: entry.item.title, subtitle: entry.item.subtitle, status: entry.item.status,
                source: entry.item.source, timestamp: entry.item.timestamp, url: entry.item.url,
                content: entry.item.content, format: 'markdown',
            };
        }
        const req = {sessionId: options.sessionId, branch: options.branch, datasetId: entry.datasetId, itemId: entry.item.id};
        if (options.sessionPort) return options.sessionPort.previewItem(req);
        if (options.port?.previewBlackboardItem) return options.port.previewBlackboardItem(req);
        return {
            title: entry.item.title, subtitle: entry.item.subtitle, status: entry.item.status,
            source: entry.item.source, timestamp: entry.item.timestamp, url: entry.item.url,
            content: [entry.item.subtitle, entry.item.source, entry.item.status].filter(Boolean).join('\n\n') || entry.item.title,
            format: 'markdown',
        };
    }

    const previewModal = createBlackboardPreviewModal({
        loadPreview: fetchPreview,
        isSelected: entry => selectionFor(activeTab).has(entry.item.id),
        isPinned: entry => pinnedMap.has(entry.item.id),
        actionsFor: entry => {
            if (!options.canOperate || !options.port?.proposeBlackboardAction) return [];
            return commonActions([entry.item]).map(action => ({
                action, label: actionLabel(action), danger: DANGER_ACTIONS.has(action),
            }));
        },
        onToggleSelect: entry => {
            const sel = selectionFor(activeTab);
            if (sel.has(entry.item.id)) sel.delete(entry.item.id);
            else sel.add(entry.item.id);
            render();
        },
        onTogglePin: entry => {
            togglePin(entry.item.id, entry);
            render();
        },
        onReference: entry => {
            const prompt = formatSelectionPrompt(t('superadmin.blackboard.promptReferenceHeader', {count: 1}), [entry]);
            void insertPrompt(prompt, t('superadmin.blackboard.promptInserted', {count: 1}));
        },
        onDirectAction: async (entry, action) => {
            await proposeDirectAction(entry.datasetId, action, [entry.item.id]);
        },
        onOpenUrl: options.onOpenUrl,
    });

    function selectionFor(tabId: string): Set<string> {
        let set = selectedByTab.get(tabId);
        if (!set) {set = new Set(); selectedByTab.set(tabId, set);}
        return set;
    }

    function mdTasksFor(ds: SuperadminBlackboardDataset): Set<number> {
        let set = mdTasksByTab.get(ds.id);
        if (!set) {
            set = new Set(extractMarkdownTasks(ds.markdown ?? '').filter(task => task.defaultChecked).map(task => task.index));
            mdTasksByTab.set(ds.id, set);
        }
        return set;
    }

    function syncHostClasses(): void {
        const hasBoard = !root.hidden;
        host.classList.toggle('superadmin__has-blackboard', hasBoard);
        host.classList.toggle('superadmin__blackboard-collapsed', hasBoard && collapsed);
    }

    const reveal = options.visits?.bind(options.sessionId, options.branch, revision => {
        if (closed || root.hidden || !snapshot || snapshot.revision < revision || options.isActive?.() === false) return false;
        filesVisible=!!snapshot.artifacts?.length && (!snapshot.datasets.length || snapshot.artifacts[0].createdAt===snapshot.updatedAt);
        activeTab = snapshot.datasets[0]?.id ?? PINNED_TAB;
        collapsed = false;
        filterText = selectedQuote = '';
        render();
        root.tabIndex = -1;
        root.focus();
        root.scrollIntoView?.({block:'nearest'});
        return true;
    });

    const scope={sessionId:options.sessionId,branch:options.branch};
    let links:HandoffStatus[]=[];
    async function loadLinks(){
        const state=snapshot;
        if(!state?.linked?.length||!options.sessionPort?.linkedStatus)return;
        const rows=await options.sessionPort.linkedStatus(scope);
        if(!closed&&snapshot===state){links=rows;render();}
    }
    function transferButton(ds?:SuperadminBlackboardDataset){
        if(!options.sessionPort?.proposeHandoff||snapshot?.handoff||ds?.toolId!=='session_blackboard_publish')return '';
        return `<button type="button" class="superadmin__blackboard-act" data-handoff="new">${t('handoff.new')}</button>`;
    }
    async function transfer(action:string,ds?:SuperadminBlackboardDataset){
        const port=options.sessionPort,p=snapshot?.handoff;
        if(!port||!snapshot||busy)return;
        if(action==='refresh')return loadLinks();
        busy=true;
        try{
            if(action==='adjust'&&p)return await adjustProposal(port,snapshot,p);
            if(action==='new'&&ds){
                const selection=ds.view==='document'?{selectedTaskIndices:[...mdTasksFor(ds)]}:{itemIds:selectedEntries().map(e=>e.item.id)};
                await proposeSelection(port,{...scope,...selection,datasetId:ds.id,revision:snapshot.boardRevision??snapshot.revision},ds.title);
            }else if(p&&(action==='confirm'||action==='dismiss'||action==='record'||action==='start')){
                await port.respondHandoff!({...scope,requestId:p.requestId,digest:p.digest,action});
            }
        }finally{busy=false;render();}
    }

    function applySnapshot(next: SuperadminBlackboardSnapshot | undefined): void {
        const hadData = Boolean(snapshot?.datasets.length||snapshot?.artifacts?.length);
        if(next?.handoff && next.handoff.requestId!==snapshot?.handoff?.requestId)collapsed=false;
        for(const tab of next?.datasets??[]){
            const old=snapshot?.datasets.find(d=>d.id===tab.id);
            if(old?.markdown!==tab.markdown)mdTasksByTab.delete(tab.id);
        }
        snapshot = next;
        void loadLinks().catch(error=>options.report?.(error));
        const datasets = snapshot?.datasets ?? [];
        filesVisible=!!snapshot?.artifacts?.length && (filesVisible || !datasets.length);
        if (!datasets.length && !pinnedMap.size && !filesVisible && !snapshot?.handoff && !snapshot?.linked?.length) {
            root.hidden = true;
            syncHostClasses();
            return;
        }
        if (!activeTab || (activeTab !== PINNED_TAB && !datasets.some(ds => ds.id === activeTab))) {
            activeTab = datasets[0]?.id ?? PINNED_TAB;
        }
        if (!hadData && (datasets.length || filesVisible)) collapsed = false;
        for (const ds of datasets) {
            const validIds = new Set(ds.items.map(item => item.id));
            const sel = selectedByTab.get(ds.id);
            if (sel) for (const id of [...sel]) if (!validIds.has(id)) sel.delete(id);
        }
        root.hidden = false;
        render();
        reveal?.check();
    }

    function currentDataset(): SuperadminBlackboardDataset | undefined {
        return activeTab === PINNED_TAB ? undefined : snapshot?.datasets.find(ds => ds.id === activeTab);
    }

    function clearSelection(datasetId:string, itemId:string) {
        const changed = selectionFor(datasetId).delete(itemId);
        return (pinnedMap.get(itemId)?.datasetId === datasetId && selectionFor(PINNED_TAB).delete(itemId)) || changed;
    }

    function updateStatus(seen: Set<string>, key: string, status: string): boolean {
        if (seen.has(key)) return false;
        seen.add(key);
        if (liveStatuses.get(key) === status) return false;
        liveStatuses.set(key, status);
        return true;
    }

    function clearMatchingSelection(key: string) {
        for (const ds of snapshot?.datasets ?? []) {
            for (const entry of ds.items) {
                if (entry.ref && refKey(entry.ref) === key) clearSelection(ds.id, entry.id);
            }
        }
    }

    function currentEntries(): PreviewModalItem[] {
        if (activeTab === PINNED_TAB) return [...pinnedMap.values()];
        const ds = currentDataset();
        if (!ds || ds.view === 'document') return [];
        return ds.items.map(item => ({datasetId: ds.id, collectionId: ds.collectionId, item}));
    }

    function visibleEntries(): PreviewModalItem[] {
        return currentEntries().filter(entry => matchesFilter(entry.item, filterText.trim()));
    }

    function selectedEntries(): PreviewModalItem[] {
        const sel = selectionFor(activeTab);
        return currentEntries().filter(entry => sel.has(entry.item.id));
    }

    function togglePin(id: string, fallback?: PreviewModalItem): void {
        if (pinnedMap.has(id)) {
            pinnedMap.delete(id);
            selectionFor(PINNED_TAB).delete(id);
            return;
        }
        const entry = fallback ?? currentEntries().find(row => row.item.id === id);
        if (entry) pinnedMap.set(id, entry);
    }

    function renderTabs(datasets: readonly SuperadminBlackboardDataset[]): string {
        const canRemove = Boolean(options.sessionPort?.removeDataset || options.port?.removeBlackboardDataset);
        const tabs = datasets.map(ds => {
            const active = !filesVisible && activeTab === ds.id;
            const suffix = ds.view === 'document' ? 'MD' : String(ds.items.length);
            const closeBtn = canRemove && ds.review!=='locked'
                ? `<button type="button" class="superadmin__blackboard-tab-close" data-bb-remove-tab="${escapeHTML(ds.id)}" title="${escapeHTML(t('superadmin.blackboard.removeTab'))}" aria-label="${escapeHTML(t('superadmin.blackboard.removeTab'))}">×</button>`
                : '';
            return `<span class="superadmin__blackboard-tab-wrap" data-active="${active}"><button type="button" class="superadmin__blackboard-tab" data-bb-tab="${escapeHTML(ds.id)}" role="tab" aria-selected="${active}">${escapeHTML(ds.title)} (${escapeHTML(suffix)})</button>${closeBtn}</span>`;
        });
        if(snapshot?.artifacts?.length)tabs.push(`<button type="button" class="superadmin__blackboard-tab" data-bb-files role="tab" aria-selected="${filesVisible}">${escapeHTML(t('board.files'))} (${snapshot.artifacts.length})</button>`);
        const pinActive = !filesVisible && activeTab === PINNED_TAB;
        if (pinnedMap.size > 0 || datasets.some(ds => ds.view !== 'document')) {
            tabs.push(`<button type="button" class="superadmin__blackboard-tab" data-bb-tab="${PINNED_TAB}" role="tab" aria-selected="${pinActive}">${escapeHTML(t('superadmin.blackboard.pinnedTab', {count: pinnedMap.size}))}</button>`);
        }
        return `<div class="superadmin__blackboard-tabs" role="tablist">${tabs.join('')}</div>`;
    }

    function renderDocumentBody(ds: SuperadminBlackboardDataset): string {
        const checked = mdTasksFor(ds);
        const tasks = extractMarkdownTasks(ds.markdown ?? '');
        const checkedCount = tasks.filter(task => checked.has(task.index)).length;
        const quoteBar = selectedQuote
            ? `<div class="superadmin__bb-selection-bar">
                <span class="superadmin__bb-selection-label">${escapeHTML(t('superadmin.blackboard.selectionActive'))}</span>
                <button type="button" class="superadmin__blackboard-act is-primary" data-bb-quote="ask">${escapeHTML(t('superadmin.blackboard.askSelection'))}</button>
                <button type="button" class="superadmin__blackboard-act" data-bb-quote="refine">${escapeHTML(t('superadmin.blackboard.refineSelection'))}</button>
                <button type="button" class="superadmin__blackboard-act" data-bb-quote="copy">${escapeHTML(t('superadmin.blackboard.copySelection'))}</button>
            </div>` : '';
        const taskButtons = checkedCount > 0 ? [
            `<button type="button" class="superadmin__blackboard-act is-primary" data-bb-md-action="tasks-send"${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.runCheckedTasks', {count: checkedCount}))}</button>`,
            `<button type="button" class="superadmin__blackboard-act" data-bb-md-action="tasks-insert"${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.insertCheckedTasks', {count: checkedCount}))}</button>`,
        ] : [];
        const docButtons = [
            ...taskButtons,transferButton(ds),
            `<button type="button" class="superadmin__blackboard-act${checkedCount ? '' : ' is-primary'}" data-bb-md-action="ask"${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.askDocument'))}</button>`,
            ds.review==='locked'?'':`<button type="button" class="superadmin__blackboard-act" data-bb-md-action="update" ${busy ? ' disabled' : ''}>${escapeHTML(t('superadmin.blackboard.updateDocument'))}</button>`,
            `<button type="button" class="superadmin__blackboard-act" data-bb-md-action="copy">${escapeHTML(t('superadmin.blackboard.copyMarkdown'))}</button>`,
        ];
        return `<div class="superadmin__bb-doc-wrap">
            <article class="superadmin__bb-md" data-bb-md-body>${renderBlackboardMarkdown(ds.markdown ?? '', checked, true)}</article>
        </div>
        ${quoteBar}
        <div class="superadmin__blackboard-actions">${docButtons.join('')}</div>`;
    }

    function renderRecordActionBar(picked: readonly PreviewModalItem[]): string {
        if (!picked.length) return '<div class="superadmin__blackboard-actions" hidden></div>';
        const ds = currentDataset();
        const actions = ds && options.canOperate && options.port?.proposeBlackboardAction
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
        return `<div class="superadmin__blackboard-actions">${[transferButton(ds), ...directButtons, ...promptButtons].join('')}</div>`;
    }

    function renderRecordsBody(ds: SuperadminBlackboardDataset | undefined): string {
        const sel = selectionFor(activeTab);
        const picked = selectedEntries();
        const shown = visibleEntries();
        const partialText = ds && !ds.complete && ds.totalCount && ds.totalCount > ds.items.length
            ? t('superadmin.blackboard.partialNotice', {total: ds.totalCount}) : '';
        const listMarkup = shown.length
            ? `<ul class="superadmin__blackboard-list">${shown.map(entry => {
                const status = liveStatuses.get(entry.item.ref ? refKey(entry.item.ref) : rowKey(entry.datasetId,entry.item.id));
                return renderItemRow(entry.item, sel.has(entry.item.id), pinnedMap.has(entry.item.id), status);
            }).join('')}</ul>`
            : `<div class="superadmin__blackboard-empty">${escapeHTML(t(activeTab === PINNED_TAB ? 'superadmin.blackboard.pinnedEmpty' : 'superadmin.blackboard.empty'))}</div>`;
        return `<div class="superadmin__blackboard-controls">
            <input type="search" class="superadmin__blackboard-filter" data-bb-filter value="${escapeHTML(filterText)}" placeholder="${escapeHTML(t('superadmin.blackboard.filterPlaceholder'))}" aria-label="${escapeHTML(t('superadmin.blackboard.filterPlaceholder'))}">
            <div class="superadmin__blackboard-select-tools">
                <button type="button" class="superadmin__blackboard-mini-btn" data-bb-bulk="all">${escapeHTML(t('superadmin.blackboard.selectAll'))}</button>
                <button type="button" class="superadmin__blackboard-mini-btn" data-bb-bulk="invert">${escapeHTML(t('superadmin.blackboard.invert'))}</button>
                <button type="button" class="superadmin__blackboard-mini-btn" data-bb-bulk="clear"${sel.size ? '' : ' disabled'}>${escapeHTML(t('superadmin.blackboard.clearSelection'))}</button>
            </div>
        </div>
        <p class="superadmin__blackboard-notice"${partialText ? '' : ' hidden'}>${escapeHTML(partialText)}</p>
        ${listMarkup}
        ${renderRecordActionBar(picked)}`;
    }

    function render(): void {
        const datasets = snapshot?.datasets ?? [];
        const totalCount = (snapshot?.artifacts?.length??0) + datasets.reduce((sum, ds) => sum + (ds.view === 'document' ? 1 : ds.items.length), 0);
        const ds = currentDataset();
        const picked = selectedEntries();

        syncHostClasses();

        const titleSuffix = picked.length ? ` · ${t('superadmin.blackboard.selectedCount', {count: picked.length})}` : '';
        const activeEl = document.activeElement;
        const preserveFilterFocus = activeEl instanceof HTMLInputElement && activeEl.dataset.bbFilter !== undefined;
        const selectionStart = preserveFilterFocus ? activeEl.selectionStart : null;

        const bar = ds?.toolId==='session_blackboard_publish' && options.sessionPort?.editDataset ? reviewBar(ds) : '';
        const bodyContent = filesVisible ? artifactDirectory(snapshot?.artifacts??[])
            : bar + (ds?.view === 'document' ? renderDocumentBody(ds) : renderRecordsBody(ds));

        root.innerHTML = `<header class="superadmin__blackboard-header">
            <span class="superadmin__blackboard-title">${escapeHTML(t('superadmin.blackboard.toggle', {count: totalCount}) + titleSuffix)}</span>
            <button type="button" class="superadmin__blackboard-toggle" data-bb-toggle aria-expanded="${!collapsed}">${escapeHTML(t(collapsed ? 'superadmin.blackboard.expand' : 'superadmin.blackboard.collapse'))}</button>
        </header>
        <div class="superadmin__blackboard-body"${collapsed ? ' hidden' : ''}>
            ${handoffPanel(snapshot,links)}
            ${renderTabs(datasets)}
            ${bodyContent}
            <p class="superadmin__blackboard-feedback" role="status"${feedback ? '' : ' hidden'}${feedback?.error ? ' data-state="error"' : ''}>${escapeHTML(feedback?.text ?? '')}</p>
        </div>`;

        const latestFile=!!snapshot?.artifacts?.length && snapshot.artifacts[0].createdAt===snapshot.updatedAt;
        if (snapshot && (latestFile ? filesVisible : !filesVisible && ds && ds === datasets[0]) && !collapsed && options.isActive?.() !== false && !document.hidden)
            void options.visits?.viewed(options.sessionId, options.branch, snapshot.revision);
        if (preserveFilterFocus) {
            const nextInput = root.querySelector<HTMLInputElement>('[data-bb-filter]');
            if (nextInput) {
                nextInput.focus();
                if (selectionStart !== null) nextInput.setSelectionRange(selectionStart, selectionStart);
            }
        }
    }

    async function proposeDirectAction(datasetId: string, action: SuperadminActionName, itemIds: string[]): Promise<void> {
        if (!itemIds.length || !options.port?.proposeBlackboardAction || busy) return;
        busy = true;
        feedback = undefined;
        render();
        const started = performance.now(), operationId = randomUUID();
        try {
            const record = await options.port.proposeBlackboardAction({
                sessionId: options.sessionId, branch: options.branch, datasetId, action, itemIds,
            });
            if (closed) return;
            // The host freezes the selected collection in request order. Receipts use operation IDs.
            if (record.items.length === itemIds.length && record.action === action && record.sessionId === options.sessionId) {
                record.items.forEach((item,i) => proposedRows.set(item.operationId,{datasetId,itemId:itemIds[i]}));
            }
            feedback = {text: t('superadmin.blackboard.actionProposed'), requestId: record.requestId};
            options.onProposed?.(record);
            log.info('blackboard.action', {
                operation: 'superadmin.blackboard.propose', operationId, sessionId: options.sessionId,
                action, count: itemIds.length, requestId: record.requestId,
                stage: 'propose', result: 'success', durationMs: Math.round(performance.now() - started),
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            feedback = {text: t('superadmin.blackboard.actionFailed', {reason}), error: true};
            options.report?.(error);
        } finally {
            busy = false;
            if (!closed) render();
        }
    }

    async function insertPrompt(text: string, doneMessage: string, send = false): Promise<void> {
        if (busy) return;
        busy = true;
        feedback = undefined;
        render();
        try {
            if (send && options.onSendPrompt) await options.onSendPrompt(text);
            else if (options.onInsertPrompt) await options.onInsertPrompt(text);
            feedback = {text: doneMessage};
        } catch (error) {
            options.report?.(error);
        } finally {
            busy = false;
            if (!closed) render();
        }
    }

    async function removeTab(datasetId: string): Promise<void> {
        if (busy) return;
        const input = {sessionId: options.sessionId, branch: options.branch, datasetId};
        busy = true;
        try {
            if (options.sessionPort?.removeDataset) await options.sessionPort.removeDataset(input);
            else if (options.port?.removeBlackboardDataset) await options.port.removeBlackboardDataset(input);
            selectedByTab.delete(datasetId);
            mdTasksByTab.delete(datasetId);
            if (snapshot) {
                applySnapshot({...snapshot, datasets: snapshot.datasets.filter(ds => ds.id !== datasetId)});
            }
        } catch (error) {
            options.report?.(error);
        } finally {
            busy = false;
            if (!closed && !root.hidden) render();
        }
    }

    async function handleDocumentAction(action: string, ds: SuperadminBlackboardDataset): Promise<void> {
        if (action === 'copy') {
            await navigator.clipboard?.writeText(ds.markdown ?? '').catch(() => {});
            feedback = {text: t('superadmin.blackboard.copied')};
            render();
            return;
        }
        if (action === 'ask') {
            const prompt = t('superadmin.blackboard.promptDocumentAsk', {title: ds.title, id: ds.id});
            await insertPrompt(prompt, t('superadmin.blackboard.promptInserted', {count: 1}));
            return;
        }
        if (action === 'update') {
            const prompt = t('superadmin.blackboard.promptDocumentUpdate', {title: ds.title, id: ds.id});
            await insertPrompt(prompt, t('superadmin.blackboard.promptInserted', {count: 1}));
            return;
        }
        if (action === 'tasks-send' || action === 'tasks-insert') {
            const checked = mdTasksFor(ds);
            const picked = extractMarkdownTasks(ds.markdown ?? '').filter(task => checked.has(task.index));
            if (!picked.length) return;
            const list = picked.map((task, idx) => `${idx + 1}. ${task.text}`).join('\n');
            const header = t('superadmin.blackboard.promptCheckedTasks', {title: ds.title, count: picked.length});
            const send = action === 'tasks-send';
            await insertPrompt(`${header}\n${list}`, t(send ? 'superadmin.blackboard.promptSent' : 'superadmin.blackboard.promptInserted', {count: picked.length}), send);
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
        if (target.closest('[data-bb-toggle]')) {collapsed = !collapsed; render(); return;}
        if(target.closest('[data-bb-files]')){filesVisible=true;render();return;}
        const fileId=target.closest<HTMLElement>('[data-artifact]')?.dataset.artifact;
        const file=fileId && snapshot?.artifacts?.find(item=>item.id===fileId);
        if(file){void workspace.open(file).catch(error=>options.report?.(error));return;}
        const review=target.closest<HTMLElement>('[data-review]')?.dataset.review,ds=currentDataset();
        const handoff=target.closest<HTMLElement>('[data-handoff]')?.dataset.handoff;
        if(handoff){void transfer(handoff,ds).catch(error=>options.report?.(error));return;}
        if(review && ds && snapshot){void workspace.change(review,ds,snapshot).catch(error=>options.report?.(error));return;}
        const removeTabBtn = target.closest<HTMLButtonElement>('[data-bb-remove-tab]');
        if (removeTabBtn?.dataset.bbRemoveTab) {
            event.stopPropagation();
            const datasetId = removeTabBtn.dataset.bbRemoveTab;
            void removeTab(datasetId);
            return;
        }
        const tabBtn = target.closest<HTMLButtonElement>('[data-bb-tab]');
        if (tabBtn?.dataset.bbTab) {filesVisible=false;activeTab = tabBtn.dataset.bbTab; selectedQuote = ''; feedback = undefined; render(); return;}
        const pinBtn = target.closest<HTMLButtonElement>('[data-bb-pin]');
        if (pinBtn?.dataset.bbPin) {togglePin(pinBtn.dataset.bbPin); render(); return;}
        const previewTrigger = target.closest<HTMLElement>('[data-bb-preview]');
        if (previewTrigger?.dataset.bbPreview) {
            const list = visibleEntries();
            const idx = list.findIndex(entry => entry.item.id === previewTrigger.dataset.bbPreview);
            if (idx >= 0) previewModal.open(list, idx);
            return;
        }
        const bulkBtn = target.closest<HTMLButtonElement>('[data-bb-bulk]');
        if (bulkBtn?.dataset.bbBulk) {
            const sel = selectionFor(activeTab), shown = visibleEntries();
            if (bulkBtn.dataset.bbBulk === 'all') shown.forEach(entry => sel.add(entry.item.id));
            else if (bulkBtn.dataset.bbBulk === 'clear') sel.clear();
            else if (bulkBtn.dataset.bbBulk === 'invert') shown.forEach(e => sel.has(e.item.id) ? sel.delete(e.item.id) : sel.add(e.item.id));
            render();
            return;
        }
        const actionBtn = target.closest<HTMLButtonElement>('[data-bb-action]');
        if (actionBtn?.dataset.bbAction) {
            const ds = currentDataset(), picked = selectedEntries();
            if (ds && picked.length) void proposeDirectAction(ds.id, actionBtn.dataset.bbAction as SuperadminActionName, picked.map(e => e.item.id));
            return;
        }
        const promptBtn = target.closest<HTMLButtonElement>('[data-bb-prompt]');
        if (promptBtn?.dataset.bbPrompt) {
            const mode = promptBtn.dataset.bbPrompt as 'reference' | 'summarize' | 'analyze';
            const picked = selectedEntries();
            if (!picked.length) return;
            const headerKey = mode === 'summarize' ? 'superadmin.blackboard.promptSummarizeHeader'
                : mode === 'analyze' ? 'superadmin.blackboard.promptAnalyzeHeader' : 'superadmin.blackboard.promptReferenceHeader';
            const prompt = formatSelectionPrompt(t(headerKey, {count: picked.length}), picked);
            void insertPrompt(prompt, t(mode === 'summarize' ? 'superadmin.blackboard.promptSent' : 'superadmin.blackboard.promptInserted', {count: picked.length}), mode === 'summarize');
            return;
        }
        const sectionBtn = target.closest<HTMLButtonElement>('[data-bb-md-section]');
        if (sectionBtn?.dataset.bbMdSection) {
            const ds = currentDataset();
            if (ds) void insertPrompt(t('superadmin.blackboard.promptSectionAsk', {title: ds.title, section: sectionBtn.dataset.bbMdSection}), t('superadmin.blackboard.promptInserted', {count: 1}));
            return;
        }
        const mdAct = target.closest<HTMLButtonElement>('[data-bb-md-action]');
        if (mdAct?.dataset.bbMdAction) {
            const ds = currentDataset();
            if (ds) void handleDocumentAction(mdAct.dataset.bbMdAction, ds);
            return;
        }
        const quoteBtn = target.closest<HTMLButtonElement>('[data-bb-quote]');
        if (quoteBtn?.dataset.bbQuote && selectedQuote) {
            const ds = currentDataset();
            const q = selectedQuote;
            selectedQuote = '';
            if (quoteBtn.dataset.bbQuote === 'copy') {
                void navigator.clipboard?.writeText(q).catch(() => {});
                feedback = {text: t('superadmin.blackboard.copied')};
                render();
            } else {
                const key = quoteBtn.dataset.bbQuote === 'refine' ? 'superadmin.blackboard.promptRefineExcerpt' : 'superadmin.blackboard.promptAskExcerpt';
                void insertPrompt(t(key, {title: ds?.title ?? '', excerpt: q}), t('superadmin.blackboard.promptInserted', {count: 1}));
            }
        }
    };

    const onChange = (event: Event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement)) return;
        if (input.dataset.bbSelect) {
            const sel = selectionFor(activeTab);
            if (input.checked) sel.add(input.dataset.bbSelect);
            else sel.delete(input.dataset.bbSelect);
            render();
        } else if (input.dataset.bbMdTask !== undefined) {
            const ds = currentDataset();
            if (!ds) return;
            const set = mdTasksFor(ds);
            const idx = Number(input.dataset.bbMdTask);
            if (input.checked) set.add(idx);
            else set.delete(idx);
            render();
        }
    };

    const onInput = (event: Event) => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.dataset.bbFilter === undefined) return;
        filterText = input.value;
        render();
    };

    const onMouseUp = () => {
        const mdBody = root.querySelector('[data-bb-md-body]');
        if (!mdBody) return;
        const sel = window.getSelection();
        const text = sel?.toString().trim() ?? '';
        const inside = Boolean(text && sel?.anchorNode && mdBody.contains(sel.anchorNode));
        const nextQuote = inside ? text.slice(0, 600) : '';
        if (nextQuote !== selectedQuote) {
            selectedQuote = nextQuote;
            render();
        }
    };

    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('input', onInput);
    root.addEventListener('mouseup', onMouseUp);
    host.append(root);

    return {
        syncConfirmations(records: readonly PendingConfirmationRecord[]) {
            let changed = false;
            const seen = new Set<string>();
            for (const record of records) {
                if (feedback?.requestId === record.requestId && record.status !== 'pending') {
                    feedback = undefined;
                    changed = true;
                }
                if (record.status !== 'confirmed') continue;
                for (const item of record.receipt?.items ?? record.items) {
                    const status = item.status === 'pending' && (!record.receipt || record.receipt.status === 'executing')
                        ? 'executing' : item.status;
                    const row = proposedRows.get(item.operationId);
                    if (row && updateStatus(seen, rowKey(row.datasetId, row.itemId), status)) {
                        changed = true;
                        if (status === 'succeeded') clearSelection(row.datasetId, row.itemId);
                    }
                    const key = refKey(item.target);
                    if (!updateStatus(seen, key, status)) continue;
                    changed = true;
                    if (status === 'succeeded') clearMatchingSelection(key);
                }
            }
            if (changed && !closed && !root.hidden) {render(); previewModal.refreshMeta();}
        },
        applySnapshot,
        readFailed() {
            if (!closed && snapshot) {
                feedback = {text: t('superadmin.blackboard.readFailed'), error: true};
                render();
            }
        },
        close() {
            closed = true;
            workspace.close();
            previewModal.close();
            root.removeEventListener('click', onClick);
            root.removeEventListener('change', onChange);
            root.removeEventListener('input', onInput);
            root.removeEventListener('mouseup', onMouseUp);
            reveal?.close();
            host.classList.remove('superadmin__has-blackboard', 'superadmin__blackboard-collapsed');
            root.remove();
        },
    };
}

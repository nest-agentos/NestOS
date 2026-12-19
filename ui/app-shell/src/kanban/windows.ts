import {isKanbanRecurringRunBoard} from '@nestos/kanban/contracts';
import type {KanbanBoardSummary, KanbanDecisionSourceSession} from '@nestos/kanban/contracts';
import {LOOP_BOARD_PATH, KanbanWorkbench as KanbanView, type KanbanUIOptions} from '@nestos/kanban-ui';
import {ACTION_ICONS, createModuleLogger, randomUUID, t} from '@nestos/common';
import {WorkbenchTabs, type WorkbenchTab} from '../workbench/tabs';
import type {WorkbenchWindowBinding} from '../workbench/windows';
import {kanbanPresentation, kanbanReviewGuidance} from './host';
import {KanbanSidebar} from './sidebar';
import {VFS_DOM_EVENTS} from '@nestos/vfs-ui';
import {shareKanbanCatalog} from './catalog';
import {MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common';
import type {WorkspaceOpenOptions} from '@nestos/app-contracts';

const log = createModuleLogger('kanban-windows');
export type KanbanWorkspaceOptions = Omit<KanbanUIOptions, 'presentation' | 'sidebar'> & {sidebar: HTMLElement; windows?: WorkbenchWindowBinding; deferSidebar?: boolean; initialCatalog?: KanbanBoardSummary[]};
interface Page {view: KanbanView; ready: Promise<void>; visible?: boolean}

/** Each opened resource keeps its view, inspector, drafts and scroll in its own tab. */
export class KanbanWindowWorkbench {
    private readonly tabs: WorkbenchTabs<Page>;
    private readonly navigation: KanbanSidebar;
    private visible = true;
    private navigationVisible=true;
    private navigationStart?:Promise<void>;
    private disposing = false;
    private readonly observationAbort = new AbortController();
    private availableBoards?: Set<string>;
    private boardSnapshots?: readonly import('@nestos/kanban/contracts').KanbanBoardSummary[];
    private reconcile?: Promise<void>;
    private reconcileAgain = false;
    private readonly options: KanbanWorkspaceOptions;
    constructor(options: KanbanWorkspaceOptions) {
        window.addEventListener('nestos:http-reconnected', () => this.invalidateFromEvents(), {signal: this.observationAbort.signal});
        this.options = options = {...options, service: shareKanbanCatalog(options.service)};
        this.tabs = new WorkbenchTabs(options.editor, {
            navigation: t('kanban.title'), activate: id => this.navigate(id),
            parent: tab => this.navigatePage(parentPath(tab.id), tab), canGoUp: tab => tab.id !== '/',
            dispose: tab => this.disposePage(tab), empty: () => this.showList(),
            error: error => this.report(error), changed: () => this.syncVisibility(),
        }, undefined, options.windows);
        this.boardSnapshots = options.initialCatalog;
        this.navigation = new KanbanSidebar({container: options.sidebar, service: options.service, navigate: path => this.navigatePage(path), windowManagement: this.tabs.windowManagement,
            create: () => this.openBoardCreation(), createDecision: (id, recurringOnly, source) => this.openDecisionCreation(id, recurringOnly, source), report: error => this.report(error),
            catalogChanged: boards => {this.boardSnapshots = boards; this.availableBoards = new Set(boards.map(board => board.id)); this.scheduleReconcile();}});
        const host = document.createElement('div'); host.hidden = true; host.append(this.tabs.opened); options.sidebar.append(host);
    }
    async start(): Promise<void> {
        await this.openInitial();
        const count=this.boardSnapshots?.filter(board=>!isKanbanRecurringRunBoard(board)).length;
        const sidebar=this.options.sidebar.closest('.mm-sidebar');
        if(sidebar&&this.tabs.current?.id!=='/'&&(count===1||mobileTaskDetails()))sidebar.classList.add('is-collapsed');
    }
    private async openInitial():Promise<void>{
        const initial=this.options.initialResource;
        if (initial && initial !== '/' && (this.options.deferSidebar || mobileTaskDetails())) {
            this.navigationVisible=false;this.navigation.setVisible(false);
            await this.openResource(initial);
            return;
        }
        if (initial && (initial === LOOP_BOARD_PATH || initial.includes('/@decision') && this.options.service?.decisionSnapshot
            || /^\/board\/[^/]+\/[^@/][^/]*$/.test(initial) && this.options.service?.taskSnapshot)) {
            await this.openResource(initial);
            await this.startNavigation();
            return;
        }
        if(initial&&initial!=='/') {await Promise.all([this.startNavigation(),this.openResource(initial)]);return;}
        await this.startNavigation();
        const visible=this.boardSnapshots?.filter(board=>!isKanbanRecurringRunBoard(board));
        const board=mobileTaskDetails()?undefined:visible?.[0];
        await this.openResource(board?`/board/${encodeURIComponent(board.id)}/@decision`:'/', undefined, true);
    }
    async openResource(path: string, options?: WorkspaceOpenOptions, useInitialCatalog = false): Promise<void> {
        if (this.disposing) return;
        const active = this.tabs.current, state = active?.value?.view.getViewState();
        if (!options?.newTab && active && state && !state.unavailable && !this.tabs.get(path))
            return this.navigatePage(path, active);
        const operationId = randomUUID(), started = performance.now();
        try {
            const tab = await this.tabs.open(path, t('kanban.title'), false);
            if (!tab.value) this.createPage(tab, useInitialCatalog);
            await tab.value!.ready;
            const pageState = tab.value!.view.getViewState();
            if (!pageState.dirty && !pageState.busy && tab.value!.view.getActiveResourceId() !== tab.id) await tab.value!.view.openResource(tab.id);
            if (this.tabs.current === tab) {this.syncVisibility(); this.options.selected(tab.id);}
            log.debug('window.open', {operationId, stage: 'navigation', result: 'success', count: this.tabs.values().length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            log.warn('window.open', {operationId, stage: 'navigation', result: 'failure',
                code: typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'KANBAN_WINDOW_FAILED', durationMs: Math.round(performance.now() - started)});
            this.report(error); throw error;
        }
    }
    getActiveResourceId(): string {return this.tabs.current?.id ?? '/';}
    invalidateFromEvents(event?:import('@nestos/app-contracts/services').ApplicationEventFact): void {
        if(event?.type==='room.changed'){
            if(this.visible)for(const el of this.options.editor.querySelectorAll<HTMLElement>('[data-swarm-board]'))
                if(el.offsetParent)el.dispatchEvent(new CustomEvent('swarm-refresh',{detail:event.resourceId}));
            return;
        }
        const board=eventBoard(event?.resourceId);
        this.boardSnapshots=undefined;this.availableBoards=undefined;this.navigation.invalidate();
        for(const tab of this.tabs.values())if(!board||!tab.id.startsWith('/board/')||decodeURIComponent(tab.id.split('/')[2])===board)tab.value?.view.invalidateFromEvents();
    }
    setVisible(visible: boolean): void {this.visible = visible; this.navigation.setVisible(visible&&this.navigationVisible); this.syncVisibility();}
    async setNavigationVisible(visible:boolean):Promise<void> {
        this.navigationVisible=visible;this.navigation.setVisible(visible&&this.visible);
        if(visible&&this.visible&&!this.disposing)await this.startNavigation();
    }
    private startNavigation():Promise<void>{
        return this.navigationStart??=this.navigation.start(this.boardSnapshots).catch(error=>{this.navigationStart=undefined;throw error;});
    }
    captureRecovery(): unknown {
        for (const tab of this.tabs.values()) tab.value?.view.captureRecovery();
        return this.tabs.captureRecovery();
    }
    restoreRecovery(state: unknown): void {if (state) this.tabs.restoreRecovery(state);}
    suspendForRecovery(): void {
        this.navigation.setVisible(false); this.tabs.suspendForRecovery();
        for (const tab of this.tabs.values()) tab.value?.view.suspendForRecovery();
    }
    async destroy(): Promise<void> {this.disposing = true; this.observationAbort.abort(); this.navigation.destroy(); await this.reconcile; await this.tabs.destroy(); this.options.sidebar.replaceChildren();}
    private createPage(tab: WorkbenchTab<Page>, useInitialCatalog: boolean): void {
        const editor = document.createElement('div'); tab.panel.append(editor);
        let useCatalog = useInitialCatalog && tab.id === '/';
        const service = useCatalog ? shareKanbanCatalog(this.options.service, () => {
            if (!useCatalog) return;
            useCatalog = false;
            return this.boardSnapshots?.slice();
        }) : this.options.service;
        const view = new KanbanView({...this.options, sidebar: undefined, editor, initialResource: tab.id,
            service,
            includeTaskSidebar:()=>this.navigationVisible && !mobileTaskDetails(),
            openLoopCreation: () => this.navigation.openLoopCreation(),
            openSettings:async id=>{this.tabs.keep(tab.id);this.navigation.openSettings(id);},
            attentionObserved:(id,revision,count)=>this.navigation.observeAttention(id,revision,count),
            catalogPrepared: boards => {void this.navigation.prepare(boards).catch(error => this.report(error));},
            getBoardSnapshot: id => this.boardSnapshots?.find(board => board.id === id),
            itemOperationsAvailable: (_board, item) => !!item.externalRefs?.some(ref => ref.system === "nestos-worktree"),
            presentation: kanbanPresentation, reviewGuidance: this.options.reviewGuidance ?? kanbanReviewGuidance,
            openSession: async id => {this.tabs.keep(tab.id); await this.options.openSession(id);},
            navigate: path => this.navigatePage(path, tab, 'within-action'), changed: () => this.updatePage(tab),
            selected: () => this.updatePage(tab), committed: () => {this.boardSnapshots = undefined; this.availableBoards = undefined; this.navigation.invalidate();},
            mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts),
        });
        this.options.initialDecision=undefined;
        this.options.initialTask=undefined;
        tab.value = {view, ready: Promise.resolve()}; this.tabs.setIcon(tab.id, ACTION_ICONS.kanbanView);
        this.tabs.location(tab.id, tab.id); this.syncVisibility();
        tab.value.ready = view.start().then(() => this.updatePage(tab)).catch(error => {tab.failed = true; throw error;});
    }
    private updatePage(tab: WorkbenchTab<Page>): void {
        if (!tab.value || this.disposing) return;
        const {view} = tab.value, state = view.getViewState(), path = view.getActiveResourceId();
        const dirtyChanged = tab.dirty !== state.dirty, renamed = path !== tab.id && !this.tabs.get(path);
        tab.dirty = state.dirty;
        if (renamed) {
            const {windows} = this.options;
            if (windows?.registry.pinned(windows.id, tab.id)) tab.pinned = false;
            this.tabs.rename(tab.id, path, state.title ?? t('kanban.title'));
        }
        this.tabs.title(tab.id, state.title ?? t('kanban.title')); this.tabs.context(tab.id, state.context); this.tabs.location(tab.id, path);
        if (dirtyChanged) this.tabs.keep(tab.id);
        if (this.tabs.current === tab) {this.navigation.select(tab.id); if (renamed) this.options.selected(tab.id);}
        this.scheduleReconcile();
    }
    private async navigatePage(path: string, tab = this.tabs.current, navigation?: 'within-action'): Promise<void> {
        if (!tab?.value || this.tabs.get(path)) return this.navigate(path);
        const page = tab.value, state = page.view.getViewState();
        if (state.dirty || state.busy && navigation !== 'within-action') {
            if (state.unavailable) return this.navigate(path);
            throw new Error(t('kanban.unsaved'));
        }
        const started = performance.now(), operationId = randomUUID();
        try {
            await page.view.openResource(path, navigation);
            this.updatePage(tab);
            log.debug('window.navigate', {operationId, stage: 'navigation', result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            log.warn('window.navigate', {operationId, stage: 'navigation', result: 'failure',
                code: typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'KANBAN_WINDOW_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
    private scheduleReconcile(): void {
        if (this.disposing || !this.availableBoards) return;
        this.reconcileAgain = true;
        this.reconcile ??= Promise.resolve().then(async () => {
            while (this.reconcileAgain && !this.disposing) {this.reconcileAgain = false; await this.reconcileResources();}
        }).catch(error => {
            const code = (error as {code?: unknown})?.code;
            log.warn('window.invalidate', {operationId: randomUUID(), stage: 'catalog-reconcile', result: 'failure',
                code: typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'KANBAN_RECONCILE_FAILED', durationMs: 0});
            this.report(error);
        }).finally(() => {this.reconcile = undefined; if (this.reconcileAgain) this.scheduleReconcile();});
    }
    private async reconcileResources(): Promise<void> {
        for (const tab of this.tabs.values()) {
            if (this.disposing || !this.availableBoards) return;
            if(!tab.id.startsWith('/board/'))continue;
            const board = tab.id.split('/')[2], page = tab.value;
            if (!board || this.availableBoards?.has(decodeURIComponent(board)) || !page) continue;
            const state = page.view.getViewState();
            if (state.busy) continue;
            page.view.setResourceUnavailable();
            if (state.dirty) continue;
            const active = this.tabs.current === tab;
            const started = performance.now(), operationId = randomUUID();
            await this.tabs.close(tab.id,false);
            if (active && !this.disposing) await this.navigate('/');
            log.debug('window.invalidate', {operationId, stage: 'catalog-reconcile', result: 'success', count: 1, durationMs: Math.round(performance.now()-started)});
        }
    }
    private syncVisibility(): void {
        if (!this.tabs) return;
        this.navigation?.select(this.tabs.current?.id ?? '/');
        for (const tab of this.tabs.values()) {
            const page = tab.value; if (!page) continue;
            const visible = this.visible && this.tabs.current === tab;
            if (page.visible !== visible) {page.visible = visible; page.view.setVisible(visible);}
        }
    }
    private async disposePage(tab: WorkbenchTab<Page>): Promise<void> {
        if (!this.disposing) tab.value?.view.captureRecovery();
        await tab.value?.view.destroy();
    }
    openLoopCreation(source: KanbanDecisionSourceSession): Promise<void> {return this.navigation.openLoopCreation(source);}
    async openDecisionCreation(boardId: string, recurringOnly: boolean, source?: KanbanDecisionSourceSession): Promise<void> {
        const path = recurringOnly ? LOOP_BOARD_PATH : `/board/${encodeURIComponent(boardId)}/@decision`;
        if (this.tabs.current?.id !== path) await this.navigate(path);
        const page = this.tabs.get(path)?.value;
        if (!page || this.disposing) return;
        await page.ready;
        if (!this.disposing) await page.view.createDecision(recurringOnly, boardId, source);
    }
    private async openBoardCreation(): Promise<void> {
        await this.navigate('/');
        const page = this.tabs.current?.value; if (!page || this.disposing) return;
        await page.ready; await page.view.createBoard();
        this.options.sidebar.dispatchEvent(new CustomEvent(VFS_DOM_EVENTS.resourceActivated, {bubbles: true}));
    }
    private navigate(path: string): Promise<void> {return this.options.windows?.navigate(path) ?? this.openResource(path);}
    private showList(): void {
        const layout = this.options.sidebar.closest<HTMLElement>('.mm-layout'); if (layout) layout.dataset.mobileView = 'list';
    }
    private report(error: unknown): void {this.options.windows?.registry.report(error);}
}
function mobileTaskDetails():boolean{return window.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches??false;}
function parentPath(path: string): string {
    if(path.startsWith('/@resource/'))return '/';
    if (/^\/board\/[^/]+\/@loop(?:-draft)?\//.test(path)) return LOOP_BOARD_PATH;
    const verificationReport = /^(\/board\/[^/]+\/@verification)\/.+$/.exec(path);
    if (verificationReport) return verificationReport[1];
    const parts = path.split('/'); return parts.length > 3 ? parts.slice(0, 3).join('/') : '/';
}

function eventBoard(resource:string|undefined):string|undefined {
    if(!resource?.startsWith('kanban:'))return;
    try{const value=JSON.parse(resource.slice(7));return Array.isArray(value)&&typeof value[1]==='string'?value[1]:undefined;}catch{return;}
}

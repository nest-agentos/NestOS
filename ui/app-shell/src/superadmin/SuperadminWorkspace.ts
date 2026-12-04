import { ACTION_ICONS, createModuleLogger, escapeHTML, randomUUID, t } from '@nestos/common';
import type { ApplicationBackend, SessionEditorInitialData, SessionOpenView, StartupReadSection } from '@nestos/app-contracts/services';
import type {
    PendingConfirmationRecord,
    SuperadminCapabilitySummary,
    SuperadminChangeEvent,
    SuperadminOverview,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';
import { createFileSystemView, type FileSystemContextOwner } from '@nestos/vfs-core';
import {describeErrorReason} from '@nestos/vfs-ui';
import type { EditorFactory, IEditor } from '@nestos/ui-common-adapter';
import type { WorkspaceHandle } from '../workspaces/module';
import {SinglePageWindow} from '../workspaces/single-page-window';
import type {WorkbenchWindowBinding} from '../workbench/windows';
import { bindConfirmationCards, renderConfirmationCard } from './ConfirmationCard';
import { ResourcesView } from './ResourcesView';
import { SchedulesView } from './SchedulesView';
import {superadminOverviewRequest} from './route';
import {SuperadminSessionList} from './session-navigation';

const log = createModuleLogger('superadmin-workspace');
type PreparedManagementSession = {prepared: SessionOpenView; data: SessionEditorInitialData};

export type SuperadminTab = 'sessions' | 'resources' | 'schedules';

export interface SuperadminWorkspaceOptions {
    sidebar: HTMLElement;
    editor: HTMLElement;
    windows?: WorkbenchWindowBinding;
    superadmin?: SuperadminPort;
    backend: ApplicationBackend;
    createChatEditor?: EditorFactory;
    observe?: SuperadminPort['onChange'];
    setCanView?: (value: boolean) => void;
    selected?: (resourceId: string | null) => void;
    missingSession?: (sessionId: string) => void;
    openSessionUrl?: (url: string, signal: AbortSignal) => void;
    startDecision?: (boardId: string, signal: AbortSignal) => Promise<void>;
}

/** Superadmin workspace: single overview() load, multi-session sidebar, chat + confirmation cards, resources, and schedules. */
export class SuperadminWorkspace implements WorkspaceHandle {
    private overviewData: SuperadminOverview | undefined;
    private activeTab: SuperadminTab = 'sessions';
    private activeSessionId: string | null = null;
    private visible = true;
    private destroyed = false;
    private sessionRefresh = 0;
    private overviewRefresh = 0;
    private confirmationRefresh = 0;
    private starting = false;
    private navigationVisible = false;
    private startupSession?: PreparedManagementSession;
    private changeBeforeShell = false;
    private missingSessionId?: string;
    private creatingSessionId?: string;
    private unsubscribe?: () => void;
    private unbindCards?: () => void;
    private unbindWindowList?: () => void;
    private window?: SinglePageWindow;
    private activeEditor: { sessionId: string; editor: IEditor; prepared: SessionOpenView; context: FileSystemContextOwner; assets: ReturnType<typeof createFileSystemView>; responseAt?: number } | undefined;
    private editorSwitch = Promise.resolve();
    private readonly abort = new AbortController();
    private sidebarHeader?: HTMLElement;
    private sessionList?: SuperadminSessionList;
    private sidebarReady?: Promise<void>;

    private resourcesView?: ResourcesView;
    private schedulesView?: SchedulesView;
    private confirmCollapsed?: boolean;

    constructor(private readonly options: SuperadminWorkspaceOptions) {}

    private get content(): HTMLElement { return this.window?.content ?? this.options.editor; }

    private async openWindow(): Promise<void> {
        const binding = this.options.windows;
        if (!binding) return;
        if (!this.window) {
            this.options.editor.replaceChildren();
            this.window = new SinglePageWindow({container: this.options.editor, binding, windowId: 'sessions',
                title: t('superadmin.title'), icon: ACTION_ICONS.superadminView, viewId: () => this.getActiveResourceId(),
                release: () => this.releaseWindow(), closed: () => this.windowClosed()});
        }
        await this.window.open();
    }

    private async releaseWindow(): Promise<void> {
        const operationId = randomUUID(), started = performance.now();
        const release = this.editorSwitch.then(async () => {
            if (!this.destroyed && this.overviewData?.capabilities.canView) await this.activeEditor?.editor.flushPendingSave?.();
            this.activeTab = 'sessions';
            this.activeSessionId = null;
            await this.disposeEditor();
            this.unbindCards?.();
            this.unbindCards = undefined;
            this.resourcesView = undefined;
            this.schedulesView = undefined;
        });
        this.editorSwitch = release.catch(() => {});
        try {
            await release;
            log.debug('Superadmin window closed', {operation: 'superadmin.window.close', operationId, stage: 'release',
                result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            log.warn('Superadmin window close failed', {operation: 'superadmin.window.close', operationId, stage: 'save',
                result: 'failure', code: errorCode(error) ?? 'SUPERADMIN_WINDOW_SAVE_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private windowClosed(): void {
        if (this.destroyed || !this.overviewData?.capabilities.canView) return;
        this.renderSidebar();
        this.options.selected?.(null);
    }

    async start(initialResource?: string, initial?: StartupReadSection<SuperadminOverview>, session?: PreparedManagementSession): Promise<void> {
        this.startupSession = session;
        if (!this.options.superadmin) {
            await this.startupSession?.prepared.dispose(); this.startupSession = undefined;
            this.renderStatus(t('superadmin.unavailable'));
            return;
        }
        this.starting = true;
        try {
            this.subscribe(initial?.value?.eventCursor);
            if (await this.readInitialOverview(initialResource, initial)) await this.renderInitial(initialResource);
        } finally {
            this.starting = false;
            const unused = this.startupSession; this.startupSession = undefined;
            await unused?.prepared.dispose();
        }
        if (this.overviewData?.sessionListDeferred) {
            if (this.changeBeforeShell) void this.reloadOverview();
            if (this.navigationVisible) void this.refreshSessions();
            return;
        }
        if (this.changeBeforeShell) await this.reloadOverview();
        await this.sidebarReady;
    }

    private async readInitialOverview(resource?: string, initial?: StartupReadSection<SuperadminOverview>): Promise<boolean> {
        try {
            if (isDenied(initial?.code)) throw Object.assign(new Error('Superadmin access denied'), {code: initial?.code});
            this.overviewData = initial?.value ?? await this.options.superadmin!.overview(superadminOverviewRequest(resource));
            const {canView} = this.overviewData.capabilities;
            this.options.setCanView?.(canView);
            if (!canView) this.renderStatus(t('superadmin.denied'));
            return canView;
        } catch (error) {
            if (isDenied(errorCode(error))) {
                this.options.setCanView?.(false);
                this.renderStatus(t('superadmin.denied'));
            } else this.renderStatus(error instanceof Error ? error.message : t('superadmin.unavailable'));
            return false;
        }
    }

    private async renderInitial(initialResource?: string): Promise<void> {
        await this.openWindow();
        if (this.destroyed) return;
        this.renderShell();
        if (initialResource) await this.showResource(initialResource, true);
        else {
            this.renderSidebar();
            this.renderPendingConfirmations();
            await this.renderMainContent();
        }
    }

    async setVisible(visible: boolean): Promise<void> {
        this.visible = visible;
        if (!visible) {
            this.unsubscribe?.();
            this.unsubscribe = undefined;
            return;
        }
        if (this.options.superadmin && !this.unsubscribe && !this.destroyed) {
            this.subscribe();
            await this.reloadOverview();
        }
    }

    async openResource(id: string): Promise<void> {
        await this.showResource(id);
    }

    private async showResource(id: string, seeded = false): Promise<void> {
        if (!this.overviewData?.capabilities.canView) return;
        if (this.missingSessionId === id && this.getActiveResourceId() === null) {
            this.options.missingSession?.(id);
            return;
        }
        this.missingSessionId = undefined;
        if (this.options.windows && !this.window?.isOpen) {
            await this.openWindow();
            if (this.destroyed || !this.overviewData?.capabilities.canView) return;
            if (!this.content.querySelector('[data-superadmin-main]')) this.renderShell();
        }
        const changed = this.getActiveResourceId() !== id;
        if (id === 'sessions') {
            this.activeTab = id;
            this.activeSessionId = null;
        } else if (id === 'resources' || id === 'schedules') {
            this.activeTab = id;
        } else {
            if (!this.overviewData.sessionListDeferred && !this.overviewData.sessions.some(session => session.sessionId === id)) {
                await this.returnFromMissingSession(id, 'resolve');
                return;
            }
            this.activeTab = 'sessions';
            this.activeSessionId = id;
        }
        const deferSidebar = seeded && this.overviewData.sessionListDeferred;
        if (!deferSidebar) this.renderSidebar();
        this.renderPendingConfirmations();
        if (changed && !seeded) await this.loadActiveResource();
        else await this.renderMainContent();
        if (deferSidebar && !this.destroyed && this.getActiveResourceId() === id) this.renderSidebar();
        if (this.getActiveResourceId() === id) this.options.selected?.(id);
    }

    private async loadActiveResource(): Promise<void> {
        if (this.activeTab !== 'sessions') {
            const tab = this.activeTab;
            await this.reloadOverview();
            if (this.getActiveResourceId() === tab) await this.renderMainContent();
            return;
        }
        await this.renderMainContent();
    }

    private async returnFromMissingSession(sessionId: string, stage: 'resolve' | 'open' | 'activate',
        started = performance.now(), repaint = true): Promise<void> {
        if (this.destroyed) return;
        log.warn('Superadmin session unavailable', {operation: 'superadmin.session.open', operationId: randomUUID(),
            stage, result: 'failure', code: 'ENOENT', durationMs: Math.round(performance.now() - started)});
        this.missingSessionId = sessionId;
        this.activeTab = 'sessions';
        this.activeSessionId = null;
        if (this.overviewData) this.overviewData = {...this.overviewData,
            sessions: this.overviewData.sessions.filter(session => session.sessionId !== sessionId)};
        this.renderSidebar();
        this.renderPendingConfirmations();
        this.options.missingSession?.(sessionId);
        if (repaint) await this.renderMainContent();
    }

    getActiveResourceId(): string | null {
        return this.activeTab === 'sessions' ? this.activeSessionId : this.activeTab;
    }

    captureRecovery(): { tab: SuperadminTab; sessionId: string | null } {
        if (this.window?.isClosing) throw Object.assign(new Error(t('httpApp.recoveryBusy')), {code: 'RECOVERY_BUSY'});
        return {tab: this.activeTab, sessionId: this.activeSessionId};
    }

    restoreRecovery(snapshot: unknown): void {
        const state = snapshot as {tab?: SuperadminTab; sessionId?: string | null} | undefined;
        const resource = state?.tab === 'resources' || state?.tab === 'schedules' ? state.tab : state?.sessionId;
        if (resource) void this.openResource(resource).catch(() => {});
    }

    suspendForRecovery(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }

    async destroy(): Promise<void> {
        this.destroyed = true;
        this.abort.abort();
        this.unsubscribe?.();
        this.unbindCards?.();
        await this.editorSwitch;
        if (this.window) await this.window.destroy();
        else await this.disposeEditor();
        this.destroySidebar();
        this.options.sidebar.replaceChildren();
        this.options.editor.replaceChildren();
    }

    private subscribe(after?: SuperadminOverview['eventCursor']): void {
        if (!this.options.superadmin || !this.visible) return;
        const listener = (event: SuperadminChangeEvent) => this.handleChange(event);
        this.unsubscribe = this.options.observe ? this.options.observe(listener, after) : this.options.superadmin.onChange(listener, after);
    }

    private handleChange(event?: SuperadminChangeEvent): void {
        if (!this.visible || this.destroyed) return;
        if (this.starting) { this.changeBeforeShell = true; return; }
        if (event?.created && event.resourceId === this.creatingSessionId) return;
        if (event?.kind === 'confirmation') void this.refreshConfirmations();
        else if (event?.kind === 'session') void this.refreshSessions();
        else if (!event || event.kind === 'permissions' || event.kind === 'refresh' || this.activeTab === 'schedules') void this.reloadOverview();
    }

    async setNavigationVisible(visible: boolean): Promise<void> {
        if (this.navigationVisible === visible) return;
        this.navigationVisible = visible;
        if (visible && !this.starting && this.overviewData?.sessionListDeferred) await this.refreshSessions();
    }

    private async refreshSessions(): Promise<void> {
        if (!this.options.superadmin || !this.overviewData || this.destroyed || this.overviewData.sessionListDeferred && !this.navigationVisible) return;
        const refresh = ++this.sessionRefresh, deferred = this.overviewData.sessionListDeferred;
        const operationId = deferred ? randomUUID() : undefined, started = performance.now();
        try {
            const sessions = await this.options.superadmin.listSessions();
            if (operationId) log.info('Superadmin sidebar loaded', {operation: 'superadmin.sidebar.read', operationId,
                stage: 'list', result: 'success', durationMs: Math.round(performance.now() - started), count: sessions.length});
            if (refresh !== this.sessionRefresh || this.destroyed || !this.overviewData?.capabilities.canView) return;
            this.overviewData = {...this.overviewData, sessions, sessionListDeferred: undefined};
            this.renderSessionList();
        } catch (error) {
            if (operationId) log.warn('Superadmin sidebar unavailable', {operation: 'superadmin.sidebar.read', operationId,
                stage: 'list', result: 'failure', code: errorCode(error) ?? 'SUPERADMIN_SESSION_LIST_FAILED', durationMs: Math.round(performance.now() - started)});
            if (!this.destroyed && refresh === this.sessionRefresh) await this.reloadOverview();
        }
    }

    private async reloadOverview(): Promise<void> {
        if (!this.options.superadmin || this.destroyed) return;
        const refresh = ++this.overviewRefresh;
        const active = this.getActiveResourceId();
        const confirmationRefresh = this.confirmationRefresh;
        try {
            const request = superadminOverviewRequest(active ?? undefined);
            if (this.overviewData?.sessionListDeferred && !this.navigationVisible) request.includeSessionList = false;
            else delete request.includeSessionList;
            const data = await this.options.superadmin.overview(request);
            if (refresh !== this.overviewRefresh || this.destroyed || active !== this.getActiveResourceId()) return;
            const previous = this.overviewData, wasDenied = !previous?.capabilities.canView;
            const keepSidebar = data.sessionListDeferred && previous?.capabilities.canView && !previous.sessionListDeferred
                && data.capabilities.authorizationRevision === previous.capabilities.authorizationRevision;
            this.overviewData = {
                ...data,
                ...(keepSidebar && {sessions: previous.sessions, sessionListDeferred: undefined}),
                pendingConfirmations: confirmationRefresh !== this.confirmationRefresh && previous ? previous.pendingConfirmations : data.pendingConfirmations,
            };
            this.options.setCanView?.(data.capabilities.canView);
            if (!this.overviewData.capabilities.canView) {
                if (this.window) await this.window.close();
                else await this.disposeEditor();
                this.renderStatus(t('superadmin.denied'));
                return;
            }
            if (wasDenied) {await this.renderInitial(active ?? undefined); return;}
            if (this.window && !this.window.isOpen) {this.renderSidebar(); return;}
            if (!this.content.querySelector('[data-superadmin-main]')) this.renderShell();
            this.renderSessionList();
            this.updateActivePanel();
        } catch (error) {
            if (refresh === this.overviewRefresh && !this.destroyed) this.reportError('overview', error);
        }
    }

    private updateActivePanel(): void {
        if (!this.overviewData) return;
        if (this.activeTab === 'resources') this.resourcesView?.updateInitialPage(this.overviewData.resources);
        if (this.activeTab === 'schedules' && this.schedulesView) {
            this.schedulesView.seed(this.overviewData.schedules, this.overviewData.recentRuns);
            this.schedulesView.render();
        }
        this.renderPendingConfirmations();
    }

    private async refreshConfirmations(): Promise<void> {
        if (!this.options.superadmin || !this.overviewData?.capabilities.canView || this.destroyed) return;
        const sessionId = this.confirmationScope();
        const refresh = ++this.confirmationRefresh;
        if (sessionId === undefined) return;
        try {
            const records = await this.options.superadmin.listConfirmations({sessionId, limit: 30});
            if (refresh !== this.confirmationRefresh || this.destroyed || sessionId !== this.confirmationScope() || !this.overviewData?.capabilities.canView) return;
            this.overviewData = {...this.overviewData, pendingConfirmations: records};
            this.renderPendingConfirmations();
        } catch (error) {
            if (refresh === this.confirmationRefresh && !this.destroyed) this.reportError('confirmation.list', error);
        }
    }

    private confirmationScope(): string | null | undefined {
        return this.activeTab === 'sessions' ? this.activeSessionId ?? undefined : null;
    }

    private reportError(stage: string, error: unknown): void {
        const code = errorCode(error);
        log.warn('Superadmin workspace request failed', {operation: 'superadmin.workspace', operationId: randomUUID(),
            stage, result: 'failure', code: code ?? 'SUPERADMIN_WORKSPACE_FAILED'});
        if (isDenied(code)) {
            this.options.setCanView?.(false);
            if (this.overviewData) this.overviewData = {...this.overviewData,
                capabilities: {...this.overviewData.capabilities, canView: false, canOperate: false}, pendingConfirmations: []};
            void this.disposeEditor();
            this.renderStatus(t('superadmin.denied'));
            return;
        }
        const status = this.content.querySelector('[data-superadmin-error]');
        if (status) status.textContent = error instanceof Error ? error.message : t('superadmin.unavailable');
    }

    private renderSessionList(): void {
        this.renderSidebar();
        const current = this.overviewData?.sessions.find(row => row.sessionId === this.activeEditor?.sessionId);
        if (current) this.activeEditor?.editor.setTitle?.(current.title);
        this.observeCommittedResponse(current?.lastResponseAt);
    }

    private observeCommittedResponse(responseAt?: number): void {
        const active = this.activeEditor;
        if (!active || !this.visible || this.getActiveResourceId() !== active.sessionId
            || responseAt === undefined || responseAt <= (active.responseAt ?? 0)) return;
        active.responseAt = responseAt;
        void Promise.resolve(active.editor.commands?.refreshCommittedResponse?.(responseAt)).catch(error => {
            if (this.activeEditor === active && this.visible && !this.destroyed) this.reportError('session.history.refresh', error);
        });
    }

    private renderStatus(message: string): void {
        this.destroySidebar();
        this.options.sidebar.innerHTML = `<div class="superadmin__sidebar"><div class="superadmin__header"><h2>${escapeHTML(t('superadmin.title'))}</h2></div></div>`;
        this.content.innerHTML = `<div class="superadmin__denied"><p>${escapeHTML(message)}</p></div>`;
    }

    private renderShell(): void {
        this.renderSidebar();
        this.content.innerHTML = `<div class="superadmin__workspace">
            <p class="superadmin__workspace-error" role="alert" data-superadmin-error></p>
            <div class="superadmin__main" data-superadmin-main>
                <div class="superadmin__pane" data-sa-pane="sessions"></div>
                <div class="superadmin__pane" data-sa-pane="resources" hidden></div>
                <div class="superadmin__pane" data-sa-pane="schedules" hidden></div>
            </div>
            <div class="superadmin__confirm-dock" data-superadmin-confirmations></div>
        </div>`;
        const dock = this.content.querySelector<HTMLElement>('[data-superadmin-confirmations]');
        if (dock && this.options.superadmin) {
            this.unbindCards?.();
            this.unbindCards = bindConfirmationCards(dock, {
                superadmin: this.options.superadmin,
                onOpenSession: this.options.openSessionUrl && (url => this.options.openSessionUrl!(url, this.abort.signal)),
                getRecord: id => this.overviewData?.pendingConfirmations.find(record => record.requestId === id),
                onChanged: record => {
                    this.confirmCollapsed = false;
                    this.prependConfirmation(record);
                    if (record.receipt && this.activeTab === 'resources') void this.resourcesView?.refresh();
                },
            });
        }
        this.renderPendingConfirmations();
    }

    private renderSidebar(): void {
        const data = this.overviewData;
        if (!data) return;
        if (!this.sidebarHeader) this.mountSidebar();
        const hostStatus = t('superadmin.host.status', {
            mode: data.health.mode,
            version: data.health.version ?? 'dev',
        });

        this.unbindWindowList?.();
        this.sidebarHeader!.innerHTML = `
            <div class="superadmin__header">
                <h2>${escapeHTML(t('superadmin.title'))}</h2>
                ${data.capabilities.canOperate ? `<button type="button" class="superadmin__btn superadmin__btn--primary" data-sa-new-session>${escapeHTML(t('superadmin.session.new'))}</button>` : ''}
            </div>
            <p class="superadmin__host-meta">${escapeHTML(hostStatus)}</p>
            <nav class="superadmin__tabs" aria-label="${escapeHTML(t('superadmin.title'))}">
                <button type="button" class="superadmin__tab${this.activeTab === 'sessions' ? ' is-active' : ''}" data-sa-tab="sessions">${escapeHTML(t('superadmin.nav.sessions'))}</button>
                <button type="button" class="superadmin__tab${this.activeTab === 'resources' ? ' is-active' : ''}" data-sa-tab="resources">${escapeHTML(t('superadmin.nav.resources'))}</button>
                <button type="button" class="superadmin__tab${this.activeTab === 'schedules' ? ' is-active' : ''}" data-sa-tab="schedules">${escapeHTML(t('superadmin.nav.schedules'))}</button>
            </nav>
            ${this.missingSessionId ? `<p class="superadmin__warning" role="alert">${escapeHTML(t('superadmin.session.missing'))}</p>` : ''}`;

        const header = this.sidebarHeader!.querySelector<HTMLElement>('.superadmin__header')!;
        this.unbindWindowList = this.window?.mountWindowList(header);
        this.bindSidebar();
        const current = this.activeTab === 'sessions' ? this.activeSessionId : null;
        this.sidebarReady = this.sessionList!.update(data.sessions, current, data.capabilities.canOperate)
            .catch(error => {if (!this.destroyed) this.reportError('session.list', error);});
    }

    private mountSidebar(): void {
        const shell = document.createElement('div'), header = document.createElement('div');
        shell.className = 'superadmin__sidebar';
        header.className = 'superadmin__sidebar-header';
        this.sidebarHeader = header;
        this.sessionList = new SuperadminSessionList({open: id => this.openResource(id), rename: id => this.renameSession(id),
            remove: (ids, signal) => this.deleteSessions(ids, signal), archive: (ids, archived, signal) => this.archiveSessions(ids, archived, signal),
            report: error => this.reportError('session.navigation', error)});
        shell.append(header, this.sessionList.element);
        this.options.sidebar.replaceChildren(shell);
    }

    private destroySidebar(): void {
        this.unbindWindowList?.();
        this.unbindWindowList = undefined;
        this.sessionList?.destroy();
        this.sessionList = undefined;
        this.sidebarHeader = undefined;
    }

    private bindSidebar(): void {
        this.options.sidebar.querySelector('[data-sa-new-session]')?.addEventListener('click', () => {
            void this.createNewSession().catch(error => this.reportError('session.create', error));
        });
        this.options.sidebar.querySelectorAll<HTMLButtonElement>('[data-sa-tab]').forEach(btn => {
            btn.addEventListener('click', () => {
                const tab = btn.dataset.saTab as SuperadminTab;
                const id = tab === 'sessions' ? this.activeSessionId : tab;
                if (id) void this.openResource(id).catch(error => this.reportError('navigation', error));
                else if (tab === 'sessions') void this.showEmptySessions();
            });
        });
    }

    private async renameSession(sessionId: string): Promise<void> {
        if (!this.options.superadmin || !this.overviewData?.capabilities.canOperate) return;
        const current = this.overviewData.sessions.find(session => session.sessionId === sessionId);
        if (!current) return;
        const title = (await Promise.resolve(globalThis.prompt?.(t('superadmin.session.promptRename'), current.title)))?.trim();
        if (!title) return;
        await this.options.superadmin.renameSession(sessionId, title);
        await this.refreshSessions();
    }

    private async createNewSession(): Promise<void> {
        if (!this.options.superadmin || !this.overviewData || this.creatingSessionId) return;
        const sessionId = randomUUID();
        this.creatingSessionId = sessionId;
        try {
            const created = await this.options.superadmin.createSessionDraft({sessionId}).catch(error => {
                void this.refreshSessions();
                throw error;
            });
            if (this.destroyed || !this.overviewData.capabilities.canView) return;
            const sessions = [created, ...this.overviewData.sessions.filter(row => row.sessionId !== created.sessionId)];
            this.overviewData = {...this.overviewData, sessions};
            await this.showResource(created.sessionId, true).catch(error => this.reportError('session.open', error));
        } finally {this.creatingSessionId = undefined;}
    }

    private async showEmptySessions(): Promise<void> {
        if (this.options.windows && !this.window?.isOpen) {
            await this.showResource('sessions');
            return;
        }
        this.activeTab = 'sessions';
        this.renderSidebar();
        this.renderPendingConfirmations();
        this.options.selected?.(null);
        await this.renderMainContent();
    }

    private async archiveSessions(sessionIds: readonly string[], archived: boolean, signal: AbortSignal): Promise<void> {
        const port = this.options.superadmin;
        if (!port || !this.overviewData?.capabilities.canOperate || signal.aborted || !sessionIds.length) return;
        const operationId = randomUUID(), started = performance.now();
        const requested = this.overviewData.sessions.filter(row => sessionIds.includes(row.sessionId));
        const receipt = await port.setSessionsArchived({sessionIds, archived, operationId});
        const successes = new Map(receipt.items.filter(item => item.status === 'succeeded').map(item => [item.sessionId, item.archivedAt]));
        const failures = receipt.items.filter(item => item.status === 'failed');
        log.info('Superadmin session archive changed', {operation: archived ? 'superadmin.session.archive' : 'superadmin.session.restore',
            operationId, stage: 'receipt', result: failures.length ? 'partial' : 'success', succeeded: successes.size,
            codes: [...new Set(failures.map(item => item.code))], durationMs: Math.round(performance.now() - started)});
        if (signal.aborted || !this.overviewData?.capabilities.canView) return;
        const sessions = this.overviewData.sessions.map(row => successes.has(row.sessionId) ? {...row, archivedAt: successes.get(row.sessionId)} : row);
        this.overviewData = {...this.overviewData, sessions};
        this.renderSessionList();
        if (failures.length) {
            const details = failures.map(item => `${requested.find(row => row.sessionId === item.sessionId)?.title ?? t('superadmin.session.missing')} (${item.code})`);
            throw Object.assign(new Error(t('superadmin.session.archivePartial', {count: successes.size, details: details.join(', ')})),
                {code: 'SUPERADMIN_SESSION_ARCHIVE_PARTIAL'});
        }
    }

    private async deleteSessions(ids: readonly string[], signal: AbortSignal): Promise<void> {
        const port = this.options.superadmin, data = this.overviewData;
        if (!port || !data?.capabilities.canOperate || signal.aborted) return;
        const selected = data.sessions.filter(session => ids.includes(session.sessionId));
        if (!selected.length) return;
        const confirmed = await Promise.resolve(globalThis.confirm(t('superadmin.session.deleteConfirm', {count: selected.length})));
        if (!confirmed || signal.aborted || !this.overviewData?.capabilities.canOperate) return;
        const operationId = randomUUID(), started = performance.now();
        const removed = new Set<string>(), failed: string[] = [], codes = new Set<string>();
        for (const session of selected) {
            if (signal.aborted) break;
            try {
                if (this.activeEditor?.sessionId === session.sessionId) await this.disposeEditor();
                if (signal.aborted) break;
                await port.deleteSession(session.sessionId);
                removed.add(session.sessionId);
            } catch (error) {
                failed.push(`${session.title} (${describeErrorReason(error)})`);
                codes.add(errorCode(error) ?? 'SUPERADMIN_SESSION_DELETE_FAILED');
            }
        }
        log.info('Superadmin session deletion', {operation: 'superadmin.session.delete', operationId, stage: 'persist',
            result: failed.length ? 'partial' : signal.aborted ? 'cancelled' : 'success', codes: [...codes],
            succeeded: removed.size, failed: failed.length, durationMs: Math.round(performance.now() - started)});
        if (signal.aborted) return;
        await this.finishDeletion(removed);
        if (failed.length) throw Object.assign(new Error(t('superadmin.session.deletePartial', {count: removed.size, details: failed.join(', ')})),
            {code: 'SUPERADMIN_SESSION_DELETE_PARTIAL'});
    }

    private async finishDeletion(removed: ReadonlySet<string>): Promise<void> {
        if (this.activeSessionId && removed.has(this.activeSessionId)) {
            this.activeSessionId = this.overviewData?.sessions.find(session => !removed.has(session.sessionId))?.sessionId ?? null;
        }
        await this.refreshSessions();
        this.renderPendingConfirmations();
        await this.loadActiveResource();
    }

    private async renderMainContent(): Promise<void> {
        const main = this.content.querySelector<HTMLElement>('[data-superadmin-main]');
        if (!main || !this.overviewData || !this.options.superadmin) return;
        const sessionsPane = main.querySelector<HTMLElement>('[data-sa-pane="sessions"]');
        const resourcesPane = main.querySelector<HTMLElement>('[data-sa-pane="resources"]');
        const schedulesPane = main.querySelector<HTMLElement>('[data-sa-pane="schedules"]');
        if (!sessionsPane || !resourcesPane || !schedulesPane) return;
        sessionsPane.hidden = this.activeTab !== 'sessions';
        resourcesPane.hidden = this.activeTab !== 'resources';
        schedulesPane.hidden = this.activeTab !== 'schedules';
        const caps: SuperadminCapabilitySummary = this.overviewData.capabilities;

        if (this.activeTab === 'resources') {
            if (!this.resourcesView) {
                this.resourcesView = new ResourcesView(resourcesPane, {
                    superadmin: this.options.superadmin,
                    canOperate: () => Boolean(this.overviewData?.capabilities.canOperate),
                    onProposed: record => {
                        this.confirmCollapsed = false;
                        this.prependConfirmation(record);
                    },
                    onOpenRoute: this.options.openSessionUrl && (url => this.options.openSessionUrl!(url, this.abort.signal)),
                    onStartDecision: this.options.startDecision && (id => this.options.startDecision!(id, this.abort.signal)),
                });
                this.resourcesView.seed(this.overviewData.resources);
            }
            this.resourcesView.render();
            return;
        }

        if (this.activeTab === 'schedules') {
            if (!this.schedulesView) {
                this.schedulesView = new SchedulesView(schedulesPane, {
                    superadmin: this.options.superadmin,
                    canOperate: () => Boolean(this.overviewData?.capabilities.canOperate),
                    isAdmin: () => caps.isAdmin,
                    onProposed: record => {
                        this.confirmCollapsed = false;
                        this.prependConfirmation(record);
                    },
                    onOpenSession: this.options.openSessionUrl && (url => this.options.openSessionUrl!(url, this.abort.signal)),
                });
            }
            this.schedulesView.seed(this.overviewData.schedules, this.overviewData.recentRuns);
            this.schedulesView.render();
            return;
        }

        const pending = this.editorSwitch.then(() => this.renderSessionContent(sessionsPane));
        this.editorSwitch = pending.catch(() => {});
        await pending;
    }

    private async renderSessionContent(pane: HTMLElement): Promise<void> {
        if (this.destroyed || this.activeTab !== 'sessions') return;
        const sessionId = this.activeSessionId;
        if (!sessionId) {
            await this.disposeEditor();
            this.renderEmptySession(pane);
            return;
        }
        if (this.activeEditor?.sessionId === sessionId || !this.options.createChatEditor) return;
        const previous = await this.detachEditor();
        if (this.activeEditor) return;
        if (this.destroyed || this.getActiveResourceId() !== sessionId) {await previous?.dispose(); return;}
        pane.innerHTML = '<div class="superadmin__session-mount" data-sa-chat-mount></div>';
        const mount = pane.querySelector<HTMLElement>('[data-sa-chat-mount]')!;
        await this.openSessionEditor(sessionId, mount, previous);
        if (this.activeTab === 'sessions' && !this.activeSessionId) this.renderEmptySession(pane);
    }

    private renderEmptySession(pane: HTMLElement): void {
        const message = this.overviewData?.sessions.length ? 'superadmin.session.select' : 'superadmin.session.empty';
        pane.innerHTML = `<div class="superadmin__empty-panel"><p>${escapeHTML(t(message))}</p></div>`;
    }

    private async openSessionEditor(sessionId: string, mount: HTMLElement, previous?: SessionOpenView): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        const startup = this.startupSession;
        if (startup?.data.sessionId === sessionId) {
            this.startupSession = undefined;
            await previous?.dispose();
            await this.mountSessionEditor(sessionId, mount, startup.prepared, startup.data);
            return;
        }
        const refresh = ++this.confirmationRefresh;
        try {
            const request = {sessionId, operationId};
            if (!previous?.close) await previous?.dispose();
            const result = previous?.close ? await previous.close(request) : await this.options.backend.openManagementSession(request);
            previous = undefined;
            if (!this.ownsMount(sessionId, mount)) {await result.view.dispose(); return;}
            this.acceptSwitchConfirmations(result.confirmations, refresh);
            await this.mountSessionEditor(sessionId, mount, result.view, result.initial);
            log.info('Superadmin session switch', {operation: 'superadmin.session.switch', operationId, stage: 'mount',
                result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const cleanup = await Promise.allSettled([previous?.dispose()]);
            if (cleanup[0].status === 'rejected') this.reportError('session.release', cleanup[0].reason);
            const code = errorCode(error) ?? 'SUPERADMIN_SESSION_SWITCH_FAILED';
            log.warn('Superadmin session switch', {operation: 'superadmin.session.switch', operationId, stage: 'switch',
                result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            if (!this.ownsMount(sessionId, mount)) return;
            if (code === 'ENOENT') await this.returnFromMissingSession(sessionId, 'open', started, false);
            else this.reportError('session.switch', error);
        }
    }

    private acceptSwitchConfirmations(records: PendingConfirmationRecord[] | undefined, refresh: number): void {
        if (refresh !== this.confirmationRefresh || !this.overviewData?.capabilities.canView) return;
        if (!records) {void this.refreshConfirmations(); return;}
        this.overviewData = {...this.overviewData, pendingConfirmations: records};
        this.renderPendingConfirmations();
    }

    private async mountSessionEditor(sessionId: string, mount: HTMLElement,
        prepared: SessionOpenView, initialData: SessionEditorInitialData): Promise<void> {
        if (!this.ownsMount(sessionId, mount)) {await prepared.dispose(); return;}
        const createEditor = this.options.createChatEditor!;
        const context: FileSystemContextOwner = { context: prepared.context, release: () => prepared.dispose() };
        const assets = createFileSystemView({
            viewId: `superadmin-attachments:${sessionId}`,
            mounts: [{ mountId: 'attachments', at: '/', root: '/attachments', fs: prepared.context.fs, access: 'rw' }],
        });
        try {
            const editor = await createEditor(mount, {
                signal: this.abort.signal,
                mountTitleBar: this.window?.mountTitleBar.bind(this.window),
                initialData,
                target: { kind: 'session', sessionId, branch: initialData.manifest.currentBranch ?? 'main' },
                files: context.context,
                assets,
                title: prepared.manifest.title,
            });
            if (this.ownsMount(sessionId, mount)) {
                this.activeEditor = {sessionId, editor, prepared, context, assets, responseAt: initialData.manifest?.lastResponseAt};
                this.observeCommittedResponse(this.overviewData?.sessions.find(entry => entry.sessionId === sessionId)?.lastResponseAt);
            }
            else {
                await editor.destroy().catch(() => {});
                await Promise.allSettled([assets.dispose(), context.release()]);
            }
        } catch (error) {
            await Promise.allSettled([assets.dispose(), context.release()]);
            throw error;
        }
    }

    private ownsMount(sessionId: string, mount: HTMLElement): boolean {
        return !this.destroyed && this.getActiveResourceId() === sessionId && this.content.contains(mount);
    }

    private prependConfirmation(record: PendingConfirmationRecord): void {
        if (!this.overviewData || (record.sessionId ?? null) !== this.confirmationScope()) return;
        this.overviewData = {
            ...this.overviewData,
            pendingConfirmations: [record, ...this.overviewData.pendingConfirmations.filter(row => row.requestId !== record.requestId)],
        };
        this.renderPendingConfirmations();
    }

    private renderPendingConfirmations(): void {
        const dock = this.content.querySelector<HTMLElement>('[data-superadmin-confirmations]');
        if (!dock || !this.overviewData) return;
        const scope = this.confirmationScope();
        const records = this.overviewData.pendingConfirmations.filter(record => (record.sessionId ?? null) === scope);
        if (!records.length) { dock.replaceChildren(); return; }
        const pending = records.filter(record => record.status === 'pending' && record.expiresAt > Date.now());
        const latest = records.find(record => !pending.includes(record));
        const older = records.filter(record => record !== latest && !pending.includes(record));
        const historyWasOpen = dock.querySelector('details')?.open;
        const collapsed = this.confirmCollapsed ?? (pending.length === 0);
        const label = pending.length
            ? t('workbench.superadmin.confirmationsCount', {count: pending.length})
            : t('workbench.superadmin.confirmationsHistory', {count: records.length});
        dock.dataset.collapsed = String(collapsed);
        dock.innerHTML = `<button type="button" class="superadmin__confirm-toggle" data-sa-confirm-toggle aria-expanded="${!collapsed}">
                <span>${escapeHTML(label)}</span><span aria-hidden="true">${collapsed ? '▴' : '▾'}</span>
            </button>
            <div class="superadmin__confirm-body"${collapsed ? ' hidden' : ''}>
                ${[...pending, ...(latest ? [latest] : [])].map(renderConfirmationCard).join('')}
                ${older.length ? `<details${historyWasOpen ? ' open' : ''}><summary>${escapeHTML(t('superadmin.confirm.history'))}</summary>${older.map(renderConfirmationCard).join('')}</details>` : ''}
            </div>`;
        dock.querySelector<HTMLButtonElement>('[data-sa-confirm-toggle]')?.addEventListener('click', () => {
            this.confirmCollapsed = !collapsed;
            this.renderPendingConfirmations();
        });
    }

    private async detachEditor(): Promise<SessionOpenView | undefined> {
        const current = this.activeEditor;
        if (!current) return;
        try {await current.editor.flushPendingSave?.();}
        catch (error) {this.reportError('session.save', error); return;}
        if (this.activeEditor !== current) return;
        this.activeEditor = undefined;
        current.editor.cancelPendingRender?.();
        const results = await Promise.allSettled([current.editor.destroy(), current.assets.dispose()]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') this.reportError('session.editor-release', failure.reason);
        return current.prepared;
    }

    private async disposeEditor(): Promise<void> {
        const current = this.activeEditor;
        this.activeEditor = undefined;
        if (!current) return;
        await current.editor.destroy().catch(() => {});
        await Promise.allSettled([current.assets.dispose(), current.context.release()]);
    }
}

function errorCode(error: unknown): string | undefined {
    const value = error as {remoteCode?: string; code?: string} | undefined;
    return value?.remoteCode ?? value?.code;
}

function isDenied(code?: string): boolean {
    return code === 'SUPERADMIN_PERMISSION_DENIED' || code === 'MODULE_ACCESS_DENIED' || code === 'EACCES';
}

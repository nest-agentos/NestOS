import { ACTION_ICONS, createModuleLogger, escapeHTML, getLocale, randomUUID, t } from '@nestos/common';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import type {
    PendingConfirmationRecord,
    SuperadminCapabilitySummary,
    SuperadminOverview,
    SuperadminPort,
    SuperadminSessionSummary,
} from '@nestos/app-contracts/superadmin';
import { createFileSystemView, type FileSystemContextOwner } from '@nestos/vfs-core';
import {formatDateTime} from '@nestos/ui-common';
import type { EditorFactory, IEditor } from '@nestos/ui-common-adapter';
import type { WorkspaceHandle } from '../workspaces/module';
import { bindConfirmationCards, renderConfirmationCard } from './ConfirmationCard';
import { ResourcesView } from './ResourcesView';
import { SchedulesView } from './SchedulesView';

const log = createModuleLogger('superadmin-workspace');

export type SuperadminTab = 'sessions' | 'resources' | 'schedules';

export interface SuperadminWorkspaceOptions {
    sidebar: HTMLElement;
    editor: HTMLElement;
    superadmin?: SuperadminPort;
    backend: ApplicationBackend;
    createChatEditor?: EditorFactory;
    selected?: (resourceId: string | null) => void;
    missingSession?: (sessionId: string) => void;
    openSessionUrl?: (url: string) => void;
}

/** Superadmin workspace: single overview() load, multi-session sidebar, chat + confirmation cards, resources, and schedules. */
export class SuperadminWorkspace implements WorkspaceHandle {
    private overviewData: SuperadminOverview | undefined;
    private activeTab: SuperadminTab = 'sessions';
    private activeSessionId: string | null = null;
    private visible = true;
    private destroyed = false;
    private sessionRefresh = 0;
    private missingSessionId?: string;
    private unsubscribe?: () => void;
    private unbindCards?: () => void;
    private activeEditor: { sessionId: string; editor: IEditor; context: FileSystemContextOwner; assets: ReturnType<typeof createFileSystemView> } | undefined;
    private readonly abort = new AbortController();

    private resourcesView?: ResourcesView;
    private schedulesView?: SchedulesView;

    constructor(private readonly options: SuperadminWorkspaceOptions) {}

    async start(initialResource?: string): Promise<void> {
        if (!this.options.superadmin) {
            this.renderStatus(t('superadmin.unavailable'));
            return;
        }
        try {
            this.overviewData = await this.options.superadmin.overview();
        } catch (error) {
            const code = (error as { remoteCode?: string; code?: string })?.remoteCode ?? (error as { code?: string })?.code;
            if (code === 'SUPERADMIN_PERMISSION_DENIED' || code === 'MODULE_ACCESS_DENIED' || code === 'EACCES') {
                this.renderStatus(t('superadmin.denied'));
                return;
            }
            this.renderStatus(error instanceof Error ? error.message : t('superadmin.unavailable'));
            return;
        }

        if (!this.overviewData.capabilities.canView) {
            this.renderStatus(t('superadmin.denied'));
            return;
        }

        this.subscribe();
        this.renderShell();
        if (initialResource) await this.openResource(initialResource);
        else {
            this.activeSessionId = this.overviewData.sessions[0]?.sessionId ?? null;
            this.renderSidebar();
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
        if (!this.overviewData?.capabilities.canView) return;
        if (this.missingSessionId === id && this.getActiveResourceId() === null) {
            this.options.missingSession?.(id);
            return;
        }
        this.missingSessionId = undefined;
        if (id === 'resources' || id === 'schedules') {
            this.activeTab = id;
        } else {
            if (!this.overviewData.sessions.some(session => session.sessionId === id)) {
                await this.returnFromMissingSession(id, 'resolve');
                return;
            }
            this.activeTab = 'sessions';
            this.activeSessionId = id;
        }
        this.renderSidebar();
        await this.renderMainContent();
        if (this.getActiveResourceId() === id) this.options.selected?.(id);
    }

    private async returnFromMissingSession(sessionId: string, stage: 'resolve' | 'open' | 'activate',
        started = performance.now()): Promise<void> {
        if (this.destroyed) return;
        log.warn('Superadmin session unavailable', {operation: 'superadmin.session.open', operationId: randomUUID(),
            stage, result: 'failure', code: 'ENOENT', durationMs: Math.round(performance.now() - started)});
        this.missingSessionId = sessionId;
        this.activeTab = 'sessions';
        this.activeSessionId = null;
        if (this.overviewData) this.overviewData = {...this.overviewData,
            sessions: this.overviewData.sessions.filter(session => session.sessionId !== sessionId)};
        this.renderSidebar();
        this.options.missingSession?.(sessionId);
        await this.renderMainContent();
    }

    getActiveResourceId(): string | null {
        return this.activeTab === 'sessions' ? this.activeSessionId : this.activeTab;
    }

    captureRecovery(): { tab: SuperadminTab; sessionId: string | null } {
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
        await this.disposeEditor();
        this.options.sidebar.replaceChildren();
        this.options.editor.replaceChildren();
    }

    private subscribe(): void {
        if (!this.options.superadmin || !this.visible) return;
        this.unsubscribe = this.options.superadmin.onChange(event => {
            if (event?.kind === 'session') { void this.refreshSessions(); return; }
            void this.reloadOverview();
        });
    }

    private async refreshSessions(): Promise<void> {
        if (!this.options.superadmin || !this.overviewData || this.destroyed) return;
        const refresh = ++this.sessionRefresh;
        try {
            const sessions = await this.options.superadmin.listSessions();
            if (refresh !== this.sessionRefresh || this.destroyed || !this.overviewData?.capabilities.canView) return;
            this.overviewData = {...this.overviewData, sessions};
            this.renderSessionList();
        } catch {
            await this.reloadOverview();
        }
    }

    private async reloadOverview(): Promise<void> {
        if (!this.options.superadmin || this.destroyed) return;
        try {
            this.overviewData = await this.options.superadmin.overview();
            if (!this.overviewData.capabilities.canView) {
                await this.disposeEditor();
                this.renderStatus(t('superadmin.denied'));
                return;
            }
            this.renderSessionList();
            if (this.activeTab === 'resources' && this.resourcesView) {
                this.resourcesView.seed(this.overviewData.resources);
                this.resourcesView.render();
            } else if (this.activeTab === 'schedules' && this.schedulesView) {
                this.schedulesView.seed(this.overviewData.schedules, this.overviewData.recentRuns);
                this.schedulesView.render();
            } else {
                this.renderPendingConfirmations();
            }
        } catch {
            this.renderStatus(t('superadmin.denied'));
        }
    }

    private renderSessionList(): void {
        this.renderSidebar();
        const current = this.overviewData?.sessions.find(row => row.sessionId === this.activeEditor?.sessionId);
        if (current) this.activeEditor?.editor.setTitle?.(current.title);
    }

    private renderStatus(message: string): void {
        this.options.sidebar.innerHTML = `<div class="superadmin__sidebar"><div class="superadmin__header"><h2>${escapeHTML(t('superadmin.title'))}</h2></div></div>`;
        this.options.editor.innerHTML = `<div class="superadmin__denied"><p>${escapeHTML(message)}</p></div>`;
    }

    private renderShell(): void {
        this.renderSidebar();
        this.options.editor.innerHTML = `<div class="superadmin__workspace">
            <div class="superadmin__main" data-superadmin-main></div>
            <div class="superadmin__confirm-dock" data-superadmin-confirmations></div>
        </div>`;
        const dock = this.options.editor.querySelector<HTMLElement>('[data-superadmin-confirmations]');
        if (dock && this.options.superadmin) {
            this.unbindCards?.();
            this.unbindCards = bindConfirmationCards(dock, {
                superadmin: this.options.superadmin,
                onResolved: () => { void this.reloadOverview(); },
                onRepreview: () => { void this.reloadOverview(); },
            });
        }
        this.renderPendingConfirmations();
    }

    private renderSidebar(): void {
        const data = this.overviewData;
        if (!data) return;
        const sessionsHtml = data.sessions.length
            ? data.sessions.map(session => this.renderSessionItem(session)).join('')
            : `<li class="superadmin__empty">${escapeHTML(t('superadmin.session.empty'))}</li>`;

        const hostStatus = t('superadmin.host.status', {
            mode: data.health.mode,
            version: data.health.version ?? 'dev',
        });

        this.options.sidebar.innerHTML = `<div class="superadmin__sidebar">
            <div class="superadmin__header">
                <h2>${escapeHTML(t('superadmin.title'))}</h2>
                <button type="button" class="superadmin__btn superadmin__btn--primary" data-sa-new-session>${escapeHTML(t('superadmin.session.new'))}</button>
            </div>
            <p class="superadmin__host-meta">${escapeHTML(hostStatus)}</p>
            <nav class="superadmin__tabs" aria-label="${escapeHTML(t('superadmin.title'))}">
                <button type="button" class="superadmin__tab${this.activeTab === 'sessions' ? ' is-active' : ''}" data-sa-tab="sessions">${escapeHTML(t('superadmin.nav.sessions'))}</button>
                <button type="button" class="superadmin__tab${this.activeTab === 'resources' ? ' is-active' : ''}" data-sa-tab="resources">${escapeHTML(t('superadmin.nav.resources'))}</button>
                <button type="button" class="superadmin__tab${this.activeTab === 'schedules' ? ' is-active' : ''}" data-sa-tab="schedules">${escapeHTML(t('superadmin.nav.schedules'))}</button>
            </nav>
            ${this.missingSessionId ? `<p class="superadmin__warning" role="alert">${escapeHTML(t('superadmin.session.missing'))}</p>` : ''}
            <ul class="superadmin__session-list">${sessionsHtml}</ul>
        </div>`;

        this.bindSidebar();
    }

    private renderSessionItem(session: SuperadminSessionSummary): string {
        const active = this.activeTab === 'sessions' && this.activeSessionId === session.sessionId;
        return `<li class="superadmin__session-item${active ? ' is-active' : ''}" data-sa-session-row="${escapeHTML(session.sessionId)}">
            <button type="button" class="superadmin__session-open" data-sa-open-session="${escapeHTML(session.sessionId)}">
                <span class="superadmin__session-title">${escapeHTML(session.title)}</span>
                <span class="superadmin__session-time">${sessionDate('project.lastResponseAt', session.lastResponseAt) || escapeHTML(t('project.lastResponseUnavailable'))}</span>
                <span class="superadmin__session-time">${sessionDate('workbench.created', session.createdAt)}</span>
            </button>
            <div class="superadmin__session-actions">
                <button type="button" class="superadmin__icon-btn" data-sa-rename-session="${escapeHTML(session.sessionId)}" title="${escapeHTML(t('superadmin.session.rename'))}" aria-label="${escapeHTML(t('superadmin.session.rename'))}">${ACTION_ICONS.edit}</button>
                <button type="button" class="superadmin__icon-btn" data-sa-delete-session="${escapeHTML(session.sessionId)}" title="${escapeHTML(t('superadmin.session.delete'))}" aria-label="${escapeHTML(t('superadmin.session.delete'))}">${ACTION_ICONS.delete}</button>
            </div>
        </li>`;
    }

    private bindSidebar(): void {
        this.options.sidebar.querySelector('[data-sa-new-session]')?.addEventListener('click', () => {
            void this.createNewSession();
        });
        this.options.sidebar.querySelectorAll<HTMLButtonElement>('[data-sa-tab]').forEach(btn => {
            btn.addEventListener('click', () => {
                const tab = btn.dataset.saTab as SuperadminTab;
                if (!tab) return;
                this.activeTab = tab;
                this.renderSidebar();
                void this.renderMainContent();
                this.options.selected?.(tab === 'sessions' ? this.activeSessionId : tab);
            });
        });
        this.options.sidebar.querySelectorAll<HTMLButtonElement>('[data-sa-open-session]').forEach(btn => {
            btn.addEventListener('click', () => {
                const sessionId = btn.dataset.saOpenSession;
                if (!sessionId) return;
                this.activeTab = 'sessions';
                this.activeSessionId = sessionId;
                this.renderSidebar();
                void this.renderMainContent();
                this.options.selected?.(sessionId);
            });
        });
        this.options.sidebar.querySelectorAll<HTMLButtonElement>('[data-sa-rename-session]').forEach(btn => {
            btn.addEventListener('click', () => {
                const sessionId = btn.dataset.saRenameSession;
                if (!sessionId || !this.options.superadmin) return;
                const current = this.overviewData?.sessions.find(s => s.sessionId === sessionId)?.title ?? '';
                const next = globalThis.prompt?.(t('superadmin.session.promptRename'), current);
                if (!next?.trim()) return;
                void this.options.superadmin.renameSession(sessionId, next.trim()).then(() => this.reloadOverview());
            });
        });
        this.options.sidebar.querySelectorAll<HTMLButtonElement>('[data-sa-delete-session]').forEach(btn => {
            btn.addEventListener('click', () => {
                const sessionId = btn.dataset.saDeleteSession;
                if (!sessionId || !this.options.superadmin) return;
                void this.deleteSession(sessionId);
            });
        });
    }

    private async createNewSession(): Promise<void> {
        if (!this.options.superadmin) return;
        this.missingSessionId = undefined;
        const sessionId = randomUUID();
        const created = await this.options.superadmin.createSessionDraft({ sessionId });
        this.activeTab = 'sessions';
        this.activeSessionId = created.sessionId;
        await this.reloadOverview();
        await this.renderMainContent();
        if (this.activeSessionId === created.sessionId) this.options.selected?.(created.sessionId);
    }

    private async deleteSession(sessionId: string): Promise<void> {
        if (!this.options.superadmin) return;
        if (this.activeEditor?.sessionId === sessionId) await this.disposeEditor();
        await this.options.superadmin.deleteSession(sessionId);
        if (this.activeSessionId === sessionId) {
            const remaining = this.overviewData?.sessions.filter(s => s.sessionId !== sessionId) ?? [];
            this.activeSessionId = remaining[0]?.sessionId ?? null;
        }
        await this.reloadOverview();
        await this.renderMainContent();
    }

    private async renderMainContent(): Promise<void> {
        const main = this.options.editor.querySelector<HTMLElement>('[data-superadmin-main]');
        if (!main || !this.overviewData || !this.options.superadmin) return;
        const caps: SuperadminCapabilitySummary = this.overviewData.capabilities;

        if (this.activeTab === 'resources') {
            await this.disposeEditor();
            this.resourcesView = new ResourcesView(main, {
                superadmin: this.options.superadmin,
                canOperate: () => Boolean(this.overviewData?.capabilities.canOperate),
                onProposed: record => {
                    this.prependConfirmation(record);
                },
                onOpenRoute: this.options.openSessionUrl,
            });
            this.resourcesView.seed(this.overviewData.resources);
            this.resourcesView.render();
            return;
        }

        if (this.activeTab === 'schedules') {
            await this.disposeEditor();
            this.schedulesView = new SchedulesView(main, {
                superadmin: this.options.superadmin,
                canOperate: () => Boolean(this.overviewData?.capabilities.canOperate),
                isAdmin: () => caps.isAdmin,
                onProposed: record => {
                    this.prependConfirmation(record);
                },
                onOpenSession: this.options.openSessionUrl,
            });
            this.schedulesView.seed(this.overviewData.schedules, this.overviewData.recentRuns);
            this.schedulesView.render();
            return;
        }

        if (!this.activeSessionId) {
            await this.disposeEditor();
            const message = this.overviewData.sessions.length ? 'superadmin.session.select' : 'superadmin.session.empty';
            main.innerHTML = `<div class="superadmin__empty-panel"><p>${escapeHTML(t(message))}</p></div>`;
            return;
        }

        const sessionId = this.activeSessionId;
        if (this.activeEditor?.sessionId === sessionId) return;
        await this.disposeEditor();
        main.innerHTML = '<div class="superadmin__session-mount" data-sa-chat-mount></div>';
        const mount = main.querySelector<HTMLElement>('[data-sa-chat-mount]');
        if (!mount || !this.options.createChatEditor) return;

        await this.openSessionEditor(sessionId, mount);
    }

    private async openSessionEditor(sessionId: string, mount: HTMLElement): Promise<void> {
        const started = performance.now();
        const prepared = await this.options.backend.openSessionView(sessionId).catch(async error => {
            await this.handleSessionOpenError(error, sessionId, 'open', started);
            return undefined;
        });
        if (prepared) await this.mountSessionEditor(sessionId, mount, prepared, started);
    }

    private async handleSessionOpenError(error: unknown, sessionId: string, stage: 'open' | 'activate', started: number): Promise<void> {
        if ((error as {code?: string})?.code !== 'ENOENT') throw error;
        if (this.activeTab === 'sessions' && this.activeSessionId === sessionId) await this.returnFromMissingSession(sessionId, stage, started);
    }

    private async mountSessionEditor(sessionId: string, mount: HTMLElement,
        prepared: Awaited<ReturnType<ApplicationBackend['openSessionView']>>, started: number): Promise<void> {
        const initialData = await prepared.activate().catch(async error => {
            await prepared.dispose();
            await this.handleSessionOpenError(error, sessionId, 'activate', started);
            return undefined;
        });
        if (!initialData) return;
        const createEditor = this.options.createChatEditor!;
        const context: FileSystemContextOwner = { context: prepared.context, release: () => prepared.dispose() };
        const assets = createFileSystemView({
            viewId: `superadmin-attachments:${sessionId}`,
            mounts: [{ mountId: 'attachments', at: '/', root: '/attachments', fs: prepared.context.fs, access: 'rw' }],
        });
        try {
            const editor = await createEditor(mount, {
                signal: this.abort.signal,
                initialData,
                target: { kind: 'session', sessionId, branch: prepared.manifest.currentBranch ?? 'main' },
                files: context.context,
                assets,
                title: prepared.manifest.title,
            });
            this.activeEditor = { sessionId, editor, context, assets };
        } catch (error) {
            await Promise.allSettled([assets.dispose(), context.release()]);
            throw error;
        }
    }

    private prependConfirmation(record: PendingConfirmationRecord): void {
        if (!this.overviewData) return;
        this.overviewData = {
            ...this.overviewData,
            pendingConfirmations: [record, ...this.overviewData.pendingConfirmations.filter(row => row.requestId !== record.requestId)],
        };
        this.renderPendingConfirmations();
    }

    private renderPendingConfirmations(): void {
        const dock = this.options.editor.querySelector<HTMLElement>('[data-superadmin-confirmations]');
        if (!dock || !this.overviewData) return;
        const pending = this.overviewData.pendingConfirmations;
        dock.innerHTML = pending.map(renderConfirmationCard).join('');
    }

    private async disposeEditor(): Promise<void> {
        const current = this.activeEditor;
        this.activeEditor = undefined;
        if (!current) return;
        await current.editor.destroy().catch(() => {});
        await Promise.allSettled([current.assets.dispose(), current.context.release()]);
    }
}

function sessionDate(label: 'project.lastResponseAt' | 'workbench.created', value?: number): string {
    const date = new Date(value ?? NaN);
    if (!(date.getTime() > 0)) return '';
    return `${escapeHTML(t(label))} <time datetime="${date.toISOString()}">${escapeHTML(formatDateTime(date, getLocale()))}</time>`;
}

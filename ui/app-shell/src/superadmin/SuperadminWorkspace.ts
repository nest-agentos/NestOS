import { ACTION_ICONS, escapeHTML, randomUUID, t } from '@nestos/common';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import type {
    PendingConfirmationRecord,
    SuperadminCapabilitySummary,
    SuperadminOverview,
    SuperadminPort,
    SuperadminSessionSummary,
} from '@nestos/app-contracts/superadmin';
import { createFileSystemView, type FileSystemContextOwner } from '@nestos/vfs-core';
import type { EditorFactory, IEditor } from '@nestos/ui-common-adapter';
import type { WorkspaceHandle } from '../workspaces/module';
import { bindConfirmationCards, renderConfirmationCard } from './ConfirmationCard';
import { ResourcesView } from './ResourcesView';
import { SchedulesView } from './SchedulesView';

export type SuperadminTab = 'sessions' | 'resources' | 'schedules';

export interface SuperadminWorkspaceOptions {
    sidebar: HTMLElement;
    editor: HTMLElement;
    superadmin?: SuperadminPort;
    backend: ApplicationBackend;
    createChatEditor?: EditorFactory;
    selected?: (resourceId: string | null) => void;
    openSessionUrl?: (url: string) => void;
}

/** Superadmin workspace: single overview() load, multi-session sidebar, chat + confirmation cards, resources, and schedules. */
export class SuperadminWorkspace implements WorkspaceHandle {
    private overviewData: SuperadminOverview | undefined;
    private activeTab: SuperadminTab = 'sessions';
    private activeSessionId: string | null = null;
    private visible = true;
    private destroyed = false;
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

        if (initialResource === 'resources' || initialResource === 'schedules') {
            this.activeTab = initialResource;
        } else if (initialResource && this.overviewData.sessions.some(s => s.sessionId === initialResource)) {
            this.activeTab = 'sessions';
            this.activeSessionId = initialResource;
        } else if (this.overviewData.sessions.length > 0) {
            this.activeSessionId = this.overviewData.sessions[0].sessionId;
        }

        this.subscribe();
        this.renderShell();
        await this.renderMainContent();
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
        if (id === 'resources' || id === 'schedules') {
            this.activeTab = id;
            this.renderSidebar();
            await this.renderMainContent();
            this.options.selected?.(id);
            return;
        }
        this.activeTab = 'sessions';
        this.activeSessionId = id;
        this.renderSidebar();
        await this.renderMainContent();
        this.options.selected?.(id);
    }

    getActiveResourceId(): string | null {
        return this.activeTab === 'sessions' ? this.activeSessionId : this.activeTab;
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
        this.unsubscribe = this.options.superadmin.onChange(() => {
            void this.reloadOverview();
        });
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
            this.renderSidebar();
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
            <ul class="superadmin__session-list">${sessionsHtml}</ul>
        </div>`;

        this.bindSidebar();
    }

    private renderSessionItem(session: SuperadminSessionSummary): string {
        const active = this.activeTab === 'sessions' && this.activeSessionId === session.sessionId;
        return `<li class="superadmin__session-item${active ? ' is-active' : ''}" data-sa-session-row="${escapeHTML(session.sessionId)}">
            <button type="button" class="superadmin__session-open" data-sa-open-session="${escapeHTML(session.sessionId)}">${escapeHTML(session.title)}</button>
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
        const sessionId = randomUUID();
        const created = await this.options.superadmin.createSessionDraft({ sessionId });
        this.activeTab = 'sessions';
        this.activeSessionId = created.sessionId;
        await this.reloadOverview();
        await this.renderMainContent();
        this.options.selected?.(created.sessionId);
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
            main.innerHTML = `<div class="superadmin__empty-panel"><p>${escapeHTML(t('superadmin.session.empty'))}</p></div>`;
            return;
        }

        if (this.activeEditor?.sessionId === this.activeSessionId) return;
        await this.disposeEditor();
        main.innerHTML = '<div class="superadmin__session-mount" data-sa-chat-mount></div>';
        const mount = main.querySelector<HTMLElement>('[data-sa-chat-mount]');
        if (!mount || !this.options.createChatEditor) return;

        const prepared = await this.options.backend.openSessionView(this.activeSessionId);
        const context: FileSystemContextOwner = { context: prepared.context, release: () => prepared.dispose() };
        const assets = createFileSystemView({
            viewId: `superadmin-attachments:${this.activeSessionId}`,
            mounts: [{ mountId: 'attachments', at: '/', root: '/attachments', fs: prepared.context.fs, access: 'rw' }],
        });
        try {
            const initialData = await prepared.activate();
            const editor = await this.options.createChatEditor(mount, {
                signal: this.abort.signal,
                initialData,
                target: { kind: 'session', sessionId: this.activeSessionId, branch: prepared.manifest.currentBranch ?? 'main' },
                files: context.context,
                assets,
                title: prepared.manifest.title,
            });
            this.activeEditor = { sessionId: this.activeSessionId, editor, context, assets };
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

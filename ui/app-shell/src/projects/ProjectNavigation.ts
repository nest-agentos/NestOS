import {roomItems} from '../rooms/sidebar';
import type {RoomSummary} from '@nestos/app-contracts/services';
import {projectStatusLabel} from '../diagnostics/presentation';
import { sessionCreationReason } from './session-creation-policy';
import { fileFirst, projectDreamItem, projectItems } from './navigation-policy';
import { remapProjectPath } from './project-paths';
import { t, ACTION_ICONS, FILE_BROWSER_ICONS, VFS_TOOLBAR_ICONS, ENTITY_ICONS, FEEDBACK_ICONS, PROJECT_ACTION_ICONS, createModuleLogger, randomUUID } from '@nestos/common';
import { decorateButton, Toast } from '@nestos/ui-common';
import { ProjectSyncStatusIndicator, projectSyncIcon } from './sync/indicator';
import type { ProjectSyncIndicator } from './sync/presentation';
import { browserTargetFolder, folderBrowserPath, projectConversationsPath, resolveBrowserTarget, roomPath, PROJECT_SIDEBAR_PREVIEW_LIMIT } from '@nestos/app-contracts';
import type { ProjectFolder, ProjectNavigationView, ProjectService } from '@nestos/app-contracts/services';
import { ScopeSelector, findNodeById } from '@nestos/vfs-ui';
import type { VFSActionDefinition, VFSActionContext, VFSToolbarContext, VFSColumnsOptions, VFSNodeUI, VFSUIShell } from '@nestos/vfs-ui';
import { ProjectQuickSwitcher, type ProjectSelection } from './project-switcher';
import { ProjectScopeFilter } from './project-scope-filter';
import { SESSION_STATUSES, type SessionStatusFilter } from './session-status-filter';

const log = createModuleLogger('project-navigation');

interface Actions {
    canCreateSession?(project?: ProjectFolder): boolean;
    extraMenu?: Array<{label: string; open(): Promise<void>; visible(project?: ProjectFolder): boolean}>;
    recentSessions?(): Promise<void>;
    scopeChanged?(projectId?: string): void;
    refresh?(): Promise<void>;
    projectRenamed?(from: ProjectFolder, to: ProjectFolder): void;
    showDream?: boolean;
    rooms?(projectId: string): RoomSummary[];
    workflows?:import('../rooms/workflow-list').WorkflowList;
    projectSettings?(projectId: string): Promise<void>;
    projectStatus?(projectId: string): Promise<void>;
    projectMenu?(event: MouseEvent, project: ProjectFolder): Promise<void>;
    projectsChanged?(projects: ProjectFolder[]): void;
    syncIndicator?(projectId: string): ProjectSyncIndicator | undefined;
    syncStatus?(projectId: string): Promise<void>;
    createProject(path?: string | null): Promise<unknown>; createSession(path?: string): Promise<unknown>;
    fileActions?: {create(path: string, type: 'file' | 'directory'): Promise<void>; upload(path: string): void};
    createChild(id: string): Promise<unknown>; importItems(context: VFSToolbarContext): Promise<void>; exportItems(context: VFSToolbarContext): Promise<void>;
    report(error: unknown): void; retryDeletions(): Promise<void>;
    contentChanged(visible: boolean, family: boolean): void;
    navigate?(path: string): Promise<void>;
}
/** Compatibility hint: favorites may preserve selection while their file opens. */
export type ProjectFileView = 'preserve' | 'directory';
export interface ProjectNavigationOptions { reveal?: boolean; project?: ProjectFolder; preserveProject?: boolean; reuseScope?: boolean; fileView?: ProjectFileView }

/** Project context replaces the contents of one sidebar; file details belong to main tabs. */
export class ProjectNavigation {
    readonly context = document.createElement('div');
    readonly header = document.createElement('div');
    readonly toolbarContainer = document.createElement('span');
    readonly resourceActions = document.createElement('div');
    readonly searchControls = document.createElement('div');
    readonly recentButton?: HTMLButtonElement;
    readonly options: Pick<VFSColumnsOptions, 'navigationToolbarOptions'>;
    private readonly up = document.createElement('button');
    private readonly create = document.createElement('button');
    private readonly rooms = document.createElement('button');
    private readonly fileButtons: HTMLButtonElement[] = [];
    private readonly archive = document.createElement('button');
    private readonly sessionFilters = document.createElement('div');
    private readonly sessionStatus = document.createElement('select');
    private statusProjectId?: string;
    private readonly moreFiles = document.createElement('button');
    private readonly loadingFiles = new Set<string>();
    private readonly selector: ScopeSelector;
    private readonly switcher: ProjectQuickSwitcher;
    private readonly scopeFilter: ProjectScopeFilter;
    private readonly retry = document.createElement('button');
    private readonly deletionStatus = document.createElement('span');
    private readonly menu = document.createElement('details');
    private readonly menuContent = document.createElement('div');
    readonly overflow = {root: this.menu, content: this.menuContent};
    private readonly settings = document.createElement('button');
    private settingsPending = false;
    private defaultProjectId?: string;
    private readonly menuEvents = new AbortController();
    private transferPending = false;
    private scopeRevision = 0;
    private readonly remoteState = document.createElement('button');
    private stopRemote?: () => void;
    private readonly syncStatus: ProjectSyncStatusIndicator;
    private project?: ProjectFolder;
    private archiveProjectId?: string;
    private path = '/';
    private draftActive = false;
    private revision = 0;
    private offlinePaths = new Set<string>();
    private projectChoices: ProjectFolder[] = [];
    private pendingDeletions = 0;
    private failedDeletions = 0;
    constructor(private readonly projects: ProjectService, private readonly ui: () => VFSUIShell | undefined, private readonly actions: Actions) {
        this.syncStatus = new ProjectSyncStatusIndicator(() => {
            this.menu.open = false;
            if (this.project) void this.actions.syncStatus?.(this.project.project.id).catch(this.actions.report);
        }, true);
        this.selector = new ScopeSelector({ label: t('project.workspace'), onError: actions.report,
            select: async (value, signal) => {
                if (value === '@new-project') await actions.createProject('/');
                else await this.choose(value, signal);
            } });
        this.switcher = new ProjectQuickSwitcher({
            select: async path => { await this.choose(path, this.menuEvents.signal); },
            createProject: async () => { await actions.createProject('/'); },
            loadProjects: () => projects.list(),
            onError: actions.report,
            isOffline: id => !!this.projects.remoteMounts?.projectOffline(id),
            label: project => this.projectLabel(project),
            cell: project => this.projectCell(project),
        });
        this.scopeFilter = new ProjectScopeFilter(scope => {
            this.updateCreation();
            this.actions.workflows?.show(scope==='swarms'?this.project?.project.id:undefined);
            this.ui()?.refreshList();
            if (scope === 'files') void this.loadFiles();
        });
        this.buildHeader();
        this.stopRemote = this.projects.remoteMounts?.onChange(() => {void this.updateRemoteStatus();});
        this.updateHeader([], 0, 0);
        this.options = {
            navigationToolbarOptions: { variant: 'plain', overflowActions: ['create-project'], iconOnlyActions: ['create-project'], definitions: [
                { id: 'create-project', label: t('project.create'), iconHTML: FILE_BROWSER_ICONS.addFolder, placement: () => this.project ? 'hidden' : 'toolbar',
                    run: async () => {
                        this.menu.querySelector('summary')?.focus();
                        await this.actions.createProject('/');
                    } },
                this.transferAction('import', context => this.actions.importItems(context)),
                this.transferAction('export', context => this.actions.exportItems(context)),
            ] },
        };
    }
    private transferAction(id: 'import' | 'export', run: (context: VFSToolbarContext) => Promise<void>): VFSActionDefinition {
        return { id, label: t(`vfs.toolbar.${id}`), iconHTML: VFS_TOOLBAR_ICONS[id],
            placement: (context: VFSActionContext) => {
                return context.target?.metadata.custom.projectId ? 'menu' : 'hidden';
            },
            disabled: (context: VFSActionContext) => !!context.target?.metadata.custom.projectId
                && !!this.projects.remoteMounts?.projectOffline(String(context.target.metadata.custom.projectId)),
            run: (context: VFSActionContext) => run({ selectedIds: context.selectedIds, activeId: context.activeId, parentPath: context.parentPath }),
        };
    }
    private buildHeader(): void {
        this.header.className = 'workbench-project-navigation';
        this.button(this.up, t('workbench.allProjects'), () => this.choose('/', this.menuEvents.signal));
        this.up.className = 'workbench-project-navigation__up';
        this.up.dataset.action = 'project-up';
        decorateButton(this.up, FILE_BROWSER_ICONS.up, t('workbench.allProjects'), true);
        this.button(this.create, t('project.createSession'), () => this.createSession());
        this.create.className = 'workbench-project-navigation__create';
        decorateButton(this.create, FILE_BROWSER_ICONS.newSession, t('workbench.action.newSession'));
        this.create.title = t('project.createSession');
        this.create.setAttribute('aria-label', t('project.createSession'));
        this.button(this.rooms, t('room.new'), async () => {
            if (this.project) await this.actions.navigate?.(roomPath(this.project.project.id));
        });
        decorateButton(this.rooms, ACTION_ICONS.room, t('workbench.action.newSwarm'));
        this.rooms.title = t('room.new');
        this.rooms.setAttribute('aria-label', t('room.new'));
        this.resourceActions.className = 'workbench-project-resource-actions';
        this.resourceActions.append(this.up, this.create, this.rooms);
        this.buildFileActions();
        this.searchControls.className = 'workbench-project-search-controls';
        this.button(this.moreFiles, '… ' + t('project.moreFiles'), async () => {
            const path = this.filesRoot();
            if (path) await this.actions.navigate?.(path);
        });
        this.moreFiles.className = 'workbench-project-files-more';
        this.moreFiles.dataset.projectAction = 'more-files';
        this.moreFiles.hidden = true;
        this.buildSessionFilters();
        this.searchControls.append(this.resourceActions, this.scopeFilter.element, this.sessionFilters, this.moreFiles);
        if(this.actions.workflows) this.searchControls.append(this.actions.workflows.element);
        this.button(this.retry, '', () => this.actions.retryDeletions()); this.retry.hidden = true;
        this.retry.dataset.projectAction = 'retry-deletion';
        this.buildMenu();
        this.selector.element.classList.add('workbench-project-context__scope');
        this.selector.element.oncontextmenu = event => { if (this.project) { event.preventDefault(); this.showMenu(event); } };
        this.toolbarContainer.className = 'workbench-project-navigation__transfer';
        this.toolbarContainer.append(this.menu);
        this.button(this.settings, t('project.default.settings'), () => this.configureSettings());
        this.settings.dataset.projectAction = 'settings';
        const refresh = document.createElement('button');
        refresh.dataset.projectAction = 'refresh';
        this.button(refresh, t('project.refresh'), () => this.refreshFromMenu(refresh));
        decorateButton(refresh, FILE_BROWSER_ICONS.refresh, t('project.refresh'));
        this.menuContent.append(this.settings, refresh, this.retry);
        for (const entry of this.actions.extraMenu ?? []) {
            const button = document.createElement('button');
            this.button(button, entry.label, () => {this.menu.open = false; return entry.open();});
            button.hidden = true;
            this.extraButtons.set(button, entry);
            this.menuContent.append(button);
        }
        if (this.actions.recentSessions) {
            const recent = document.createElement('button');
            recent.className = 'workbench-project-recent-btn';
            recent.dataset.projectAction = 'recent-sessions';
            this.button(recent, t('workbench.monitor.recentProjects'), () => {this.menu.open = false; return this.actions.recentSessions!();});
            decorateButton(recent, ACTION_ICONS.keypad, t('workbench.monitor.recentProjects'), true);
            (this as {recentButton?: HTMLButtonElement}).recentButton = recent;
        }
        this.button(this.remoteState, t('diagnostics.projectStatus'), async () => {if (this.project) await this.actions.projectStatus?.(this.project.project.id);});
        this.remoteState.className = 'project-remote-status'; this.remoteState.hidden = true;
        this.context.className = 'workbench-project-context';
        this.switcher.trigger.oncontextmenu = event => { if (this.project) { event.preventDefault(); this.showMenu(event); } };
        this.deletionStatus.className = 'workbench-project-deletion-status';
        this.deletionStatus.setAttribute('role', 'status');
        this.deletionStatus.hidden = true;
        this.context.append(this.selector.element, this.switcher.trigger, this.deletionStatus);
        this.header.append(this.toolbarContainer);
    }
    private buildFileActions(): void {
        const actions = this.actions.fileActions;
        if (!actions) return;
        const entries = [
            {id: 'create-file', label: t('workbench.action.newFile'), title: t('project.createFile'),
                run: (path: string) => actions.create(path, 'file')},
            {id: 'create-directory', label: t('workbench.action.newDirectory'), title: t('project.createFolder'),
                run: (path: string) => actions.create(path, 'directory')},
            {id: 'upload-file', label: t('workbench.action.upload'), title: t('project.uploadFile'),
                run: (path: string) => actions.upload(path)},
        ];
        for (const entry of entries) {
            const button = document.createElement('button');
            this.button(button, entry.label, async () => {
                const path = this.writableFilesRoot();
                if (path && this.scopeFilter.value === 'files') await entry.run(path);
            });
            button.dataset.projectAction = entry.id;
            button.title = entry.title;
            button.setAttribute('aria-label', entry.title);
            this.fileButtons.push(button);
            this.resourceActions.append(button);
        }
    }
    private buildSessionFilters(): void {
        this.sessionFilters.className = 'workbench-project-session-filters';
        this.sessionStatus.dataset.projectAction = 'session-status';
        this.sessionStatus.setAttribute('aria-label', t('workbench.sessionStatus.label'));
        this.sessionStatus.append(new Option(t('workbench.sessionStatus.all'), ''),
            ...SESSION_STATUSES.map(status => new Option(t(`workbench.sessionStatus.${status}`), status)));
        this.sessionStatus.onchange = () => this.applySessionStatus();
        this.button(this.archive, t('workbench.tags.showArchived'), () => this.toggleArchive());
        this.archive.dataset.projectAction = 'toggle-archive';
        this.archive.className = 'workbench-segmented__item';
        this.sessionFilters.append(this.sessionStatus, this.archive);
    }
    private applySessionStatus(): void {
        const ui = this.ui();
        if (!ui) return;
        const started = performance.now(), operationId = randomUUID(), status = this.sessionStatusFilter() ?? 'all';
        const detail = {operationId, stage: 'render', status};
        try {
            ui.refreshList();
            log.debug('project.sessions.filter', {...detail, result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: string})?.code;
            log.warn('project.sessions.filter', {...detail, result: 'failure',
                code: code && /^[A-Z0-9_]{2,80}$/.test(code) ? code : 'SESSION_FILTER_RENDER_FAILED',
                durationMs: Math.round(performance.now() - started)});
            this.actions.report(error);
        }
    }
    private async refreshFromMenu(button: HTMLButtonElement): Promise<void> {
        if (button.disabled) return;
        button.disabled = true;
        this.actions.workflows?.invalidate(this.project?.project.id);
        this.menu.open = false;
        try {
            if (this.actions.refresh) await this.actions.refresh();
            else {await this.ui()?.refresh(); await this.refresh();}
        } finally {button.disabled = false;}
    }
    private async configureSettings(): Promise<void> {
        if (this.settingsPending) return;
        this.settingsPending = true; this.settings.disabled = true;
        const selected = this.project; this.menu.open = false;
        const changed = async () => {await this.refresh(); await this.actions.refresh?.();};
        try {
            if (selected && this.actions.projectSettings) await this.actions.projectSettings(selected.project.id);
            else if (selected) {
                const {showProjectSettings} = await import('./project-settings');
                await showProjectSettings(this.projects, selected.project.id, this.menuEvents.signal, async (from, to) => {
                    this.actions.projectRenamed?.(from, to); await changed();
                });
            } else {
                const {showProjectDefaultSettings} = await import('./project-default-settings');
                if (!this.menuEvents.signal.aborted) await showProjectDefaultSettings(this.projects, this.menuEvents.signal, changed);
            }
        }
        finally { this.settingsPending = false; this.settings.disabled = false; }
    }
    private readonly extraButtons = new Map<HTMLButtonElement, NonNullable<Actions['extraMenu']>[number]>();
    private buildMenu(): void {
        this.menu.className = 'workbench-project-navigation__menu';
        const summary = document.createElement('summary'), panel = this.menuContent;
        summary.title = t('vfs.columns.more'); summary.setAttribute('aria-label', summary.title);
        summary.innerHTML = FILE_BROWSER_ICONS.more; panel.className = 'workbench-project-navigation__menu-items';
        for (const id of ['import', 'export'] as const) {
            const button = document.createElement('button'); button.dataset.projectAction = id;
            this.button(button, t(`vfs.toolbar.${id}`), () => this.runTransfer(id));
            decorateButton(button, VFS_TOOLBAR_ICONS[id], t(`vfs.toolbar.${id}`)); panel.append(button);
        }
        summary.addEventListener('click',event=>{
            if(!this.project||!this.actions.projectMenu)return;
            event.preventDefault();
            const rect = summary.getBoundingClientRect(); this.menu.open = false;
            this.showMenu(new MouseEvent('contextmenu', { clientX: rect.left, clientY: rect.bottom }));
        });
        panel.append(this.syncStatus.element); this.menu.append(summary, panel);
        this.menu.addEventListener('keydown', event => {
            if (event.key === 'Escape') { this.menu.open = false; summary.focus(); }
        });
        document.addEventListener('click', event => {
            if (!this.menu.contains(event.target as Node)) this.menu.open = false;
        }, { capture: true, signal: this.menuEvents.signal });
    }
    private async runTransfer(id: 'import' | 'export'): Promise<void> {
        if (this.transferPending) return;
        const state = this.ui()?.getSnapshot(), activeId = state?.activeId ?? null;
        const selectedIds = state?.selectedIds.length ? [...state.selectedIds] : activeId ? [activeId] : [];
        const context = { selectedIds, activeId, parentPath: this.project ? folderBrowserPath(this.project.path) : '/' };
        this.menu.open = false; this.transferPending = true; this.updateTransferControls();
        try { await (id === 'import' ? this.actions.importItems(context) : this.actions.exportItems(context)); }
        finally { this.transferPending = false; this.updateTransferControls(); }
    }
    private updateTransferControls(): void {
        const offline = !!this.project && this.offlinePaths.has(folderBrowserPath(this.project.path));
        for (const button of this.menu.querySelectorAll<HTMLButtonElement>('[data-project-action="import"], [data-project-action="export"]'))
            button.disabled = this.transferPending || offline;
    }
    private async choose(path: string, signal: AbortSignal): Promise<void> {
        const revision = ++this.scopeRevision;
        const project = await (path === '/' ? undefined : this.projectChoices.find(item => folderBrowserPath(item.path) === path)
            ?? this.projects.forFolder(browserTargetFolder(resolveBrowserTarget(path), path)));
        if (signal.aborted || revision !== this.scopeRevision) return;
        this.project = project;
        this.archiveProjectId = undefined;
        this.updateSelector();
        this.actions.scopeChanged?.(this.project?.project.id);
        if (this.actions.navigate) await this.actions.navigate(path);
        else await this.sync(path, { preserveProject: true });
    }
    /** Select known project roots immediately; expansion runs after the content is ready. */
    selectScope(path: string): void {
        const project = this.projectChoices.find(item => folderBrowserPath(item.path) === path);
        if (path !== '/' && !project) return;
        this.cancelPending(); this.path = path; this.draftActive = false;
        this.project = project; this.archiveProjectId = undefined;
        this.updateHeader(this.projectChoices, this.pendingDeletions, this.failedDeletions);
        this.ui()?.setTitle(project?.displayName ?? project?.name ?? t('workbench.allProjects')); this.ui()?.refreshList();
    }
    private showMenu(event: MouseEvent): void {
        const project = this.project;
        if (project) void this.actions.projectMenu?.(event, project).catch(this.actions.report);
    }
    private button(button: HTMLButtonElement, label: string, action: () => Promise<unknown>): void {
        button.type = 'button'; button.textContent = label;
        button.onclick = () => { void action().catch(this.actions.report); };
    }
    mountFavorites(element: HTMLElement): void {
        this.scopeFilter.element.before(element);
    }
    destroy(): void {
        this.stopRemote?.(); this.cancelPending(); this.actions.workflows?.show();
        this.selector.destroy(); this.switcher.destroy(); this.scopeFilter.destroy(); this.menuEvents.abort();
    }
    cancelPending(): void { ++this.revision; ++this.scopeRevision; this.menu.open = false; }
    showDraft(project: ProjectFolder): void {
        this.cancelPending();
        this.draftActive = this.project?.project.id === project.project.id;
        this.create.setAttribute('aria-current', this.draftActive ? 'page' : 'false');
    }
    trackSelection(path: string): void {
        const archived = this.archiveProjectId;
        this.updateArchiveSelection(path);
        this.path = path; this.draftActive = false; this.updateCreation();
        if (archived !== this.archiveProjectId) this.ui()?.refreshList();
    }
    async sync(path: string, options: ProjectNavigationOptions = {}, prepared?: ProjectNavigationView): Promise<void> {
        ++this.scopeRevision;
        this.path = path; this.draftActive = false;
        const revision = ++this.revision;
        const snapshot = prepared ?? await this.projects.navigation({ path,
            projectId: options.project?.project.id ?? (options.preserveProject ? this.project?.project.id ?? null : undefined) });
        if (revision === this.revision) await this.apply(snapshot, revision);
    }
    private async apply(snapshot: ProjectNavigationView, revision: number): Promise<void> {
        const {project, projects, path} = snapshot;
        if (revision !== this.revision) return;
        this.project = project; this.path = path;
        this.updateArchiveSelection(path);
        this.defaultProjectId = snapshot.defaultProjectId;
        this.offlinePaths = new Set(projects.filter(item => snapshot.offlineProjectIds.includes(item.project.id)).map(item => folderBrowserPath(item.path)));
        const archive = this.archiveDirectory();
        if (archive) this.scopeFilter.select('sessions');
        this.updateHeader(projects, snapshot.pendingDeletions, snapshot.failedDeletions ?? 0);
        this.actions.projectsChanged?.(projects);
        this.ui()?.setTitle(project?.displayName ?? project?.name ?? t('workbench.allProjects')); this.ui()?.refreshList();
        if (project) {
            await this.ui()?.expandPath(folderBrowserPath(project.path));
            for (const group of archive ? [archive] : snapshot.loadPaths) {
                if (revision !== this.revision) return;
                if (this.ui()?.getNode(group)?.children === undefined) await this.ui()?.loadDirectory(group);
            }
        }
        if (revision === this.revision) this.ui()?.refreshList();
    }
    private updateHeader(projects: ProjectFolder[], pending: number, failed: number): void {
        const previousPending = this.pendingDeletions;
        this.up.hidden = !this.project;
        this.pendingDeletions = pending;
        this.failedDeletions = failed;
        this.projectChoices = [...projects].sort((a, b) => Number(b.project.id === this.defaultProjectId) - Number(a.project.id === this.defaultProjectId));
        const project = this.project;
        decorateButton(this.settings, PROJECT_ACTION_ICONS.settings, t(project ? 'project.settings' : 'project.default.settings'));
        this.syncStatus.update(project && this.actions.syncIndicator?.(project.project.id));
        delete this.settings.dataset.status;
        this.updateRemoteStatus();
        this.updateCreation();
        for (const button of this.menu.querySelectorAll<HTMLButtonElement>('[data-project-action="import"], [data-project-action="export"]')) button.hidden = !project;
        this.updateDeletionStatus(previousPending, pending, failed);
        this.updateSelector();
        this.actions.scopeChanged?.(this.project?.project.id); this.updateTransferControls();
    }
    private updateDeletionStatus(previousPending: number, pending: number, failed: number): void {
        // Hide normal in-flight cleanup noise; only surface failures and notify globally on completion.
        this.retry.hidden = !failed;
        this.retry.textContent = t('project.retryDeletion', {count: failed});
        this.deletionStatus.hidden = !failed;
        this.deletionStatus.textContent = failed ? t('project.deletionFailed', {count: failed}) : '';
        if (previousPending > 0 && pending === 0 && failed === 0) {
            const message = t('project.deletionCompleted', {count: previousPending});
            Toast.show(message, 'success');
            if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('nestos:notification', {
                    detail: {kind: 'session.deletion.completed', count: previousPending, message},
                }));
            }
        }
    }
    private updateRemoteStatus(): void {
        const projectId = this.project?.project.id, remote = this.projects.remoteMounts;
        const mounts = projectId ? remote?.list(projectId) ?? [] : [];
        this.remoteState.hidden = !this.actions.projectStatus || !mounts.length;
        if (!projectId || !remote || this.remoteState.hidden) return;
        const states = mounts.map(mount => remote.status(mount.mountId));
        const status = states.includes('offline') ? 'offline' : remote.degraded(projectId) ? 'degraded'
            : states.includes('checking') ? 'checking' : states.every(state => state === 'online') ? 'online' : 'unknown';
        this.settings.dataset.status = status;
        const label = t('project.settings') + ' · ' + t('diagnostics.projectState', {state: projectStatusLabel({status})});
        decorateButton(this.settings, status === 'offline' || status === 'degraded' ? PROJECT_ACTION_ICONS.warning : PROJECT_ACTION_ICONS.settings, label);
        this.settings.title = label;
    }
    private async createSession(): Promise<unknown> {
        if (!this.project) return;
        return this.actions.createSession(folderBrowserPath(this.project.path));
    }
    private updateCreation(): void {
        const project = this.project;
        const files = !!project && this.scopeFilter.value === 'files';
        for (const [button, entry] of this.extraButtons) button.hidden = !entry.visible(project);
        this.create.hidden = !project || files;
        this.resourceActions.hidden = !project;
        this.rooms.hidden = files || !this.actions.rooms || !this.actions.navigate;
        const writable = files && !!this.writableFilesRoot();
        for (const button of this.fileButtons) {
            button.hidden = !files;
            button.disabled = !writable;
        }
        this.updateSessionFilters();
        const reason = project ? sessionCreationReason(this.projects, project.project.id) : undefined;
        this.create.disabled = !!reason || this.actions.canCreateSession?.(project) === false;
        this.create.title = reason ?? t('project.createSession');
        this.create.setAttribute('aria-current', this.draftActive ? 'page' : 'false');
    }
    private updateSessionFilters(): void {
        const id = this.project?.project.id;
        if (this.statusProjectId !== id) {
            this.statusProjectId = id;
            this.sessionStatus.value = '';
        }
        this.archive.hidden = !id || !this.actions.navigate || this.scopeFilter.value !== 'sessions';
        this.sessionStatus.hidden = !id || this.scopeFilter.value !== 'sessions';
        this.sessionFilters.hidden = this.archive.hidden && this.sessionStatus.hidden;
        const archived = this.showsArchive();
        this.archive.setAttribute('aria-pressed', String(archived));
        this.archive.classList.toggle('is-active', archived);
    }
    sessionStatusFilter(): SessionStatusFilter | undefined {
        if (!this.sessionStatus.hidden) return (this.sessionStatus.value || undefined) as SessionStatusFilter | undefined;
    }
    private updateSelector(): void {
        const current = this.project ? folderBrowserPath(this.project.path) : '/';
        const choices = this.projectChoices.map(item => ({ id: folderBrowserPath(item.path), label: this.projectLabel(item) }));
        this.selector.update([{ id: '/', label: t('workbench.allProjects') },
            ...choices, ...(!this.project ? [{ id: '@new-project', label: t('project.create') + '…' }] : [])],
        choices.some(item => item.id === current) ? current : '/');
        this.switcher.update(this.projectChoices, current, this.defaultProjectId);
        this.scopeFilter.setVisible(!!this.project, !!this.actions.showDream, !!this.actions.rooms);
    }
    private filesRoot(): string | undefined {
        return this.project && `${folderBrowserPath(this.project.path)}/@files`;
    }
    private writableFilesRoot(): string | undefined {
        const id = this.project?.project.id;
        if (!id || this.projects.remoteMounts?.projectOffline(id)) return;
        const path = this.filesRoot();
        const root = path ? this.ui()?.getNode(path) : undefined;
        if (root && !root.metadata.custom._disabled && !root.metadata.custom._readOnly) return path;
    }
    showsFilesRoot(path: string): boolean {
        return this.scopeFilter.value === 'files' && this.filesRoot() === path;
    }
    private async loadFiles(): Promise<void> {
        const path = this.filesRoot(), ui = this.ui();
        if (!path || !ui || this.loadingFiles.has(path)) return;
        const root = ui.getNode(path);
        if (!root || root.children !== undefined || root.metadata.custom._disabled === true) return;
        const operationId = randomUUID(), started = performance.now();
        this.loadingFiles.add(path);
        try {
            await ui.loadDirectory(path);
            log.debug('project.files.preview', {operationId, stage: 'read', result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            log.warn('project.files.preview', {operationId, stage: 'read', result: 'failure',
                code: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'FILES_PREVIEW_FAILED',
                durationMs: Math.round(performance.now() - started)});
            if (!this.menuEvents.signal.aborted && path === this.filesRoot() && this.scopeFilter.value === 'files') this.actions.report(error);
        } finally {this.loadingFiles.delete(path);}
    }
    navigationItems(items: VFSNodeUI[], query = ''): VFSNodeUI[] {
        this.updateCreation();
        const showScope = !!this.project && !query.trim();
        this.actions.workflows?.show(showScope && this.scopeFilter.value==='swarms'?this.project?.project.id:undefined);
        this.scopeFilter.setVisible(showScope, !!this.actions.showDream, !!this.actions.rooms);
        const root = this.project ? findNodeById(items, folderBrowserPath(this.project.path)) : undefined;
        const archive = this.archiveDirectory();
        if (archive && this.scopeFilter.value === 'sessions') {
            this.moreFiles.hidden = true;
            return projectItems(findNodeById(root?.children ?? [], archive)?.children ?? [], query).sort((a, b) => fileFirst(a, b) ?? 0);
        }
        const nodes = projectItems(this.project ? root?.children ?? [] : items, query);
        if (this.project && this.actions.rooms) nodes.push(...roomItems(this.project.project.id, null,
            this.actions.rooms(this.project.project.id).filter(room=>!this.actions.workflows || this.scopeFilter.value!=='swarms' || !showScope || !room.managed),
            {includeDirectory: !this.actions.navigate}));
        if (this.project && this.actions.showDream) nodes.push(projectDreamItem(this.project.project.id));
        const sorted = this.syncItems(nodes).sort((a, b) => fileFirst(a, b) ?? 0);
        const visible = showScope ? this.scopeFilter.filter(sorted) : sorted;
        const filesRoot = this.scopeFilter.value === 'files' ? this.filesRoot() : undefined;
        const children = visible.find(node => node.id === filesRoot)?.children ?? [];
        this.moreFiles.hidden = !showScope || children.length <= PROJECT_SIDEBAR_PREVIEW_LIMIT || !this.actions.navigate;
        return visible.flatMap(node => node.id === filesRoot ? children.slice(0, PROJECT_SIDEBAR_PREVIEW_LIMIT) : [node]);
    }
    private archiveDirectory(): string | undefined {
        if (this.project && this.archiveProjectId === this.project.project.id)
            return projectConversationsPath(this.project.path, {archived: true});
    }
    private updateArchiveSelection(path: string): void {
        const project = this.project;
        if (!project || !path.startsWith(folderBrowserPath(project.path) + '/')) {
            this.archiveProjectId = undefined;
            return;
        }
        const target = resolveBrowserTarget(path);
        if (target.kind === 'project-conversations' && target.folder === project.path)
            this.archiveProjectId = target.archived ? project.project.id : undefined;
        else if (this.archiveProjectId !== project.project.id || !(target.kind === 'session'
            || target.kind === 'remote' && target.archived && target.nativeSessionId && target.folder === project.path))
            this.archiveProjectId = undefined;
    }
    private showsArchive(): boolean {
        return this.scopeFilter.value === 'sessions' && !!this.archiveDirectory();
    }
    private async toggleArchive(): Promise<void> {
        if (!this.project || !this.actions.navigate || this.archive.hidden || this.archive.disabled) return;
        const started = performance.now(), operationId = randomUUID(), archived = !this.showsArchive();
        log.info('project.archive.select', {operationId, stage: 'navigate', result: 'started', archived});
        this.archive.disabled = true;
        try {
            await this.actions.navigate(projectConversationsPath(this.project.path, {archived}));
            log.info('project.archive.select', {operationId, stage: 'navigate', result: 'success', archived,
                durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: string})?.code;
            log.warn('project.archive.select', {operationId, stage: 'navigate', result: 'failure', archived,
                code: code && /^[A-Z_]{2,80}$/.test(code) ? code : 'ARCHIVE_NAVIGATION_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        } finally {this.archive.disabled = false;}
    }
    refreshSyncIndicators(): void {
        this.syncStatus.update(this.project && this.actions.syncIndicator?.(this.project.project.id));
        this.updateSelector();
        this.ui()?.refreshList();
    }
    private projectCell(project: ProjectFolder) {
        const remote = this.projects.remoteMounts;
        const root = remote?.list(project.project.id).find(mount => mount.at === '/');
        if (!root && project.project.source?.kind !== 'remote') return;
        const id = root?.connectionId;
        const label = (id && remote?.connectionName(id)) || root?.alias || t('workbench.projectSwitcher.unbound');
        return {id: id ?? root?.mountId ?? 'unbound', label};
    }
    private projectLabel(project: ProjectFolder): string {
        const indicator = this.actions.syncIndicator?.(project.project.id);
        const name = (project.displayName ?? project.name) + (project.project.id === this.defaultProjectId ? ` · ${t('project.default.badge')}` : '');
        return indicator ? `${name} ${indicator.state === 'configured' ? ENTITY_ICONS.sync : FEEDBACK_ICONS.warning}` : name;
    }
    private syncItems(items: VFSNodeUI[]): VFSNodeUI[] {
        return items.map(item => {
            const id = item.metadata.custom.projectId;
            const isDefault = typeof id === 'string' && id === this.defaultProjectId;
            const indicator = typeof id === 'string' ? this.actions.syncIndicator?.(id) : undefined;
            const children = item.children && this.syncItems(item.children);
            const remote = item.metadata.custom.remoteProject === true || !!item.metadata.custom.navigationIconLabel;
            return {...item, ...(indicator ? {icon: projectSyncIcon(remote, indicator)} : {}),
                metadata: {...item.metadata, title: item.metadata.title + (isDefault ? ` · ${t('project.default.badge')}` : ''),
                    custom: {...item.metadata.custom, defaultProject: isDefault}},
                children};
        });
    }
    async refresh(initial?: ProjectNavigationView): Promise<void> {
        const revision = ++this.revision;
        let snapshot = initial ?? await this.projects.navigation({ path: this.path, projectId: this.project?.project.id ?? null });
        if (revision !== this.revision) return;
        const renamed = snapshot.projects.find(folder => folder.project.id === this.project?.project.id);
        if (this.project && renamed?.project && renamed.path !== this.project.path) {
            const next = renamed as ProjectFolder;
            snapshot = { ...snapshot, path: remapProjectPath(snapshot.path, folderBrowserPath(this.project.path), folderBrowserPath(next.path)) };
            this.actions.projectRenamed?.(this.project, next);
            this.project = next;
        }
        await this.apply(snapshot, revision);
    }
    currentProject(): ProjectFolder | undefined { return this.project; }
    pickProject(selection: ProjectSelection): void { this.switcher.open(selection); }
    refreshActions(): void {this.updateCreation();}
    refreshAvailability():void {
        this.offlinePaths=new Set(this.projectChoices.filter(project=>this.projects.remoteMounts?.projectOffline(project.project.id)).map(project=>folderBrowserPath(project.path)));
        this.updateRemoteStatus();this.updateCreation();this.ui()?.refreshList();
    }
    registeredProjects(): readonly ProjectFolder[] { return this.projectChoices; }
}

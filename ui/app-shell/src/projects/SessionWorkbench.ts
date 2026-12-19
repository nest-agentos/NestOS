import {MOBILE_NAVIGATION_QUERY, Toast} from '@nestos/ui-common';
import {ACTION_ICONS, harnessSessionDisplayTitle} from '@nestos/common';
import {notifyPanelVisibility} from '../lifecycle/panel-visibility';
import {sessionRoomChainPath,roomChainPath, roomPath, roomRoute, sessionMonitorLimit, type RoomRoute} from '@nestos/app-contracts';
import {sessionSubtreeIds} from '@nestos/app-contracts';
import type {RoomSummary,RoomView,RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import type {PageOptions as RoomPageOptions,RoomBackend,RoomPage} from '../rooms/page';
import {workflowList, type WorkflowList} from '../rooms/workflow-list';
import {roomDirectoryEntries} from '../rooms/sidebar';
import { fileWindowLabel } from '@nestos/workbench';
import {bindSessionDocuments, sessionDocumentRoute} from './session-document';
import {resolveSystemPath, systemLineOffset} from './system-path';
import type {KanbanDecisionSourceSession} from '@nestos/kanban/contracts';
import type {SessionSubmission} from '@nestos/llm-flow/contracts';
import {projectRemountFields,remountFailure} from './project-remount-fields';
import {conversationLifetime} from './conversation-lifetime';
import {beginNavigationTiming} from '../navigation/navigation-timing';
import {parseProjectAction, type ProjectActionRoute} from './project-action-route';
import type {ChatEditorFactory as EditorFactory, ChatEditorOptions as EditorOptions} from '@nestos/llm-ui-adapter/contracts';
import {archiveRemoteSelection, canArchiveRemoteSessions, canRemoveRemoteSessions, confirmRemoteRemoval, remoteRemovalItems, remoteRemovalTarget, remoteSessionActionCapabilities} from './remote-session-removal';
import {archivedSessionMenu, nativeBatchTargets, sessionSelectionBarActions} from './archived-session-actions';
import {fileUploadButton,uploadMenuItems} from '@nestos/vfs-ui';
import {projectFileSource, type ConversationOpenTrace, type WorkspaceOpenOptions} from '@nestos/app-contracts';
import {withAssistantShortcut} from '../navigation/assistant-actions';
import {projectAssistantShortcut} from './project-assistant-shortcut';
import {navigateWorkspaceBack} from '../navigation/page-history';
import { SessionTaskView } from './SessionTaskView';
import { AgentDrawer } from './agent-drawer';
import { ResourceTagStore, resourceTagKey } from './resource-tags';
import { TagDrawer, type TagProjectAction } from './TagDrawer';
import type {ApplicationEventFact, PreparedConversation, ProjectDraftOpening, ProjectDraftPromotion} from '@nestos/app-contracts/services';
import { AgentProjectPreferences } from './agent-project-preferences';
import { lazyResource } from '../lifecycle/lazy-resource';
import { ViewRefresh } from '../lifecycle/view-refresh';
import {createRecoverableFileEditor} from '../browser/file-recovery';
import { harnessObservation, remoteSessionSources } from '@nestos/app-contracts';
import { projectTwinTarget, twinSourceMenu } from '../digital-twin/source-menu';
import {directorySnapshot} from '../browser/directory-snapshot';
import { RemoteSessionStatusView } from './remote-session-status';
import { projectIconMenu } from './project-menu-icons';
import { sessionCreationReason } from './session-creation-policy';
import { projectDirectoryActions } from './directory-actions';
import {fileFirst, isProjectDreamResource, projectDreamResource, projectIdFromDreamResource, navigationPriority, projectItems, navigationSelectionPath} from './navigation-policy';
import {ProjectScopeFilter, type ProjectResourceScope} from './project-scope-filter';
import {projectNavigationPreview} from './navigation-preview';
import { ProjectSearchPanel } from './project-search-panel';
import { NavigationFilters } from '../workbench/navigation-filters';
import { createProjectDirectorySearch } from './project-directory-search';
import { mountNativeSessionActions, nativeSessionMenu } from './remote-session-management';
import type { ProjectSearchMatch } from '@nestos/app-contracts/services';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import { projectTransferTargets } from './transfer-targets';
import { ProjectSyncMenu } from './sync/menu';
import { createNestOSVFSUI as createVFSUI } from '../browser/vfs-presentation';
import { WorkbenchTabs, type WorkbenchTab } from '../workbench/tabs';
import { WorkbenchSidebar } from '../workbench/sidebar';
import { createDirectoryView } from '../workbench/directory-list';
import {directoryPresentation} from '../workbench/directory-presentation';
import { directoryBulkActions } from '../workbench/vfs-actions';
import { ENTITY_ICONS, FILE_BROWSER_ICONS, FILE_ICONS, harnessPresentation } from '@nestos/common';
import {createDirectoryBreadcrumbs, directoryObservation, observeFileChanges, presentationPersistence, refreshDirectoryList, type BrowserAction, type DirectoryEntry, type DirectoryListOptions} from '@nestos/vfs-ui';
import type { WorkbenchStatePort } from '@nestos/workbench';
import { directoryFavoriteAction, projectFavoriteAction } from './project-favorites';
import { FavoritesDrawer } from './FavoritesDrawer';
import { directoryBreadcrumbs, directoryEntryName } from './directory-label';
import {nestedSessionTitle, visibleSessionParents} from './session-grouping';
import {localSessionStatus} from './local-session-status';
import {LocalSessionActivityView} from './local-session-activity';
import { projectDirectoryNodes } from './project-directory';
import { conversationResourcePath, projectConversationsPath } from '@nestos/app-contracts';
import { WORKSPACE_PATH, projectRelativePath, reportRemoteFailure } from '@nestos/app-contracts';
import { createProjectDraftControls } from './project-draft-editor';
import {pickProjectHarness, rememberHarness} from './project-harness-picker';
import {remoteDraftCatalog} from './remote-draft-catalog';
import {bindDraftConfiguration} from './draft-configuration';
import {restoreRemoteTabTitles} from './remote-tab-titles';
import type { SessionOpenView, WorkbenchChatControls, ProjectFolder, ProjectNavigationView, SessionDirectoryView, WorkbenchRefreshView } from '@nestos/app-contracts/services';
import type { ConversationManifest } from '@nestos/llm-session/contracts';
import { EditorLease } from '../browser/editor-lease';
import { openProjectFileEditor, localizeRemoteWriteError, type ProjectFileEditorOptions } from './project-file-editor';
import {decodeEditorFileText, encodeEditorFileText} from '../browser/file-text';
import { fileContentFormat } from '../browser/file-format';
import { loadMdxEditor } from '../browser/lazy-mdx';
import { ViewLoad, ViewLoadCancelled, LatestViewLoad } from '../lifecycle/view-load';
import { SubscriptionScope } from '../lifecycle/subscription-scope';
import { archiveTarget } from './archive-targets';
import { SessionFamilyActions, sessionDisplayPath } from './SessionFamilyActions';
import {bindDirectoryPaste} from './directory-paste';
import {directoryUpload, pickUploadFiles, uploadBatch, withUploadButton} from '../files/upload';
import { buildRenamedFilename, createModuleLogger, ensureLocaleDomain, formatDefaultFileTitle, randomUUID, t, traceBoot } from '@nestos/common';
import { type SessionSkillControls } from '@nestos/tools/contracts';
import { ProjectNavigation, type ProjectFileView, type ProjectNavigationOptions } from './ProjectNavigation';
import { remapProjectPath } from './project-paths';
import {diagnosticAccessForProject} from './project-diagnostic-access';
import { localizeMountError } from '../files/localize-mount-error';

import type {IEditor, EditorHostContext, ContextMenuConfig, MenuItem} from '@nestos/ui-common-adapter';
import type { ICommandBus, ISessionRepository } from '@nestos/llm-session/contracts';
import type { KernelViewPort as Kernel } from '@nestos/durable-kernel/contracts';
import { describeErrorReason, describeCauseChain, type VFSToolbarContext, type VFSUIShell, type VFSNodeUI, type UIPersistencePort } from '@nestos/vfs-ui';
import { FSError, createFileSystemView, searchKeywords, type FSNode, type IFileSystem, type FileSystemContextOwner, type FileSystemView } from '@nestos/vfs-core';



import {workbenchHarnessTarget} from '@nestos/app-contracts/routing';
import { parentBrowserPath, remoteSessionPath, browserTargetFolder, folderBrowserPath, folderPathFromBrowserPath, parseSessionRoute, resolveBrowserTarget, sessionRoute, type WorkspaceController } from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID, SUPERADMIN_PROJECT_PATH, SUPERADMIN_SESSIONS_FOLDER} from '@nestos/app-contracts/superadmin';
import type {ManagementPanels} from '../superadmin/workbench-panels';
import {BlackboardVisits} from './blackboard-visits';
import type { ProjectService, DirectoryMountPort, SessionFilesPort } from '@nestos/app-contracts/services';
import type { SessionLifecycleService, ProjectSessions } from '@nestos/app-contracts/services';

/** Sidebar refresh tracing — enable with localStorage['vfs:debug']='1' (same flag as vfs-ui). */
function debugEnabled(): boolean {
    try { return typeof localStorage !== 'undefined' && localStorage.getItem('vfs:debug') === '1'; } catch { return false; }
}

const fileNames = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const agentLog = createModuleLogger('agent-workspace');
const sidebarLog = createModuleLogger('workbench-sidebar');
const draftLog = createModuleLogger('workbench-draft');
function reportWindowOpen(stage: 'file' | 'dream' | 'conversation', operationId: string, started: number, failure?: {error: unknown}): void {
    const fields = {operationId, stage, durationMs: Math.round(performance.now() - started)};
    if (!failure) { sidebarLog.debug('workbench.window.open', {...fields, result: 'success'}); return; }
    const code = (failure.error as {code?: unknown})?.code;
    sidebarLog.warn('workbench.window.open', {...fields, result: 'failure',
        code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : 'WINDOW_OPEN_FAILED'});
}

/** Stable identity of the sidebar's restored UI state; the host persists it per scope. */
import type {WorkbenchSources} from './workbench-sources';
import {SESSION_BROWSER_SCOPE} from '../persistence/documents';
export {SESSION_BROWSER_SCOPE} from '../persistence/documents';

/** One navigation request. `fileNavigation` decides how the content column follows a file. */
export interface OpenResourceOptions extends WorkspaceOpenOptions {
    fromSidebar?: boolean;
    initialInputState?: { text?: string; agentId?: string };
    reload?: boolean;
    preserveProject?: boolean;
    branch?: string;
    fileNavigation?: ProjectFileView;
    /** A listing hint; the source still validates that the target is a directory. */
    directory?: boolean;
    /** Owned only by the current path-opening attempt. */
    systemPathOpening?: {value: Awaited<ReturnType<typeof resolveSystemPath>>; claimed: boolean};
}

function monitorSessionId(path: string): string | undefined {
    try {
        const target = resolveBrowserTarget(path);
        if (target.kind === 'session') return target.sessionId;
        if (target.kind === 'remote' && target.nativeSessionId) return path;
    } catch { /* Non-session directory rows have no monitor action. */ }
}

function canMonitorSessions(paths: string[]): boolean {
    return paths.length >= 1 && paths.length <= sessionMonitorLimit && paths.every(path => !!monitorSessionId(path));
}

/** File column behavior for a resolved favorite target. */
const fileViewFor = (kind: 'file' | 'directory' | 'session'): ProjectFileView | undefined =>
    kind === 'file' ? 'preserve' : kind === 'directory' ? 'directory' : undefined;

/** Sort Sessions by activity, and physical files by directory then natural name. */
function compareSessionEntries(a: VFSNodeUI, b: VFSNodeUI): number | undefined {
    if (a.presentation?.fileDetails && b.presentation?.fileDetails) {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return fileNames.compare(a.metadata.title, b.metadata.title) || a.id.localeCompare(b.id);
    }
    if (!isFlowPath(a.id) && !isFlowPath(b.id)) {
        const fixed = fileFirst(a, b);
        if (fixed !== undefined) return fixed;
    }
    const isSession = (item: VFSNodeUI) => !isFlowPath(item.id) && !isProjectDreamResource(item.id) && !roomRoute(item.id) && resolveBrowserTarget(item.id).kind === 'session';
    const aSession = isSession(a), bSession = isSession(b);
    // Keep folder/Flow navigation together so mixed siblings have a transitive order.
    if (aSession !== bSession) return aSession ? 1 : -1;
    if (!aSession) return undefined;
    return Date.parse(b.metadata.lastModified) - Date.parse(a.metadata.lastModified) || a.id.localeCompare(b.id);
}

export interface SessionWorkbenchOptions {
    ownCellsProjects?: import('@nestos/app-contracts/user-permissions').OwnCellsProjects;
    management?: ManagementPanels;
    opening?: import('@nestos/app-contracts/services').ConversationWorkbenchView;
    sources?: WorkbenchSources;
    onUnavailableResource?(path:string):Promise<boolean>;
    projectDream?: {service: import('@nestos/app-contracts/services').DreamService;
        openSession(id: string): Promise<void>; openTask(board: string, item: string): Promise<void>;
        openDecision(board: string, record: string): Promise<void>;
        harness?: import('@nestos/dream-ui').DreamHarnessPort};
    openProjectDecisions?(projectId:string):Promise<void>;
    createLoopFromSession?(source:KanbanDecisionSourceSession):Promise<void>;
    initialResource?: string;
    backend: ApplicationBackend;
    sidebar: HTMLElement;
    container: HTMLElement;
    repository: ISessionRepository;
    commandBus?: ICommandBus;
    files: SessionFilesPort;
    factory?: EditorFactory;
    preloadNativeEditor?(): Promise<unknown>;
    createFactory?(controls?: WorkbenchChatControls): EditorFactory;
    onSelect: (id: string, mode?: 'push' | 'replace') => void;
    onBeforeNavigate?(): void;
    hostContext: EditorHostContext | undefined;
    kernel: Kernel;
    bindExplanation?:import('@nestos/mdxeditor').StudyHost['bindExplanation'];
    studyStorage?:import('./project-study-store').StudyStorage;
    fileFactory: EditorFactory;
    directoryMounts?: DirectoryMountPort;
    sessionSkills?: SessionSkillControls;
    digitalTwin?: import('@nestos/app-contracts/services').DigitalTwinService;
    manageTwin?: (sessionId: string) => Promise<void>;
    manageMemory?: (sessionId: string, signal: AbortSignal) => Promise<void>;
    flows?: { fs: IFileSystem; menu: ContextMenuConfig<VFSNodeUI> };
    projects?: ProjectService;
    projectSync?: import('@nestos/app-contracts/services').ProjectSyncService;
    projectSyncSetup?(projectId: string, signal: AbortSignal): Promise<void>;
    projectSyncDirectory?(projectId: string, signal: AbortSignal): Promise<void>;
    onSidebarReady?: () => boolean;
    deferNavigation?: boolean;
    prepareSession?(sessionId: string): Promise<boolean>;
    /** Host-owned snapshot storage; omitted means the sidebar restores nothing. */
    uiPersistence?: UIPersistencePort & Pick<WorkbenchStatePort, 'begin'>;
    workbenchState?: WorkbenchStatePort;
    windows?: import('../workbench/windows').WorkbenchWindowBinding;
    agents?: {resourceId(id: string): string | undefined; usage?: EditorOptions['executorUsage'];
        read(id: string): Promise<import('@nestos/kernel-adapters/contracts').AgentDefinition | null>; createEditor: EditorFactory;
        rename?(id: string, name: string): Promise<void>; remove?(id: string): Promise<void>};
}

function afterSidebarPaint(): Promise<void> {
    return new Promise(resolve => {
        if (typeof requestAnimationFrame !== 'function' || document.visibilityState === 'hidden') {
            setTimeout(resolve, 0); return;
        }
        requestAnimationFrame(() => setTimeout(resolve, 0));
    });
}

function initialSessionId(resource?: string): string | undefined {
    if (!resource || roomRoute(resource) || isProjectDreamResource(resource) || resource.startsWith('@project/') || resource.startsWith('draft:') || isFlowPath(resource)) return;
    try {
        const target = resolveBrowserTarget(parseSessionRoute(resource).path);
        return target.kind === 'session' ? target.sessionId : undefined;
    } catch { return undefined; }
}
function workbenchSessionId(resource: string | null): string | undefined {
    if (!resource || roomRoute(resource) || isProjectDreamResource(resource) || resource.startsWith('draft:') || resource.startsWith('@agent/')) return;
    const target = resolveBrowserTarget(resource.startsWith('/') ? resource : '/' + resource);
    if ('sessionId' in target) return target.sessionId;
}

// The workbench refresh port accepts at most 32 activity interests per request.
const ACTIVITY_BATCH_SIZE = 32;
interface RefreshReads {activity: string[]; sessionId?: string; result?: WorkbenchRefreshView}
interface RetainedEditor {
    editor?: IEditor; context?: FileSystemContextOwner; assets?: FileSystemView;
    previewCleanup?: () => void; renameCleanup?: () => void;
    active: string | null; branch?: string; cancel?: () => void; lease?: EditorLease;
    skills?: { sessionId: string; path: string };
    draftPath?: string;
    draftLocation?: {project: ProjectFolder; folder: string};
    draft?: {id: string; projectId: string; remote?: import('@nestos/app-contracts/services').ProjectConversationPort};
}

/** How long a successful management capability check stays fresh on the client. */
const ROOT_ACCESS_TTL_MS = 15_000;

/** vfs-ui owns the sidebar; this host owns business views and their file leases. */
export class SessionWorkbench implements WorkspaceController {
    private remoteStatus!: RemoteSessionStatusView;
    private searchPanel?: ProjectSearchPanel;
    private readonly navigationFilters = new NavigationFilters(undefined, {iconOnly: true});
    private favoritesDrawer?: FavoritesDrawer;
    private search?: import('@nestos/app-contracts/services').ProjectSearch;
    private readonly dialogs = new AbortController();
    private readonly tabs: WorkbenchTabs<RetainedEditor>;
    private readonly sidebarLayout: WorkbenchSidebar;
    private readonly resourceTags: ResourceTagStore;
    private readonly tagDrawer?: TagDrawer;
    private readonly agentDrawer?: AgentDrawer;
    private agentProjectId?: string;
    private readonly agentProjects: AgentProjectPreferences;
    private monitorStateStore?: import('./session-monitor-state').SessionMonitorStateStore;
    private monitorDialog?: import('./recent-session-picker').RecentSessionPickerHandle;
    private readonly agentOptions?: SessionWorkbenchOptions['agents'];
    private readonly ownCellsProjects?: SessionWorkbenchOptions['ownCellsProjects'];
    private readonly agentCatalog;
    private agentFilter?: string;
    private readonly agentFilterBar = document.createElement('div');
    private editor?: IEditor;
    private editorLease?: EditorLease;
    private previewCleanup?: () => void;
    private fileRenameCleanup?: () => void;
    private readonly projectFileListeners = new Set<(event: ApplicationEventFact) => void>();
    private context?: FileSystemContextOwner;
    private assets?: FileSystemView;
    private browser?: Awaited<ReturnType<ApplicationBackend['workbenchView']>>['browser'];
    private navigationFiles?: FileSystemView;
    private directorySeeds?: ReturnType<typeof directorySnapshot>;
    private readonly directoryNavigation = new WeakMap<HTMLElement, {view: SessionDirectoryView; revision: number}>();
    private readonly conversationDirectories = new WeakMap<HTMLElement, {
        path: string; element: HTMLElement; update(data: Pick<SessionDirectoryView, 'nodes' | 'project' | 'rooms'>): void;
    }>();
    private readonly conversationScopes = new Map<string, 'sessions' | 'swarms'>();
    private sidebarUI?: VFSUIShell;
    private sidebarStarting = true;
    private navigationVisible: boolean;
    private navigationReady = false;
    private navigationDirty = false;
    private directoryDirty = false;
    private remoteAvailabilityDirty = false;
    private navigationTask?: Promise<ProjectNavigationView | undefined>;
    private startNavigation?: () => Promise<ProjectNavigationView | undefined>;
    private pendingNavigation?: {path: string; options: ProjectNavigationOptions; select: boolean};
    private projectNavigation?: ProjectNavigation;
    private readonly workflowLists=new Set<WorkflowList>();
    private createWorkflowList() {
        if (!this.backend.roomWorkflows) return;
        const list=workflowList(this.backend.roomWorkflows,path=>this.openResource(path,{fromSidebar:true}),error=>this.report(error),
            async (path, archived) => { await this.archiveTagEntries([{kind: 'swarm', path}], archived); this.tagDrawer?.invalidate(); });
        this.workflowLists.add(list);
        return list;
    }
    private invalidateWorkflowLists(project:string) {
        for (const list of this.workflowLists) list.invalidate(project);
        this.tagDrawer?.invalidate();
    }
    private readonly syncMenu: ProjectSyncMenu;
    private familyActions?: SessionFamilyActions;
    private lifecycle!: SessionLifecycleService;
    private readonly deletedTabs = new WeakSet<WorkbenchTab<RetainedEditor>>();
    private active: string | null = null;
    private activeBranch?: string;
    private closed = false;
    private tail: Promise<void> = Promise.resolve();
    private openingProjects?: Map<string | null | undefined, Promise<ProjectFolder | null | undefined>>;
    private readonly subscriptions = new SubscriptionScope();
    private contentVersion = 0;
    private readonly taskView: SessionTaskView;
    private readonly localActivity: LocalSessionActivityView;
    private navigationReadAt = 0;
    private kernelChanges: Record<string, number> = {};
    private draftHandoffs = 0;
    private deletionBatches = 0;
    private refreshCount = 0;
    private lastRefreshAt = 0;
    private readonly viewRefresh = new ViewRefresh({
        visible: () => !this.closed && this.visible && document.visibilityState !== 'hidden' && !this.draftHandoffs && !this.deletionBatches,
        run: sources => this.refreshView(sources), report: error => this.report(error), delay: 250,
    });
    private readonly waiting = new Set<string>();
    private waitingDirty = false;
    private readonly resettingTasks = new Set<string>();
    /** File whose editor is open, for the L4 glob mount/unmount pair. */
    private openEditorTarget?: { sessionId: string; path: string };
    private readonly sidebar: SessionWorkbenchOptions['sidebar'];
    private readonly container: SessionWorkbenchOptions['container'];
    private readonly repository: SessionWorkbenchOptions['repository'];
    private readonly commandBus?: ICommandBus;
    private readonly files: SessionWorkbenchOptions['files'];
    private factory!: EditorFactory;
    private readonly preloadNativeEditor?: () => Promise<unknown>;
    private readonly createFactory: SessionWorkbenchOptions['createFactory'];
    private readonly onSelect: SessionWorkbenchOptions['onSelect'];
    private readonly onBeforeNavigate: SessionWorkbenchOptions['onBeforeNavigate'];
    private readonly onUnavailableResource:SessionWorkbenchOptions['onUnavailableResource'];
    private readonly createLoopFromSession:SessionWorkbenchOptions['createLoopFromSession'];
    private readonly projectDream: SessionWorkbenchOptions['projectDream'];
    private readonly openProjectDecisions:SessionWorkbenchOptions['openProjectDecisions'];
    private readonly digitalTwin?: import('@nestos/app-contracts/services').DigitalTwinService;
    private readonly hostContext: SessionWorkbenchOptions['hostContext'];
    private readonly kernel: SessionWorkbenchOptions['kernel'];
    private readonly tutor?:SessionWorkbenchOptions['bindExplanation'];
    private readonly studyStorage?:SessionWorkbenchOptions['studyStorage'];
    private studyLibrary?:Promise<import('./project-study').ProjectStudy>;
    private readonly fileFactory: SessionWorkbenchOptions['fileFactory'];
    private readonly directoryMounts: SessionWorkbenchOptions['directoryMounts'];
    private sessionSkills: SessionWorkbenchOptions['sessionSkills'];
    private readonly manageTwin: SessionWorkbenchOptions['manageTwin'];
    private readonly manageMemory: SessionWorkbenchOptions['manageMemory'];
    private readonly flows: SessionWorkbenchOptions['flows'];
    private readonly projects: SessionWorkbenchOptions['projects'];
    private readonly onSidebarReady: SessionWorkbenchOptions['onSidebarReady'];
    private readonly prepareSession?: (sessionId: string) => Promise<boolean>;
    private readonly uiPersistence: SessionWorkbenchOptions['uiPersistence'];
    private sessions!: ProjectSessions;
    private readonly sessionsReady: Promise<ProjectSessions>;
    private readonly backend: ApplicationBackend;
    private readonly boardVisits: BlackboardVisits;
    private readonly roomPages = new Map<string, Pick<RoomPage, 'activate' | 'invalidate' | 'setVisible' | 'destroy' | 'canAutoClose'>>();
    private readonly roomListeners = new Map<string,Set<()=>void>>();
    private readonly roomLists = new Map<string, RoomSummary[]>();
    private readonly roomListPending = new Set<string>();
    private readonly roomListDirty = new Set<string>();
    private roomIndexRevision = 0;
    private remoteTabTitleLoad?: AbortController;
    private readonly roomDirectories = new WeakMap<HTMLElement, string>();
    private readonly initialResource?: string;
    private readonly presentationState?: WorkbenchStatePort;
    private readonly opening?: import('@nestos/app-contracts/services').ConversationWorkbenchView;
    private readonly sources?: WorkbenchSources;
    private initialDraft?: ProjectDraftOpening;
    private initialConversation?: PreparedConversation;
    private initialFailure?: import('@nestos/app-contracts/services').ConversationWorkbenchView['failure'];
    private initialSession?: SessionOpenView;
    private initialData?: import('@nestos/app-contracts/services').SessionEditorInitialData;
    private readonly management: SessionWorkbenchOptions['management'];
    private rootAccess?: Promise<void>;
    /** Folder of each Session opened in this workbench; lets retained tabs skip a manifest read on revisit. */
    private readonly sessionFolders = new Map<string, string>();
    private rootAccessCheckedAt = Number.NEGATIVE_INFINITY;
    private chatConfiguration?: WorkbenchChatControls['configuration'];
    constructor(options: SessionWorkbenchOptions) {
        this.onUnavailableResource=options.onUnavailableResource;
        this.projectDream = options.projectDream;
        this.openProjectDecisions=options.openProjectDecisions;
        this.createLoopFromSession=options.createLoopFromSession;
        this.backend = options.backend;
        this.boardVisits = new BlackboardVisits(this.backend);
        this.management = options.management;
        this.agentOptions = options.agents; this.agentProjects = new AgentProjectPreferences(this.backend);
        this.agentCatalog = lazyResource(() => this.backend.toolboxView(), view => view.dispose());
        this.presentationState = options.workbenchState;
        this.initialResource = options.initialResource; this.opening = options.opening; this.sources = options.sources;
        this.initialFailure = options.opening?.failure;
        this.ownCellsProjects = options.ownCellsProjects;
        this.initialDraft = options.opening?.draft;
        this.initialConversation = options.opening?.native && options.sources?.conversation(options.opening.native);
        this.taskView = new SessionTaskView(this.backend, {
            begin: () => { const version = ++this.contentVersion; return () => !this.closed && version === this.contentVersion; },
            mount: panel => this.tabs.content.replaceChildren(panel),
            open: path => this.openResource(path), report: error => this.report(error),
        });
        this.syncMenu = new ProjectSyncMenu({ service: options.projectSync, setup: options.projectSyncSetup, directory: options.projectSyncDirectory,
            ...(options.projects?.remoteMounts ? {connection: (id: string) => ({...options.projects!.remoteMounts!.connectionDiagnostic(id), offline: options.projects!.remoteMounts!.connectionStatus(id) === 'offline'})} : {}) }, this.dialogs.signal,
            error => this.report(error), async () => { if (!this.closed) { await this.sidebarUI?.refresh(); await this.projectNavigation?.refresh(); } },
            () => { if (!this.closed) this.projectNavigation?.refreshSyncIndicators(); });
        this.sidebar = options.sidebar;
        this.container = options.container;
        this.repository = options.repository;
        this.commandBus = options.commandBus;
        this.files = options.files;
        if (!options.factory && !options.createFactory) throw new Error('Session workspace requires an editor factory');
        if (options.factory) this.factory = options.factory;
        this.createFactory = options.createFactory;
        this.preloadNativeEditor = options.preloadNativeEditor;
        if (this.opening) this.observeVisibilityConnection();
        this.onSelect = (resource, mode) => {
            this.tagDrawer?.setActiveSession(this.tabs.current?.failed ? undefined : initialSessionId(resource));
            options.onSelect(resource, mode);
        };
        this.onBeforeNavigate = options.onBeforeNavigate;
        this.hostContext = options.hostContext; this.digitalTwin = options.digitalTwin;
        this.kernel = options.kernel;
        this.localActivity = new LocalSessionActivityView(this.kernel, () => this.sidebarUI,
            () => this.activityVisible(), id => this.sessionPath(id),
            () => this.scheduleRefresh('kernel:activity-retry', false), options.projects ? () => this.activityNavigationRoots() : undefined);
        this.tutor=options.bindExplanation;this.studyStorage=options.studyStorage;
        this.fileFactory = options.fileFactory;
        this.directoryMounts = options.directoryMounts;
        this.sessionSkills = options.sessionSkills;
        this.manageMemory = options.manageMemory;
        this.manageTwin = options.manageTwin;
        this.flows = options.flows;
        this.projects = options.projects;
        this.onSidebarReady = options.onSidebarReady;
        this.navigationVisible = !options.deferNavigation;
        this.prepareSession = options.prepareSession;
        this.uiPersistence = options.uiPersistence;
        this.sessionsReady = Promise.resolve(options.projects?.sessions ?? this.backend.projectSessions());
        void this.sessionsReady.catch(() => {});
        this.tabs = new WorkbenchTabs(this.container, {
            toggleSidebar: () => this.toggleSidebar(),
            navigation: t('project.workspace'),
            defaultWindow: {id: 'workbench', title: t('project.workspace'), placeholder: false},
            retention: tab => this.retentionGroup(tab),
            canEvict: tab => this.roomPages.get(tab.id)?.canAutoClose() !== false,
            describe: tab => isProjectDreamResource(tab.id) ? this.describeDream(tab.id) : this.describeOpenTab(tab.id),
            canGoUp: tab => tab.id !== '/' && !tab.id.startsWith('@agent/'),
            parent: tab => this.openParentDirectory(tab.id),
            activate: id => this.activateTab(id), dispose: tab => this.disposeTab(tab),
            empty: () => { this.clearEditorFields(); this.showWelcome(); this.onSelect('', 'replace'); },
            error: error => this.report(error), changed: () => this.sidebarLayout?.save(this.tabs.snapshot()),
        }, options.workbenchState?.load()?.tabs, options.windows);
        this.sidebarLayout = new WorkbenchSidebar(this.sidebar, this.tabs.opened, options.workbenchState, undefined,
            this.tabs.windowManagement, this.projects ? 'tags' : undefined);
        this.resourceTags = new ResourceTagStore(this.backend);
        if (this.projects) {
            this.tagDrawer = new TagDrawer({
                store: this.resourceTags,
                projects: async () => {
                    const cached = this.projectNavigation?.registeredProjects();
                    return cached?.length ? cached : await this.projects!.list();
                },
                readPage: this.backend.readWorkbenchTags ? query => this.backend.readWorkbenchTags!(query) : undefined,
                showActiveSessions: this.backend.readRecentProjectSessions && this.backend.readSessionMonitor
                    ? ids => this.showRecentSessions(ids) : undefined,
                recentSessions: this.backend.readRecentProjectSessions
                    ? async ids => (await this.backend.readRecentProjectSessions!(ids)).sessions : undefined,
                listRooms: this.backend.listRooms
                    ? id => this.backend.listRooms!(id) : undefined,
                localStatus: path => this.tagLocalStatus(path),
                showDream: !!this.projectDream,
                open: path => this.openResource(path, {fromSidebar: true}),
                createSuperadminSession: this.management
                    ? () => this.openProjectComposer(folderBrowserPath(SUPERADMIN_PROJECT_PATH)) : undefined,
                chooseProject: action => this.pickTagProject(action),
                files: {
                    readDirectory: async (path, signal) => {
                        if (!this.browser) throw new Error(t('workbench.tags.partial'));
                        return this.browser.readFileDirectory(path, {signal});
                    },
                    createEntry: (path, type) => this.createDirectoryEntryPath(path, type, {openDirectory: false}),
                    upload: (path, files) => this.writeProjectFiles(path, files),
                    openDirectoryTab: path => this.openResource(path, {directory: true, fromSidebar: true}),
                    isProjectOffline: projectId => !!this.projects?.remoteMounts?.projectOffline(projectId),
                },
                createSwarm: !!this.backend.changeRoom,
                canBulkMove: entries => entries.length === 1 && entries[0]!.kind === 'session' && !this.inRoot(entries[0]!.path)
                    && resolveBrowserTarget(entries[0]!.path).kind === 'session' && !!this.familyActions,
                onBulkMove: async entries => {
                    const target = resolveBrowserTarget(entries[0]!.path);
                    if (target.kind === 'session') await this.familyActions?.move(target.sessionId);
                },
                canArchive: entry => this.canArchiveTagEntry(entry),
                onArchive: (entry, archived) => this.archiveTagEntries([entry], archived),
                canBulkArchive: entries => entries.some(entry => this.canArchiveTagEntry(entry)),
                onBulkArchive: (entries, archived) => this.archiveTagEntries(entries, archived),
                canBulkDelete: entries => entries.some(entry => entry.kind === 'session' && resolveBrowserTarget(entry.path).kind === 'session'),
                onBulkDelete: entries => this.confirmRemoveSessions(entries.filter(entry => entry.kind === 'session').map(entry => entry.path), true),
                report: error => this.report(error),
            });
            this.tagDrawer.setVisible(this.navigationVisible);
            this.sidebarLayout.addDrawer('tags', t('workbench.tags.tab'), this.tagDrawer.element,
                collapsed => this.tagDrawer?.setExpanded(!collapsed), {before: 'navigation'});
        }
        if (options.agents && this.projects) {
            this.agentDrawer = new AgentDrawer({backend: this.backend, resourceId: options.agents.resourceId,
                usage: options.agents.usage, rename: options.agents.rename, remove: options.agents.remove, navigate: request => this.hostContext?.navigate(request) ?? Promise.resolve(),
                edit: id => this.hostContext?.navigate({target: 'chat', resourceId: '@agent/' + encodeURIComponent(id)}) ?? this.openAgentSettings(id),
                filter: ids => this.agentProjectId ? this.filterProjectAgents(this.agentProjectId, ids) : Promise.resolve(ids),
                projectId: () => this.agentProjectId,
                manage: async () => {this.projectNavigation?.selectScope('/');},
                start: id => this.startAgentDraft(id)});
            this.agentDrawer.setVisible(this.navigationVisible);
            this.sidebarLayout.addDrawer('agents', t('toolbox.agents'), this.agentDrawer.element,
                collapsed => this.agentDrawer?.setExpanded(!collapsed));
            if (this.initialResource?.startsWith('@agent/')) this.sidebarLayout.selectView('agents');
        }
        this.sidebarLayout.setViewChanged(kind => this.syncSidebarView(kind));
    }
    private retentionGroup(tab: WorkbenchTab<RetainedEditor>): 'file' | 'conversation' | undefined {
        const room = roomRoute(tab.id);
        if (room) return room.roomId || room.chainId ? 'conversation' : undefined;
        if (tab.value?.draft || tab.id.startsWith('@') || tab.id.startsWith('draft:') || tab.id === 'workbench') return;
        if (tab.conversationId) return 'conversation';
        let target: ReturnType<typeof resolveBrowserTarget>;
        try {target = resolveBrowserTarget(tab.id.startsWith('/') ? tab.id : '/' + tab.id);}
        catch {return;}
        if (target.kind === 'session' || target.kind === 'remote' && target.nativeSessionId) return 'conversation';
        if (tab.defaultLabel && (target.kind === 'project-files' || target.kind === 'files')) return 'file';
    }
    private syncSidebarView(kind: string): void {
        const operationId = randomUUID(), started = performance.now();
        const details = {operation: 'sidebar.view.select', operationId, stage: 'navigation.sync', view: kind};
        sidebarLog.info('sidebar.view.started', details);
        void this.syncNavigationVisibility().then(() => {
            sidebarLog.info('sidebar.view.completed', {...details, outcome: 'success', durationMs: Math.round(performance.now() - started)});
        }).catch(error => {
            sidebarLog.error('sidebar.view.failed', {...details, outcome: 'failure', code: 'SIDEBAR_NAVIGATION_SYNC_FAILED',
                errorType: error instanceof Error ? error.name : typeof error, durationMs: Math.round(performance.now() - started)});
            this.report(error);
        });
    }
    private get resourceNavigationVisible(): boolean {
        return this.navigationVisible && this.sidebarLayout.activeView === 'navigation';
    }
    private isTransferFile(path: string): boolean {
        if (!path.startsWith('/') || isFlowPath(path)) return false;
        const target = resolveBrowserTarget(path);
        return (target.kind === 'files' && target.path !== '/') || (target.kind === 'project-files' && target.path !== WORKSPACE_PATH);
    }

    private configureChatFactory(chat?: WorkbenchChatControls): void {
        const createFactory = this.createFactory;
        if (!createFactory) return;
        if (chat) { this.factory = createFactory(this.sources?.chat(chat) ?? chat); return; }
        const nativeFactory = createFactory();
        let localFactory: Promise<EditorFactory> | undefined;
        this.factory = async (...args) => {
            if ('conversation' in args[1] && args[1].conversation) return nativeFactory(...args);
            const ready = await (localFactory ??= this.opening!.prepareChat().then(controls => {
                this.sessionSkills ??= controls.sessionSkills;
                return createFactory(this.sources?.chat(controls) ?? controls);
            }).catch(error => { localFactory = undefined; throw error; }));
            return ready(...args);
        };
    }

    async start(): Promise<void> {
        this.sessions ??= await this.sessionsReady;
        if (this.uiPersistence?.load?.()?.isSidebarCollapsed) this.sidebar.classList.add('is-collapsed');
        const view = this.opening?.workbench ?? await this.backend.workbenchView({ displayedFilesPolicy: 'gitignore', chatControls: !!this.createFactory,
            initialNavigation: this.resourceNavigationVisible, initialSessionId: initialSessionId(this.initialResource) });
        this.initialSession = view.initialSession;
        const initialCaps = view.initialSession?.managementCapabilities;
        if (this.management && initialCaps?.canView) {
            this.management.canOperate = initialCaps.canOperate;
            this.management.isAdmin = initialCaps.isAdmin;
            this.rootAccessCheckedAt = performance.now();
        }
        this.initialData = view.initialData;
        this.chatConfiguration = view.chat?.configuration;
        this.configureChatFactory(view.chat);
        this.sessionSkills ??= view.chat?.sessionSkills;
        this.remoteStatus = new RemoteSessionStatusView(harnessObservation, this.projects, () => this.sidebarUI?.refreshList(),
            (id, icon, tooltip) => this.tabs.setStatus(id, icon, tooltip),
            (id, title) => {if (!this.tabs.get(id)?.value?.editor) this.tabs.title(id, title);}, this.opening ? undefined : view.connections,
            id => this.waiting.has(id) ? t('project.waitingInput') : undefined);
        this.browser = view.browser;
        this.lifecycle = view.lifecycle;
        this.search = view.search;
        this.navigationFiles = createFileSystemView({ viewId: 'session-navigation:admin', mounts: [
            { mountId: 'sessions', at: '/', fs: this.sources?.files(this.browser.fs) ?? this.browser.fs, access: 'rw' },
            ...(this.flows && !this.projects ? [{ mountId: 'flows', at: '/@flows', fs: this.flows.fs, access: 'rw' as const }] : []),
        ] });
        this.directorySeeds = directorySnapshot(this.navigationFiles);
        this.navigationFiles = this.directorySeeds.files as FileSystemView;
        if (view.directory) this.directorySeeds.seed([{...view.directory, path: '/', revision: this.navigationFiles.revision}]);
        const tree = document.createElement('div'); tree.className = 'project-workbench__tree';
        if (this.projects) {
            tree.classList.add('project-workbench__tree--projects');
            this.searchPanel = new ProjectSearchPanel(view.search!, (row, query) => this.openSearchMatch(row, query), folder => this.openResource(remoteSessionPath(folder)), {
                changed: () => this.navigationFilters.update(this.searchPanel?.filterChips() ?? []),
            });
            this.navigationFilters.content.append(this.searchPanel.controls);
            this.sidebarLayout.navigation.append(this.searchPanel.element);
        }
        this.sidebarLayout.navigation.append(tree);
        this.agentFilterBar.className = 'workbench-agent-filter'; this.agentFilterBar.hidden = true;
        this.sidebarLayout.navigation.prepend(this.agentFilterBar);
        if (this.projects) this.installProjectNavigation();
        const searchTrailing = this.buildSearchTrailing();
        this.sidebarUI = createVFSUI({ sessionListContainer: tree, title: this.projects ? t('project.workspace') : '会话', scopeId: SESSION_BROWSER_SCOPE,
            directoryPreview: node => projectNavigationPreview(node, path => this.openResource(path, {directory: true, fromSidebar: true}),
                async (path, limit) => (await this.browser!.readFileDirectory(path, {limit})).nodes),
            navigationChildren: node => (node.children ?? [])
                .filter(child => child.metadata.custom.navigationTransparent === true || this.projectNavigation?.showsFilesRoot(child.id))
                .map(child => child.id),
            persistence: presentationPersistence(this.uiPersistence), onError: error => this.report(error),
            listItems: items => {
                this.remoteStatus.project(this.projectNavigation?.currentProject()?.project.id);
                this.searchPanel?.project(this.projectNavigation?.currentProject()?.path);
                this.searchPanel?.setQuery(this.sidebarUI?.getSnapshot().query ?? '', query => this.sidebarUI?.setQuery(query));
                const selected = this.projectNavigation?.currentProject();
                this.searchPanel?.sessionSources(selected && this.projects ? remoteSessionSources(this.projects, selected, this.projectNavigation!.registeredProjects()) : []);
                const rows = this.projectNavigation?.navigationItems(items, this.sidebarUI?.getSnapshot().query) ?? items;
                return this.remoteStatus.items(rows, this.projectNavigation?.sessionStatusFilter());
            },
            titleHeader: this.projectNavigation?.header, toolbarContainer: this.projectNavigation?.toolbarContainer,
            toolbarOptions: this.projectNavigation?.options.navigationToolbarOptions,
            navigationHeader: {layout: 'inline', searchTrailing,
                belowSearch: this.projectNavigation?.searchControls,
                summary: this.navigationFilters.summary, results: this.searchPanel?.element, menu: this.projectNavigation?.overflow},
            rowCreation: { visible: node => node.id.startsWith('/') && !isFlowPath(node.id) && ['project-files', 'files'].includes(resolveBrowserTarget(node.id).kind),
                run: (node, type) => this.createDirectoryEntry(node.id, type) },
            transferPolicy: {
                targets: this.projects ? (ids, _mode, parent) => projectTransferTargets(this.projects!, this.navigationFiles!, ids, parent) : undefined,
                source: (node, mode) => node.id.startsWith('/') && !node.metadata.custom.remoteProject && (mode === 'move' || this.isTransferFile(node.id)),
                destination: (node, ids) => {
                    if (!node?.id.startsWith('/') || ids.some(id => !id.startsWith('/'))) return false;
                    const fileSources = ids.every(id => this.isTransferFile(id));
                    const target = resolveBrowserTarget(node.id);
                    return fileSources ? ['files', 'project-files'].includes(target.kind) : target.kind === 'folder';
                },
            },
            transferItems: async (mode, ids, destination) => {
                try {
                    if (ids.every(id => this.isTransferFile(id))) await this.browser!.transferItems(mode, ids, destination ?? '/');
                    else if (mode === 'move') await this.navigationFiles!.driver.move(ids.map(conversationResourcePath), destination);
                    else throw new Error('Only files and file directories can be copied');
                } finally {
                    const tabs = this.tabs.values();
                    const refreshed = await Promise.allSettled(tabs.map(tab => refreshDirectoryList(tab.panel)));
                    refreshed.forEach((result, index) => {
                        if (result.status !== 'rejected') return;
                        console.error('[Project transfer]', { stage: 'refresh-view', mode, sources: ids, destination,
                            tabId: tabs[index]?.id, cause: describeCauseChain(result.reason), error: result.reason });
                        this.report(result.reason);
                    });
                }
            },
            toolbar: 'full', hideGitignored: false,
            searchPlaceholder: t(this.projects ? 'project.searchContents' : 'project.search'), showFileExtensions: true,
            readOnly: false, activateDirectories: true, autoSelectFirst: !this.projects, defaultUiSettings: { sortBy: 'lastModified' },
            sort: {by: 'lastModified', direction: 'desc'},
            compareItems: compareSessionEntries,
            restoreExpandedDirectory: isExpandableDirectory,
            deferExpansion: true,
            exportDirectories: true,
            exportItem: item => this.exportSessionItem(item),
            favoriteAction: this.projects ? projectFavoriteAction(this.projects, this.repository) : undefined,
            onQuickDelete: async item => {
                const target = resolveBrowserTarget(item.id);
                if (target.kind !== 'session') return;
                await this.confirmRemoveSessions([item.id], false, false);
            },
            fileCreation: { label: '会话', title: formatDefaultFileTitle(), resolveParent: sessionCreationParent },
            contextMenu: {
                mapItem: item => projectItems([item])[0] ?? item,
                selectionBarActions: sessionSelectionBarActions,
                bulkItems: (items, defaults) => {
                    const bulkTags = this.bulkTagMenuItems(items);
                    if (items.some(item => !item.id.startsWith('/'))) return bulkTags;
                    const archived = archivedSessionMenu(items, defaults, {
                        writableLocal: path => !this.inRoot(path) || Boolean(this.management?.canOperate),
                        restore: selection => this.restoreArchivedSessions(selection),
                        deleteLocal: Boolean(this.lifecycle.requestSessionDeletion && this.lifecycle.requestSessionDeletions),
                        deleteRemote: Boolean(this.backend.requestArchivedNativeDeletion),
                        remove: selection => this.deleteArchivedSessions(selection),
                    });
                    if (archived) return archived;
                    const stripVfsTags = (list: MenuItem<VFSNodeUI>[]) =>
                        list.filter(entry => !('id' in entry) || entry.id !== 'bulk-edit-tags');
                    const remote = remoteRemovalItems(items);
                    if (remote) {
                        const canArchive = canArchiveRemoteSessions(remote);
                        const canDelete = canRemoveRemoteSessions(remote);
                        return this.orderBulkMenuItems([
                            ...bulkTags,
                            ...defaults.filter(entry => !('id' in entry) || !['bulk-delete', 'bulk-move', 'bulk-copy', 'bulk-edit-tags'].includes(entry.id)),
                            ...(canArchive ? [{id: 'bulk-archive', label: t('harness.bulkArchive'), onClick: () => this.archiveRemoteSessions(remote)}] : []),
                            ...(canDelete ? [{id: 'bulk-delete', label: t('harness.delete'), onClick: () => this.removeRemoteSessions(remote)}] : []),
                        ]);
                    }
                    const base = this.localSessionBulkMenu(items, bulkTags.length ? stripVfsTags(defaults) : defaults);
                    return this.orderBulkMenuItems([
                        ...bulkTags,
                        ...(items.some(item => item.metadata.custom.remoteProject)
                            ? base.filter(entry => !('id' in entry) || !['bulk-delete', 'bulk-move', 'bulk-copy'].includes(entry.id)) : base),
                    ]);
                },
                items: projectIconMenu(withAssistantShortcut((item, defaults) => {
                    if (isProjectDreamResource(item.id) || roomRoute(item.id)) return this.tagMenuItems(item);
                    if (item.id === '/' && this.projects) return [
                        ...this.recentSessionMenu(), {id: 'create-project', label: t('project.create'), onClick: () => this.createProject('/')},
                    ];
                    if (isFlowPath(item.id)) return this.flows?.menu.items?.(item,
                        item.id === '/@flows' ? [] : defaults.filter(entry => 'id' in entry && entry.id === 'delete')) ?? [];
                    const target = resolveBrowserTarget(item.id);
                    if (target.kind === 'project-draft' && this.projects) return [{id: 'reset-project-draft', label: t('project.resetDraft'),
                        onClick: () => {void this.resetProjectDraft(target.folder).catch(error => this.report(error));}}];
                    const twin = this.digitalTwin && this.projects && (['session', 'project-files'].includes(target.kind) || (target.kind === 'remote' && target.nativeSessionId) || (target.kind === 'folder' && item.metadata.custom.projectId))
                        ? twinSourceMenu(this.digitalTwin, () => projectTwinTarget(this.projects!, item),
                            async () => { await this.hostContext?.navigate({ target: 'twin', resourceId: '/sources' }); }, this.dialogs.signal) : [];
                    defaults = [...defaults, ...twin];
                    if (target.kind === 'remote') {
                        const parent = item.metadata.custom.remoteParentSessionId;
                        return target.nativeSessionId && this.projects ? [
                            ...this.tagMenuItems(item),
                            ...twin, ...this.nativeSessionActions(item.id, target, item.metadata.title, item.metadata.custom.nativeManagement),
                            ...defaults.filter(entry => 'id' in entry && ['export', 'favorite'].includes(entry.id)),
                            {id: 'native-export', label: t('harness.export'), onClick: () => { void this.exportSessionItem({path: item.id, type: 'file'})
                                .then(async result => { if (result && !this.closed) (await import('../files/archive-transfer')).downloadArchive(result.content, result.name); }).catch(error => this.report(error)); }},
                            {id: 'native-family', label: t('harness.family'), onClick: () => { void import('./remote-session-family').then(({showRemoteSessionFamily}) => showRemoteSessionFamily(this.backend.conversationBranches, target, this.dialogs.signal, path => this.openResource(path))).catch(error => this.report(error)); }},
                            ...(typeof parent === 'string' && parent ? [{id: 'native-parent', label: t('harness.parent'), onClick: () => { void this.openResource(remoteSessionPath(target.folder, target.profileId, parent)).catch(error => this.report(error)); }}] : []),
                        ] : [];
                    }
                    if (target.kind === 'favorite' || target.kind === 'favorites') return [];
                    if ((target.kind === 'project-files' || target.kind === 'files') && item.type === 'file') defaults = [...this.tagMenuItems(item), ...defaults.filter(entry => !('id' in entry) || entry.id !== 'edit-tags'), {id: 'download-file', label: t('project.downloadFile'), onClick: () => this.downloadProjectFile(item.id).catch(error => this.report(error))}];
                    if ((target.kind === 'project-files' || target.kind === 'files') && item.type === 'directory') {
                        const entries = ['file', 'directory'].map(type => ({
                            disabled: item.metadata.custom._readOnly === true || item.metadata.custom._disabled === true,
                            id: type === 'file' ? 'create-file' : 'create-folder', label: t(type === 'file' ? 'project.createFile' : 'project.createFolder'),
                            onClick: () => this.createDirectoryEntry(item.id, type as 'file' | 'directory'),
                        }));
                        return [...this.tagMenuItems(item), ...(target.kind === 'project-files' && target.path === WORKSPACE_PATH ? twin : defaults.filter(entry => !('id' in entry) || !['create-in-folder-session', 'create-in-folder-folder', 'edit-tags'].includes(entry.id))), ...entries,
                            ...uploadMenuItems(directoryUpload(path=>this.uploadProjectFiles(path)),item,false)];
                    }
                    if (this.projects && item.metadata?.custom?.projectId)
                        return [...this.recentSessionMenu(), ...this.projectEntryMenu(item, defaults)];
                    if (target.kind === 'folder' && item.metadata.custom.navigationTransparent === true)
                        return defaults.filter(entry => !('id' in entry) || !['delete', 'rename'].includes(entry.id));
                    if (target.kind === 'task') {
                        return [{ id: 'reset-task', label: '强制复位任务（停止执行，保留记录）',
                            onClick: () => { void this.resetTask(item.id).catch(error => this.report(error)); } }];
                    }
                    // Closing stops the run but keeps the Session history, so it is offered
                    // next to (not instead of) the destructive delete.
                    if (target.kind === 'session') {
                        if (this.management && this.inRoot(item.id)) return [...this.tagMenuItems(item), ...this.managementSessionMenu(target.sessionId, item.metadata.title, defaults)];
                        return [...this.tagMenuItems(item), ...defaults.filter(entry => !this.familyActions || !('id' in entry) || !['delete', 'create-in-folder-session', 'create-in-folder-folder'].includes(entry.id)),
                            ...(this.familyActions ? this.familyMenu(target.sessionId, item.id) : []),
                            { id: 'session-tasks', label: t('project.sessionTasks'), onClick: () => { void this.openResource(item.id + '/tasks').catch(error => this.report(error)); } },
                            { id: 'session-files', label: t('project.sessionFiles'), onClick: () => { void this.openResource(item.id + '/files').catch(error => this.report(error)); } },
                            { id: 'rerun-session', label: t('session.rerun.title'),
                            onClick: () => { void this.rerunSession(target.sessionId).catch(error => this.report(error)); } }, { id: 'close-session', label: t('session.close.action'),
                            onClick: () => { void this.closeSession(target.sessionId).catch(error => this.report(error)); } }];
                    }
                    return defaults;
                }, projectAssistantShortcut)),
            },
        }, this.navigationFiles) as VFSUIShell;
        this.subscriptions.add(this.sidebarUI.on('resourceActivated', ({item}) => {
            if (!item || this.sidebarStarting) return;
            void this.openResource(item.id, {directory: item.type === 'directory', preserveProject: !item.metadata.custom.projectId, fromSidebar: true}).catch(error => this.report(error));
        }), this.sidebarUI.on('sidebarStateChanged', ({ isCollapsed }) => this.sidebar.classList.toggle('is-collapsed', isCollapsed)),
        this.repository.subscribe(change => {
            if (change?.kind === 'ui-state') return;
            this.tagDrawer?.markStaleWhenHidden();
            const activeId = workbenchSessionId(this.active);
            const activeChange = change?.kind === 'session' && change.sessionId === activeId;
            this.scheduleRefresh(activeChange ? 'repository:active-session' : 'repository', true,
                activeChange ? 500 : this.activityDelay(activeId) ?? 500);
        }),
        this.files.subscribe(() => this.scheduleRefresh('files')),
        ...(this.projects ? [this.projects.favorites.subscribe(() => this.scheduleRefresh('favorites'))] : []),
        // Task commits also emit Session-scoped structural notifications without a
        // taskId. Repository/file events own directory membership invalidation.
        this.kernel.onChanged(event => {
            this.noteKernelChange(event.reason);
            if (event.reason === 'content' || event.sharedOnly) return;
            this.localActivity.invalidate(event.sessionId, event.taskId);
            this.scheduleRefresh('kernel:activity', false, event.taskId ? undefined : this.activityDelay(event.sessionId));
        }));
        const resumeRefresh = () => {
            if (document.visibilityState === 'hidden') this.viewRefresh.pause();
            else if (this.viewRefresh.dirty) void this.viewRefresh.flush();
        };
        document.addEventListener('visibilitychange', resumeRefresh);
        this.subscriptions.add(() => document.removeEventListener('visibilitychange', resumeRefresh));
        if (this.projects) this.subscriptions.add(this.projects.drafts.onPromoted(event => {
            void this.promoteDraftTab(event).catch(error => this.report(error));
        }));
        this.startNavigation = async () => {
            const prepared=await this.prepareResourceNavigation();
            if(this.closed)return;
            await traceBoot('sessionWorkbench.sidebar', () => this.sidebarUI!.start());
            if (this.closed) return;
            await this.projectNavigation?.refresh(prepared??view.navigation);
            if (this.onSidebarReady?.()) await afterSidebarPaint();
            if (this.closed) return;
            this.sidebarStarting = false; this.navigationReady = true; this.navigationReadAt = performance.now();
            return prepared;
        };
        if (this.projects?.remoteMounts) this.subscriptions.add(
            this.projects.remoteMounts.onChange(change => {
                this.tagDrawer?.invalidateFiles(change?.projectId);
                this.updateRemoteAvailability();
                if(change?.kind==='status'){
                    if (!this.visible) this.remoteAvailabilityDirty = true;
                    this.projectNavigation?.refreshAvailability();
                    return;
                }
                this.tagDrawer?.markStaleWhenHidden();
                this.scheduleRefresh('remote-configuration');
            }));
        if (!this.active) {
            if (this.projects) this.showWelcome();
            else this.message('选择一个会话，或新建会话');
        }
        await this.sources?.start();
        this.remoteStatus.setNavigationVisible(this.resourceNavigationVisible);
        if (this.navigationVisible) await this.setNavigationVisible(true);
        else this.sidebarUI.setVisible?.(false);
        this.refreshRemoteTabTitles();
    }
    private refreshRemoteTabTitles(): void {
        const browser = this.browser, read = browser?.readRemoteSessionTitles;
        if (!read || !this.visible || this.closed || this.remoteTabTitleLoad) return;
        const load = this.remoteTabTitleLoad = new AbortController();
        void restoreRemoteTabTitles(this.tabs.values(), read.bind(browser), (tab, prior, title) => {
            if (this.tabs.get(tab.id) === tab && tab.title === prior) this.tabs.title(tab.id, title);
        }, load.signal, id => this.sidebarUI?.getNode(id)?.metadata.title).catch(error => {
            if (!load.signal.aborted) this.report(error);
        }).finally(() => {if (this.remoteTabTitleLoad === load) this.remoteTabTitleLoad = undefined;});
    }
    private pauseRemoteTabTitles(): void {
        this.remoteTabTitleLoad?.abort();
        this.remoteTabTitleLoad = undefined;
    }
    expandNavigation(entry = false): void {
        if (entry && this.tagDrawer) this.sidebarLayout.selectView('tags');
        this.sidebarUI?.setSidebarCollapsed(false);
    }
    async setNavigationVisible(visible: boolean): Promise<void> {
        if (this.closed) return;
        this.navigationVisible = visible;
        this.tagDrawer?.setVisible(visible && this.visible);
        this.agentDrawer?.setVisible(visible && this.visible);
        await this.syncNavigationVisibility();
    }
    private buildSearchTrailing(): HTMLElement | undefined {
        const items: HTMLElement[] = [];
        if (this.searchPanel) items.push(this.navigationFilters.trigger);
        if (this.projectNavigation?.recentButton) items.push(this.projectNavigation.recentButton);
        if (!items.length) return undefined;
        if (items.length === 1) return items[0];
        const group = document.createElement('span');
        group.className = 'workbench-project-search-trailing';
        group.append(...items);
        return group;
    }
    private tagLocalStatus(path: string): {attention?: 'attention' | 'failed' | 'running' | 'idle'; statusText?: string} | undefined {
        const node = this.sidebarUI?.getNode(path);
        const status = localSessionStatus(node?.metadata.custom.sessionActivity);
        if (!status) return undefined;
        const attention = status.attention ? 'attention' : status.kind === 'failed' ? 'failed'
            : status.kind === 'running' ? 'running' : 'idle';
        return {attention, statusText: status.text || undefined};
    }
    private orderBulkMenuItems(items: MenuItem<VFSNodeUI>[]): MenuItem<VFSNodeUI>[] {
        const rank = (entry: MenuItem<VFSNodeUI>): number => {
            if (!('id' in entry)) return 50;
            if (entry.id === 'bulk-edit-tags') return 0;
            if (entry.id === 'bulk-move') return 1;
            if (entry.id === 'bulk-copy') return 2;
            if (entry.id === 'bulk-archive') return 3;
            if (entry.id === 'bulk-delete') return 4;
            return 10;
        };
        return [...items].sort((a, b) => rank(a) - rank(b));
    }
    private bulkTagMenuItems(items: readonly VFSNodeUI[]): MenuItem<VFSNodeUI>[] {
        if (!items.length) return [];
        const keys: string[] = [];
        const metas: import('./resource-tags').ResourceTagMeta[] = [];
        const systemTags = new Set<string>();
        for (const item of items) {
            const owner = this.projectForResource(item.id);
            const ref = resourceTagKey(item.id, {nodeType: item.type, projectId: owner?.project.id});
            if (!ref) return [];
            keys.push(ref.key);
            metas.push({
                key: ref.key, projectId: owner?.project.id, kind: ref.kind,
                path: item.id, title: item.metadata.title,
                ...(ref.relativePath ? {relativePath: ref.relativePath} : {}),
            });
            const projectName = owner?.displayName ?? owner?.name;
            if (projectName) systemTags.add(`#${projectName}`);
        }
        return [{
            id: 'bulk-edit-tags',
            label: t('workbench.tags.bulkAction'),
            onClick: () => {
                void import('./tag-editor-dialog').then(({openBulkResourceTagEditor}) => openBulkResourceTagEditor({
                    store: this.resourceTags,
                    resourceKeys: keys,
                    metas,
                    systemTags: [...systemTags],
                    onError: error => this.report(error),
                })).catch(error => this.report(error));
            },
        }];
    }
    private tagMenuItems(item: VFSNodeUI): MenuItem<VFSNodeUI>[] {
        const owner = this.projectForResource(item.id);
        const ref = resourceTagKey(item.id, {nodeType: item.type, projectId: owner?.project.id});
        if (!ref) return [];
        const projectName = owner?.displayName ?? owner?.name;
        return [{
            id: 'edit-tags',
            label: t('workbench.tags.edit'),
            onClick: () => {
                void import('./tag-editor-dialog').then(({openResourceTagEditor}) => openResourceTagEditor({
                    store: this.resourceTags,
                    resourceKey: ref.key,
                    resourceTitle: item.metadata.title,
                    meta: {
                        key: ref.key, projectId: owner?.project.id, kind: ref.kind,
                        path: item.id, title: item.metadata.title,
                        ...(ref.relativePath ? {relativePath: ref.relativePath} : {}),
                    },
                    systemTags: projectName ? [`#${projectName}`] : undefined,
                    onError: error => this.report(error),
                })).catch(error => this.report(error));
            },
        }];
    }
    private projectForResource(path: string): ProjectFolder | undefined {
        const projects = this.projectNavigation?.registeredProjects() ?? [];
        if (isProjectDreamResource(path)) {
            const id = projectIdFromDreamResource(path);
            return projects.find(project => project.project.id === id);
        }
        const room = roomRoute(path);
        if (room) return projects.find(project => project.project.id === room.projectId);
        return this.projectNavigation?.currentProject();
    }
    private async syncNavigationVisibility(): Promise<void> {
        const visible = this.resourceNavigationVisible && this.visible;
        this.syncFavoritesVisibility();
        this.sidebarUI?.setVisible?.(visible);
        this.remoteStatus?.setNavigationVisible(visible);
        if (!visible || this.closed) {
            this.sidebarLayout.navigation.inert = false; this.projectNavigation?.cancelPending(); this.searchPanel?.cancel(); return;
        }
        const finish = this.uiPersistence?.begin?.();
        try {
        let prepared: ProjectNavigationView | undefined;
        if (!this.navigationReady && this.startNavigation) {
            this.navigationTask ??= this.startNavigation().catch(error => { this.navigationTask = undefined; throw error; });
            prepared = await this.navigationTask;
        }
        if (this.closed || !this.resourceNavigationVisible || !this.visible) return;
        const project = this.projectNavigation?.currentProject();
        if (project && this.roomListDirty.has(project.project.id)) this.refreshRoomList(project.project.id);
        if (project && this.sidebarUI?.getNode(folderBrowserPath(project.path))?.children === undefined) {
            await this.refreshResourceNavigation(['visibility']);
            if (this.closed || !this.resourceNavigationVisible || !this.visible) return;
        }
        const pending = this.pendingNavigation;
        if (pending) this.scheduleNavigation(pending.path, pending.options, pending.select, prepared?.path === pending.path ? prepared : undefined);
        else {
            if (performance.now() - this.navigationReadAt >= 15000) this.navigationDirty = true;
            if (this.navigationDirty || this.viewRefresh.dirty) await this.refresh();
        }
        await this.fileNavigation;
        await this.localActivity.refresh();
        this.refreshWaiting();
        } finally {finish?.();}
    }
    /**
     * Stop a running Session and keep every record. Deletion is a separate action; this
     * only cancels the in-flight run and waits until the external stop is confirmed.
     */
    private async rerunSession(sessionId: string): Promise<void> {
        await this.openResource(sessionId);
        if (this.closed || this.active !== sessionId) return;
        const rerun = this.editor?.commands?.rerunSession;
        if (!rerun) throw new Error(t('session.rerun.unavailable'));
        await rerun();
    }

    private async closeSession(sessionId: string): Promise<void> {
        if (this.closed) return;
        await this.lifecycle.closeSession(sessionId);
        this.scheduleRefresh('session-close');
    }
    private async resetTask(path: string): Promise<void> {
        const target = resolveBrowserTarget(path);
        if (this.closed || target.kind !== 'task') return;
        const key = `${target.sessionId}/${target.taskId}`;
        if (this.resettingTasks.has(key)) return;
        this.resettingTasks.add(key);
        try {
            // Kernel cancellation fences execution, cancels pending interactions and
            // propagates to children. Never rewrite checkpoints or erase DAG/history.
            await this.kernel.cancel(target.sessionId, target.taskId, '用户强制复位任务：停止执行，保留历史与 DAG');
            const task = await this.kernel.task(target.sessionId, target.taskId);
            if (Object.values(task.effects).some(effect => effect.cleanupPending)) {
                throw new Error('任务已停止调度，但运行资源仍待清理；执行记录已保留');
            }
            this.scheduleRefresh('task-reset');
        } finally {
            this.resettingTasks.delete(key);
        }
    }
    /** Diagnostic counter — enabled with localStorage['vfs:debug']='1'. */
    private noteKernelChange(reason: string): void {
        if (!debugEnabled()) return;
        this.kernelChanges[reason] = (this.kernelChanges[reason] ?? 0) + 1;
    }
    /**
     * Coalesce a burst of structural changes (Task created → started → finished)
     * into one sidebar re-render. Content changes never reach here.
     */
    private updateRemoteAvailability(): void {
        if (!this.visible || this.closed) return;
        const path = this.active;
        void this.applyRemoteAvailability(path).catch(error => this.report(error));
    }
    private recoveringRemoteFile = false;
    private async applyRemoteAvailability(path: string | null): Promise<void> {
        if (!this.projects?.remoteMounts) return;
        const target = path && !path.startsWith('draft:') && !path.startsWith('@agent/') && !isProjectDreamResource(path) && !roomRoute(path)
            ? resolveBrowserTarget(parseSessionRoute(path).path) : undefined;
        const folder = target?.kind === 'project-files' ? target.folder : target?.kind === 'files'
            ? (await this.repository.getManifest(target.sessionId)).folder : undefined;
        const project = folder ? await this.projectForOpen(folder) : undefined;
        if (this.closed || path !== this.active) return;
        const wasOffline = this.tabs.content.classList.contains('project-workbench--offline');
        const mounts = project && this.projects.remoteMounts.list(project.project.id);
        const offline = !!project && (this.projects.remoteMounts.projectOffline(project.project.id)
            || wasOffline && !!mounts?.some(mount => this.projects!.remoteMounts!.status(mount.mountId) === 'checking'));
        const blocked = offline && !(this.tabs.current?.failed && !this.editor && !this.previewCleanup);
        this.setRemoteFileAvailability(offline, blocked);
        if (!offline && mounts?.length && mounts.every(mount => this.projects!.remoteMounts!.status(mount.mountId) === 'online')
            && this.tabs.current?.failed && this.tabs.content.querySelector('.mm-placeholder[role="alert"]') && !this.recoveringRemoteFile && path) {
            this.recoveringRemoteFile = true;
            try {await this.openResource(path, {reload: true});} finally {this.recoveringRemoteFile = false;}
        } else if (wasOffline && !offline && !this.editor && !this.previewCleanup && !this.tabs.current?.failed) {
            await refreshDirectoryList(this.tabs.content);
        }
    }

    private async showProjectStatus(projectId: string, container?: HTMLElement, signal = this.dialogs.signal): Promise<void> {
        const {showDiagnostics} = await import('../diagnostics/dialog');
        return showDiagnostics({diagnostics: this.backend.diagnostics, remote: this.projects?.remoteMounts,
            projectId, container, title: t('diagnostics.projectStatus'), signal, refreshBinding: () => this.refreshProjectBinding(projectId), remount: () => this.remountProjectDialog(projectId),
            configureConnection: async id => {await this.hostContext?.navigate({target: 'toolbox', resourceId: id?'/cells/'+encodeURIComponent(id):'/cells/manage'});}});
    }
    private projectHarnessMenu(id: string) {
        const remote=this.projects?.remoteMounts;
        const mount=remote?.list(id).find(mount => mount.at==='/');
        if (!mount?.connectionId || !remote?.connections().find(connection => connection.id === mount.connectionId)?.projects) return [];
        return [{id:'project-harness',label:t('harness.openProject'),onClick:async () => {
            const [{showHarnessControl}, project] = await Promise.all([import('../harness/control'), this.projects!.get(id)]);
            await showHarnessControl(await remote.projectHarness(id),project.displayName ?? project.name,this.dialogs.signal);
        }}];
    }
    private projectStudy(){
        return this.studyLibrary??=import('./project-study').then(({ProjectStudy})=>new ProjectStudy({
            bindExplanation:this.tutor,storage:this.studyStorage!,files:this.backend.projectFiles,projects:this.projects!,signal:this.dialogs.signal,
            create:async(parentPath,name,content)=>{
                const node=await this.navigationFiles!.driver.createFile({parentPath,name,content});
                this.refreshCreatedFileDirectory(parentPath,randomUUID());
                return node.path;
            },
            open:async path=>{await this.openResource(path);},
            edit:async(path,cardId)=>{
                await this.openResource(path);
                if(this.active!==path||this.closed)return;
                const editor=this.editor;
                await editor?.switchToMode('edit');
                await editor?.navigateTo({elementId:'question:'+cardId});
                editor?.focus();
            },
        }));
    }
    private projectEntryMenu(item: VFSNodeUI, defaults: MenuItem<VFSNodeUI>[]): MenuItem<VFSNodeUI>[] {
        const id = String(item.metadata.custom.projectId), remote = !!item.metadata.custom.remoteProject;
        const diagnosticAccess=remote&&this.backend.projectDiagnosticAccess
            ?diagnosticAccessForProject(this.backend.projectDiagnosticAccess,this.projects?.remoteMounts?.list(id)??[]):undefined;
        const hidden = ['create-in-folder-session', 'create-in-folder-folder', ...(item.metadata.custom.protectedProject ? ['delete', 'moveTo'] : []), ...(id === SUPERADMIN_PROJECT_ID ? ['rename', 'copyTo', 'duplicate'] : []), ...(remote ? ['delete', 'moveTo', 'copyTo', 'duplicate'] : [])];
        const entries: MenuItem<VFSNodeUI>[] = [{id: 'create-session', label: t('project.createSession'), disabled: !!this.projects && !!sessionCreationReason(this.projects, id), onClick: () => this.openProjectComposer(item.id)},
            ...(this.studyStorage?[{id:'project-study',label:t('editor.study'),onClick:async()=>{
                try{await this.editor?.flushPendingSave?.();await (await this.projectStudy()).show(id);}
                catch(error){this.report(error);}
            }}]:[]),
            {id:'project-settings',label:t('project.settings'),onClick:() => this.projectSettingsDialog(id)},
            ...(diagnosticAccess?[{id:'project-diagnostic-access',label:t('project.diagnosticAccess.title'),onClick:() =>
                void import('./project-diagnostic-settings').then(({showProjectDiagnosticSettings}) => showProjectDiagnosticSettings(diagnosticAccess,id,this.dialogs.signal)).catch(error => this.report(error))}] : []),
            { id: 'enter-project', label: t('project.enter'), onClick: () => this.openResource(item.id) },
            {id:'refresh-project',label:t('project.refresh'),onClick:()=>this.refresh()},
            ...(remote && this.openProjectDecisions ? [{id: 'project-decisions', label: t('kanban.projectDecisions'),
                onClick: () => this.openProjectDecisions!(id)}] : []),
            ...defaults.filter(entry => !('id' in entry) || !hidden.includes(entry.id))
                .map(entry => 'id' in entry && entry.id === 'rename' ? {...entry, onClick: () => this.renameProjectDialog(id)} : entry),
            ...(remote ? [
                {id: 'refresh-project-binding', label: t('diagnostics.refreshBinding'), onClick: () => this.refreshProjectBinding(id)},
                {id: 'remount-project', label: t('remote.remountAs'), onClick: () => this.remountProjectDialog(id)},
                {id: 'unmount-project', label: t('remote.unmountProject'), onClick: () => this.unmountProjectDialog(id)},
            ] : []),
            {type: 'separator'}, ...this.syncMenu.items(id), ...this.projectHarnessMenu(id)];
        const groups: MenuItem<VFSNodeUI>[][] = [[], [], [], [], []];
        for (const entry of entries) {
            if (entry.type === 'separator') continue;
            const key = entry.id;
            const group = ['create-session','enter-project','project-study'].includes(key) ? 0
                : ['project-settings','project-diagnostic-access'].includes(key) ? 1 : key.startsWith('project-sync-') ? 3
                : ['refresh-project-binding','remount-project','unmount-project','project-harness'].includes(key) ? 4 : 2;
            groups[group]!.push(entry);
        }
        groups[2]!.sort((a,b) => Number('id' in a && a.id === 'delete') - Number('id' in b && b.id === 'delete'));
        groups[4]!.sort((a,b) => Number('id' in a && a.id === 'unmount-project') - Number('id' in b && b.id === 'unmount-project'));
        return groups.filter(group => group.length).flatMap((group,index) => index ? [{type:'separator'} as MenuItem<VFSNodeUI>,...group] : group);
    }
    private async closeProjectTabs(path: string): Promise<void> {
        const prefix = folderBrowserPath(path);
        for (const tab of this.tabs.values()) if (tab.id === prefix || tab.id.startsWith(prefix + '/')) await this.tabs.close(tab.id, false);
    }
    private async unmountProjectDialog(id: string): Promise<void> {
        const project = await this.projects!.get(id), note = document.createElement('p');
        note.textContent = t('remote.unmountEffect', {name: project.name});
        await (await import('../files/project-dialog')).showNameDialog(t('remote.unmountProject'), '', this.dialogs.signal, async () => {
            const selected = this.projectNavigation?.currentProject()?.project.id === id;
            await this.projects!.remoteMounts!.assertUnmountable(id); await this.closeProjectTabs(project.path);
            await this.backend.unmountProject(id);
            await this.sidebarUI?.refresh(); await this.projectNavigation?.refresh();
            if (selected) await this.openResource('/');
        }, note, {hideName: true, confirmLabel: t('remote.unmountProject')});
    }
    private async refreshProjectBinding(id: string): Promise<void> {
        const project = await this.projects!.get(id), remote = this.projects!.remoteMounts!, active = this.active;
        const prefix = folderBrowserPath(project.path);
        await remote.assertUnmountable(id); await this.closeProjectTabs(project.path);
        try {await remote.refreshProjectBinding(id, {timeoutMs: 10000});}
        finally {await this.sidebarUI?.refresh(); await this.projectNavigation?.refresh();}
        if (active === prefix || active?.startsWith(prefix + '/')) await this.openResource(active);
    }
    private async projectSettingsDialog(id: string): Promise<void> {
        const {showProjectSettings} = await import('./project-settings');
        await showProjectSettings(this.projects!,id,this.dialogs.signal,async (from,to) => {
            await this.refreshProjectAfterRename(from.path, to.path, to.name);
        },async project => {
            if (projectFileSource(project,this.projects!.remoteMounts).kind === 'remote') {
                await this.projects!.remoteMounts!.assertUnmountable(id); await this.closeProjectTabs(project.path);
            }
        }, (container,signal) => {if (this.projects?.remoteMounts?.list(id).length) void this.showProjectStatus(id,container,signal);}, {
            configureConnection: this.hostContext ? async () => {await this.hostContext!.navigate({target: 'toolbox', resourceId: '/cells/manage'});} : undefined,
            remount: () => this.refreshProjectBinding(id),
        });
    }
    private async remountProjectDialog(id: string): Promise<void> {
        const project = await this.projects!.get(id), remote = this.projects!.remoteMounts!;
        const root = remote.list(id).find(mount => mount.at === '/')!;
        const fields=await projectRemountFields(remote,id,root,this.dialogs.signal);
        await (await import('../files/project-dialog')).showNameDialog(t('remote.remountAs'), '', this.dialogs.signal, async () => {
            const active = this.active, prefix = folderBrowserPath(project.path);
            const directory=fields.directory(),options={signal:this.dialogs.signal,timeoutMs:10000};
            await remote.assertUnmountable(id); await this.closeProjectTabs(project.path);
            const rebind=directory&&(directory.alias!==root.alias||directory.path!==root.root.replace(/^\//,''));
            await (rebind?remote.rebindProject(id,{...directory,access:fields.access()},options):remote.remountProject(id,fields.access(),options))
                .catch(error=>{throw remountFailure(error);});
            await this.sidebarUI?.refresh(); await this.projectNavigation?.refresh();
            if (active === prefix || active?.startsWith(prefix + '/')) await this.openResource(active);
        }, fields.panel, {hideName: true, confirmLabel: t('action.confirm')});
    }
    private async openProjectAction({projectId,action,mountId}:ProjectActionRoute):Promise<void> {
        const project=await this.projects!.get(projectId),remote=this.projects?.remoteMounts;
        if(action==='open')return this.openResource(folderBrowserPath(project.path));
        if(action==='status')return this.showProjectStatus(projectId);
        const mount=remote?.list(projectId).find(item=>item.mountId===mountId);
        if(!mount)throw new Error('MOUNT_NOT_FOUND');
        if(action==='remount'&&mount.at==='/'&&mount.serverProjectId)return this.remountProjectDialog(projectId);
        if(action==='unmount'&&mount.at==='/'&&projectFileSource(project,remote).kind==='remote')return this.unmountProjectDialog(projectId);
        if(action==='detach'&&mount.at!=='/'&&!mount.serverProjectId)return this.unmountDirectoryDialog(projectId,mountId);
        throw new Error('MOUNT_ACTION_UNAVAILABLE');
    }
    private async unmountDirectoryDialog(projectId:string,mountId:string):Promise<void> {
        const project=await this.projects!.get(projectId),remote=this.projects!.remoteMounts!;
        const note=document.createElement('p');note.textContent=t('cells.unmountDirectoryConfirm');
        await (await import('../files/project-dialog')).showNameDialog(t('cells.unmountDirectory'),'',this.dialogs.signal,async()=>{
            const mount=remote.list(projectId).find(item=>item.mountId===mountId);
            if(!mount||mount.at==='/'||mount.serverProjectId)throw new Error('MOUNT_ACTION_UNAVAILABLE');
            const active=this.active,prefix=folderBrowserPath(project.path);
            await remote.assertUnmountable(projectId);await this.closeProjectTabs(project.path);
            await remote.remove(projectId,mountId);
            await this.sidebarUI?.refresh();await this.projectNavigation?.refresh();
            if(active===prefix||active?.startsWith(prefix+'/'))await this.openResource(prefix);
        },note,{hideName:true,confirmLabel:t('cells.unmountDirectory')});
    }
    private async renameProjectDialog(id: string): Promise<void> {
        const project = await this.projects!.get(id);
        await (await import('../files/project-dialog')).showNameDialog(t('action.rename'), t('project.name'), this.dialogs.signal, async name => {
            if (/[\\/]/.test(name) || name === '.' || name === '..') throw new Error(t('project.error.name'));
            const next = `${project.parentPath ?? ''}/${name}`;
            await this.projects!.renameProject(project.path, next);
            await this.refreshProjectAfterRename(project.path, next, name);
            await this.refresh();
        }, undefined, { initialName: project.name, confirmLabel: t('project.save') });
    }
    private async refreshProjectAfterRename(from: string, to: string, title: string): Promise<void> {
        if (from !== to) this.remapProjectRoutes(folderBrowserPath(from), folderBrowserPath(to), title);
        await this.sidebarUI?.refresh();
        await this.projectNavigation?.refresh();
    }
    private activityVisible(): boolean {
        return !this.closed && this.visible && this.resourceNavigationVisible && document.visibilityState !== 'hidden';
    }
    private activityDelay(sessionId?: string): number | undefined {
        // Only the first invalidation sets the timer for this burst.
        if (!this.viewRefresh.dirty && sessionId && this.localActivity.isRunning(sessionId)) return 1000;
    }
    private scheduleRefresh(source: string, navigation = true, delayMs?: number): void {
        if (navigation) {
            this.navigationDirty = true;
            this.directoryDirty = true;
        }
        this.viewRefresh.mark(source, this.resourceNavigationVisible || !!this.active, delayMs);
    }
    private refreshSessionTitle(sessionId: string): void {
        const started = performance.now(), operationId = randomUUID();
        const tags = this.tagDrawer?.invalidate() ?? 'unavailable';
        this.scheduleRefresh('session-title');
        sidebarLog.info('session.title.refresh', {operation: 'session.title.refresh', operationId, sessionId, stage: 'invalidate', result: 'success', tags,
            project: this.resourceNavigationVisible ? 'scheduled' : 'hidden', durationMs: Math.round(performance.now() - started)});
    }
    private beginDraftHandoff(): () => void {
        if (!this.draftHandoffs++) this.viewRefresh.pause();
        return () => {
            if (--this.draftHandoffs === 0 && this.viewRefresh.dirty)
                this.viewRefresh.mark('draft-handoff', this.resourceNavigationVisible || !!this.active);
        };
    }
    invalidateFromEvents(event?: ApplicationEventFact): void {
        if (this.closed) return;
        if (event?.nativeDeletion) {
            this.onNativeDeletionResult(event);
            return;
        }
        if (event?.type === 'project.file.changed' && event.projectFile) {
            this.tagDrawer?.invalidateFiles(event.projectFile.projectId);
            for (const listener of this.projectFileListeners) listener(event);
            if (event.projectFile.action !== 'updated') this.scheduleRefresh('events:project-file');
            return;
        }
        if (!event || ['runtime.reset', 'source.reset', 'project.changed'].includes(event.type)) this.tagDrawer?.invalidateFiles();
        if (event?.type === 'room.changed') {
            const route = event.resourceId && roomRoute(event.resourceId);
            if (route && !route.roomId) {this.invalidateRoomIndex(route.projectId);this.invalidateWorkflowLists(route.projectId);}
            if (this.visible && event.resourceId) {
                const listeners=this.roomListeners.get(event.resourceId);
                if (listeners) listeners.forEach(listener=>listener());
                else if (event.resourceId===this.active) this.roomPages.get(event.resourceId)?.invalidate();
            }
            return;
        }
        if (event?.type === 'runtime.reset' || event?.type === 'source.reset') {
            ++this.roomIndexRevision;
            const route = this.active && roomRoute(this.active);
            if (route && this.visible) this.roomPages.get(this.active!)?.invalidate();
            for (const id of new Set([...this.roomLists.keys(), ...this.roomListPending])) this.roomListDirty.add(id);
            const id = this.projectNavigation?.currentProject()?.project.id;
            if (id) this.refreshRoomList(id);
        }
        if (event && event.type !== 'runtime.reset' && event.type !== 'source.reset') {
            if (this.sources) return;
            if (event.type === 'session.activity.changed' && event.resourceId) {
                this.localActivity.invalidate(event.resourceId);
                this.scheduleRefresh('events:activity', false);
                return;
            }
            if (event.type.startsWith('task.')) {
                if (this.active?.match(/\/tasks(?:\/|$)/)) this.scheduleRefresh('events:task', false);
                return;
            }
        }
        const reset = !event || event.type === 'runtime.reset' || event.type === 'source.reset';
        this.scheduleRefresh('events', true, reset ? undefined : this.activityDelay(workbenchSessionId(this.active)));
    }
    private async refresh(): Promise<void> { await this.remoteStatus?.refresh(); await this.viewRefresh.flush(); }
    private async refreshView(sources: readonly string[]): Promise<void> {
        if (sources.length === 1 && sources[0] === 'waiting-input') return this.refreshWaiting();
        if (debugEnabled()) {
            const now = performance.now();
            console.debug(`[SessionWorkbench] refresh #${++this.refreshCount} (${sources.join(', ') || 'explicit'})`
                + ` +${Math.round(now - this.lastRefreshAt)}ms kernel=${JSON.stringify(this.kernelChanges)}`);
            this.lastRefreshAt = now;
        }
        this.kernelChanges = {};
        const force = sources.length === 0 || sources.includes('visibility-interrupted') || sources.includes('refresh-failed');
        const refreshNavigation = this.navigationDirty || force, refreshDirectory = this.directoryDirty || force;
        this.directoryDirty = false;
        const active = this.active, activeSessionId = workbenchSessionId(active);
        const refreshSession = force || sources.includes('repository:active-session')
            || (!!activeSessionId && sources.some(source => ['repository', 'events'].includes(source)) && !this.localActivity.isRunning(activeSessionId));
        const {prepared, session} = await this.refreshWorkbench(sources, refreshNavigation, refreshSession);
        if (!this.visible || this.closed) { this.viewRefresh.mark('visibility-interrupted', false); return; }
        if (refreshSession && active === this.active) await this.syncBranchRoute(active, session);
        this.refreshWaiting();
        if (this.active?.startsWith('/')) {
            const target = resolveBrowserTarget(this.active);
            const directory = prepared?.path === this.active ? prepared.view : undefined;
            if (target.kind === 'task') await this.showTask(this.active);
            else if (target.kind === 'tasks' || (refreshDirectory || directory) && isManagedDirectory(target)
                    && !this.tabs.content.querySelector('.session-monitor'))
                await this.showDirectory(this.active, undefined, directory);
        }
    }
    private async refreshWorkbench(sources: readonly string[], refreshNavigation: boolean, refreshSession: boolean) {
        if (!this.opening?.readRefresh) {
            const prepared = refreshNavigation ? await this.refreshResourceNavigation(sources) : undefined;
            await this.localActivity.refresh();
            return {prepared, session: undefined};
        }
        let prepared: Awaited<ReturnType<SessionWorkbench['refreshResourceNavigation']>>;
        const reads: RefreshReads = {activity: [], sessionId: refreshSession ? workbenchSessionId(this.active) : undefined};
        await this.localActivity.refresh(async ids => {
            reads.activity = ids.slice(0, ACTIVITY_BATCH_SIZE);
            if (refreshNavigation) prepared = await this.refreshResourceNavigation(sources, reads);
            if (!reads.result && (reads.activity.length || reads.sessionId))
                reads.result = await this.opening!.readRefresh!({activity: reads.activity, sessionId: reads.sessionId});
            if (ids.length <= ACTIVITY_BATCH_SIZE) return reads.result?.activity;
            // Keep only one batch in flight. Navigation and the active manifest belong to the first batch.
            const snapshot = {...reads.result?.activity};
            for (let start = ACTIVITY_BATCH_SIZE; start < ids.length && this.activityVisible(); start += ACTIVITY_BATCH_SIZE) {
                const activity = ids.slice(start, start + ACTIVITY_BATCH_SIZE);
                const result = await this.opening!.readRefresh!({activity});
                Object.assign(snapshot, result.activity);
            }
            return snapshot;
        });
        return {prepared, session: reads.result?.session};
    }
    private async refreshResourceNavigation(sources: readonly string[], reads?: RefreshReads) {
        if (!this.resourceNavigationVisible || !this.navigationReady) return;
        this.navigationDirty = false;
        try {return await this.reloadResourceNavigation(sources, reads);}
        catch (error) {this.navigationDirty = true; throw error;}
    }
    private async reloadResourceNavigation(sources: readonly string[], reads?: RefreshReads) {
        const active = this.active, path = active?.startsWith('/') ? active : undefined;
        const target = path && resolveBrowserTarget(path);
        const directory = target && ['folder', 'favorites', 'project-conversations'].includes(target.kind) ? path : undefined;
        if (this.opening && this.sources) {
            const project = this.projectNavigation?.currentProject();
            const route = path ?? (project && (active?.startsWith('draft:') || !!active && (isProjectDreamResource(active) || roomRoute(active))) ? folderBrowserPath(project.path) : this.initialResource) ?? '/';
            const data = await this.readNavigationSnapshot(route, true, reads);
            if (active !== this.active || !this.resourceNavigationVisible || !this.visible || this.closed) {this.navigationDirty = true; return;}
            if (!data) {this.scheduleRefresh('navigation:stale', true, 1000); return;}
            await this.sidebarUI?.refresh();
            if (active !== this.active || !this.resourceNavigationVisible || !this.visible || this.closed) {this.navigationDirty = true; return;}
            await this.projectNavigation?.refresh(data.navigation);
            this.navigationReadAt = performance.now(); this.updateRemoteAvailability();
            return {path: directory, view: directory ? data : undefined};
        }
        await this.browser?.invalidateNavigation({activity: sources.length === 0 || sources.includes('events')});
        if (!this.resourceNavigationVisible || !this.visible || this.closed) { this.navigationDirty = true; return; }
        const prepared = directory && this.browser?.readDirectory ? {path: directory, view: await this.readDirectoryData(directory)} : undefined;
        if (active !== this.active) {this.navigationDirty = true; return;}
        await this.sidebarUI?.refresh();
        if (!this.resourceNavigationVisible || !this.visible || this.closed) { this.navigationDirty = true; return; }
        await this.projectNavigation?.refresh(prepared && 'navigation' in prepared.view ? prepared.view.navigation : undefined);
        this.navigationReadAt = performance.now(); this.updateRemoteAvailability();
        return prepared;
    }
    private message(text: string): void {
        const node = document.createElement('div'); node.className = 'mm-placeholder'; node.textContent = text;
        this.tabs.content.replaceChildren(node);
    }
    private report(error: unknown): void {
        if (this.closed) return;
        const route = this.pendingTarget?.id ?? this.active;
        if (route && !route.startsWith('draft:')) void this.reportNavigationFailure(error, parseSessionRoute(route).path);
        // View errors only name the operation; the reason a user can act on is the cause.
        const text = describeErrorReason(localizeMountError(error));
        if (!this.editor && !this.previewCleanup && !this.tabs.content.querySelector('.workbench-directory')) this.message(text);
        else {
            const notice = document.createElement('div'); notice.className = 'session-detail__error';
            notice.setAttribute('role', 'alert'); notice.textContent = text; this.tabs.content.append(notice);
        }
    }
    /** Stale bookmarks must not abort the entire application bootstrap. */
    async restoreResource(resourceId: string, options?: OpenResourceOptions): Promise<void> {
        try { if (options) await this.openResource(resourceId, options); else await this.openResource(resourceId); }
        catch (error) {
            if (localizeMountError(error) !== error) { this.report(error); return; }
            if (!(error instanceof URIError) && !(error instanceof FSError && ['EINVAL', 'ENOENT'].includes(error.code))) throw error;
            if (!this.editor && !this.previewCleanup) { this.active = null; this.activeBranch = undefined; }
            this.report(new Error(t('project.error.staleRoute')));
            this.onSelect(this.getActiveResourceId() ?? '', 'replace');
        }
    }
    private visible = true;
    private visibilityOffline = false;
    private visibilityPending = false;
    private observeVisibilityConnection(): void {
        const signal = this.dialogs.signal;
        window.addEventListener('nestos:http-disconnected', () => {this.visibilityOffline = true;}, {signal});
        window.addEventListener('nestos:http-reconnected', () => {
            this.visibilityOffline = false;
            if (!this.visibilityPending || this.closed || this.recoveringView) return;
            void this.syncVisibility(this.visible).catch(error => this.report(error));
        }, {signal});
    }
    private async syncVisibility(visible: boolean): Promise<void> {
        if (this.visibilityOffline) {this.visibilityPending = true; return;}
        this.visibilityPending = false;
        try {await this.opening?.setVisible(visible);}
        catch (error) {
            if (!this.visibilityOffline || (error as {code?: string})?.code !== 'HTTP_CONNECTION_LOST') throw error;
            if (this.visible === visible) this.visibilityPending = true;
            return;
        }
        if (visible && this.visible && !this.closed) await this.resumeVisibleEditor();
    }
    private readonly viewLoads = new LatestViewLoad();
    private pendingTarget?: { id: string; options: OpenResourceOptions; load: ViewLoad };
    private readonly readCleanup = new Set<Promise<void>>();
    private cancelViewLoad(): void {
        this.viewLoads.cancel();
        ++this.fileNavigationRevision;
        ++this.contentVersion;
        this.projectNavigation?.cancelPending();
        this.sidebarUI?.cancelPendingSelection?.();
    }
    async hideAndRead(target:'kanban') {
        const opening = this.opening;
        if (!this.visible || this.closed || !opening?.hideAndRead) {
            await this.setVisible(false);
            return;
        }
        const page = opening.hideAndRead(target);
        await this.setVisible(false, page);
        return page;
    }
    async setVisible(visible: boolean, transition?: Promise<unknown>): Promise<void> {
        if (this.visible === visible || this.closed) return;
        this.visible = visible;
        notifyPanelVisibility(this.tabs.current?.panel);
        this.syncFavoritesVisibility();
        if (this.active) this.roomPages.get(this.active)?.setVisible(visible);
        this.tagDrawer?.setVisible(visible && this.navigationVisible);
        this.agentDrawer?.setVisible(visible && this.navigationVisible);
        this.remoteStatus?.setVisible(visible);
        if (!visible) this.searchPanel?.cancel();
        this.sidebarUI?.setVisible?.(visible && this.resourceNavigationVisible);
        if (!visible) {
            this.pauseRemoteTabTitles();
            ++this.openIntent;
            this.cancelViewLoad();
            this.viewRefresh.pause();
            this.editor?.cancelPendingRender?.();
            try {
                await Promise.all([transition ?? this.syncVisibility(false), ...this.tabs.values().map(tab => tab.value?.editor?.flushPendingSave?.())]);
            }
            catch (error) { this.report(error); throw error; }
        } else await this.syncVisibility(true);
    }
    private async resumeVisibleEditor(): Promise<void> {
        this.refreshRemoteTabTitles();
        if (this.remoteAvailabilityDirty) {this.remoteAvailabilityDirty = false; this.updateRemoteAvailability();}
        void this.syncNavigationVisibility().catch(error => this.report(error));
        const pending = this.pendingTarget;
        if (pending?.load.signal.aborted) await this.openResource(pending.id, {...pending.options,navigation:{
            operationId:pending.options.navigation?.operationId??randomUUID(),source:'visibility-resume',
        }});
        else if (!pending) await this.editor?.activate?.();
        if (this.viewRefresh.dirty) void this.viewRefresh.flush().catch(error => this.report(error));
    }
    private finishReads(cleanup: Promise<void>): void {
        const tracked = cleanup.catch(error => this.report(error));
        this.readCleanup.add(tracked);
        void tracked.finally(() => this.readCleanup.delete(tracked));
    }
    private openIntent = 0;
    /** Share project metadata only within one serialized open; hit already-loaded ProjectNavigation first to avoid redundant forFolder RPCs. */
    private projectForOpen(folder?: string | null): Promise<ProjectFolder | null | undefined> {
        const cached = this.openingProjects?.get(folder);
        if (cached) return cached;
        if (folder) {
            const known = this.projectNavigation?.registeredProjects().find(item => item.path === folder);
            if (known) {
                const resolved = Promise.resolve(known);
                this.openingProjects?.set(folder, resolved);
                return resolved;
            }
        }
        const read = this.projects?.forFolder(folder) ?? Promise.resolve(undefined);
        this.openingProjects?.set(folder, read);
        return read;
    }
    private async checkRemoteFiles(path: string, target: ReturnType<typeof resolveBrowserTarget>, load: ViewLoad): Promise<boolean> {
        const remote = this.projects?.remoteMounts;
        this.setRemoteFileAvailability(false);
        if (!remote || target.kind !== 'project-files' && target.kind !== 'files') return true;
        const folder = browserTargetFolder(target, path, target.kind === 'files' ? (await this.repository.getManifest(target.sessionId)).folder : undefined);
        const project = await this.projectForOpen(folder); load.check();
        if (!project) return true;
        try {
            if (remote.list(project.project.id).some(mount => remote.status(mount.mountId) !== 'online'))
                await remote.checkConnections(project.project.id, {timeoutMs: 3000, signal: load.signal});
            load.check();
            if (!remote.projectOffline(project.project.id)) return true;
            const error = new FSError('EIO', t('remote.projectOffline'));
            reportRemoteFailure(error, {stage: 'project-open', projectId: project.project.id});
            if (this.tabs.current) this.tabs.current.failed = true;
            this.setRemoteFileAvailability(true, !!this.editor || !!this.previewCleanup);
            if (this.editor || this.previewCleanup) this.report(error);
            else await this.showRemoteFileFailure(path, project.project.id, load);
            return false;
        } catch (error) {
            if (!(error instanceof ViewLoadCancelled)) reportRemoteFailure(error, {stage: 'project-open', projectId: project.project.id});
            throw error;
        }
    }
    private async showRemoteFileFailure(path: string, projectId: string, load: ViewLoad, error?: unknown): Promise<void> {
        const status = await this.projects!.remoteMounts!.projectStatus?.(projectId).catch(() => undefined);
        load.check();
        const failure = status?.mounts.find(mount => mount.failure)?.failure ?? status?.issue;
        const panel = document.createElement('div'); panel.className = 'mm-placeholder'; panel.setAttribute('role', 'alert');
        const reason = document.createElement('p');
        reason.textContent = [error ? describeErrorReason(localizeMountError(error)) : t('remote.projectOffline'), failure?.code,
            failure?.reason && (await import('@nestos/app-settings')).diagnosticReasonText(failure.reason)].filter(Boolean).join(' · ');
        const diagnostics = document.createElement('button'); diagnostics.type = 'button'; diagnostics.textContent = t('diagnostics.projectStatus');
        diagnostics.onclick = () => {void this.showProjectStatus(projectId).catch(error => this.report(error));};
        const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = t('diagnostics.check');
        retry.onclick = () => {void this.openResource(path, {reload: true}).catch(error => this.report(error));};
        panel.append(reason, diagnostics, retry); this.tabs.content.replaceChildren(panel);
        this.setRemoteFileAvailability(true);
    }
    private setRemoteFileAvailability(offline: boolean, blocked = false): void {
        const panel = this.tabs.content;
        panel.inert = blocked;
        panel.classList.toggle('project-workbench--offline', offline);
        if (blocked) panel.setAttribute('aria-disabled', 'true'); else panel.removeAttribute('aria-disabled');
    }
    private async activateTab(id: string): Promise<void> {
        if (this.pendingTarget?.id === id && !this.pendingTarget.load.signal.aborted) return this.tail;
        const tab = this.tabs.get(id);
        const complete = beginNavigationTiming(!!tab?.value && !tab.failed, diagnostic => this.backend.reportClientDiagnostic?.(diagnostic));
        try {
            await this.openResource(id,{navigation:{operationId:complete.operationId,source:'tab-activation'}});
            complete(this.tabs.current?.id === id ? this.tabs.current.failed ? 'failure' : 'success' : 'superseded');
        } catch (error) {complete('failure'); throw error;}
    }
    async openResource(resourceId: string, options: OpenResourceOptions = {}): Promise<void> {
        const rootPage = /^@root\/(resources|schedules|archive)$/.exec(resourceId)?.[1] as 'resources' | 'schedules' | 'archive' | undefined;
        const room = roomRoute(resourceId);
        if (rootPage || this.inRoot(resourceId) || room?.projectId === SUPERADMIN_PROJECT_ID) {
            if (resourceId.endsWith('/@new')) {
                await this.createResource({...options, parentPath: folderBrowserPath(SUPERADMIN_PROJECT_PATH), reuseUnsent: true});
                return;
            }
            await this.refreshRootAccess();
            if (rootPage) return this.openManagementPage(rootPage);
        }
        const navigationStarted = performance.now();
        if (room?.branchId && room.roomId) return this.selectRoomBranch(room.projectId, room.roomId, room.branchId);
        if (room) {
            const root=room.chainId && room.branchId===room.chainId && !room.invocationId;
            return this.openRoom(root?roomPath(room.projectId,room.chainId):resourceId,room,options.reload);
        }
        const projectAction=parseProjectAction(resourceId);
        if(projectAction)return this.openProjectAction(projectAction);
        if (isProjectDreamResource(resourceId)) return this.openProjectDream(resourceId);
        if (resourceId.startsWith('@agent/')) return this.openAgentSettings(decodeURIComponent(resourceId.slice(7)));
        this.onBeforeNavigate?.();
        this.sessions ??= await this.sessionsReady;
        const intent = ++this.openIntent;
        const current = () => intent === this.openIntent && !this.closed;
        if (this.initialSession && this.initialSession.manifest.id !== initialSessionId(resourceId)) {
            const unused = this.initialSession; this.initialSession = undefined; await unused.dispose();
            if (!current()) return;
        }
        if (resourceId.startsWith('draft:') && this.projects) {
            const retained = this.tabs.get(resourceId)?.value;
            if (retained?.draftLocation && retained.draftPath)
                return this.openResource(retained.draftPath, options);
            const project = await this.projects.get(resourceId.slice(6));
            const folder = await this.projects.sessionFolder(project);
            if (!current()) return;
            return this.startSessionDraft(folderBrowserPath(folder));
        }
        const parsed = parseSessionRoute(resourceId), route = {...parsed, path: conversationResourcePath(parsed.path)};
        if (this.initialDraft && route.path !== this.opening?.resourceId) this.initialDraft = undefined;
        if (!isFlowPath(route.path) && await this.openFavorite(resourceId, route.path, options, current)) return;
        if (!current()) return;
        let path = route.path;
        if (isFlowPath(path)) {
            return Promise.resolve(this.hostContext?.navigate?.({ target: 'flows',
                ...(path === '/@flows' ? {} : { resourceId: path.slice('/@flows'.length) }) }));
        }
        const target = resolveBrowserTarget(path);
        if (target.kind === 'project-draft' || target.kind === 'remote' && target.draft)
            return this.openDraftResource(path, target, options, current);
        if(target.kind==='remote'&&target.nativeSessionId&&!options.navigation)
            options={...options,navigation:{operationId:randomUUID(),source:'workbench-open'}};
        this.cancelViewLoad();
        const load = this.viewLoads.begin();
        this.pendingTarget = { id: resourceId, options, load };
        if (!this.visible) this.viewLoads.cancel();
        const branch = options.branch ?? route.branch;
        const id = target.kind === 'session' ? target.sessionId : path;
        const conversation = target.kind === 'session' || target.kind === 'remote' && !!target.nativeSessionId;
        const retained = this.tabs.get(id);
        const pending = !retained?.value || retained.failed || options.reload;
        if (pending && conversation && target.kind === 'remote' && this.visible)
            void this.preloadNativeEditor?.().catch(() => {});
        const retry = conversation ? () => {
            if (this.pendingTarget?.load !== load || load.signal.aborted) return;
            void this.openResource(resourceId, {branch, reload: true}).catch(error => this.report(error));
        } : undefined;
        const finishLoading = pending && (conversation || options.navigation?.source === 'tab-activation')
            ? this.tabs.showLoading(load.signal, retry) : undefined;
        const directoryTarget = target.kind === 'folder' || target.kind === 'favorites' || target.kind === 'project-conversations' || target.kind === 'remote' && !target.nativeSessionId && !target.draft;
        let opened: SessionOpenView | undefined, unopenedConversation: PreparedConversation | undefined;
        let finishPresentation: (() => void) | undefined;
        let origin: WorkbenchTab<RetainedEditor> | undefined, candidate: WorkbenchTab<RetainedEditor> | undefined;
        const fileTarget = target.kind === 'files' || target.kind === 'project-files' ? target : undefined;
        const isFileWindow = Boolean(fileTarget && !options.directory && fileTarget.path !== WORKSPACE_PATH &&
            fileTarget.path !== '/' && this.sidebarUI?.getNode(path)?.type !== 'directory');
        const windowOperationId = options.navigation?.operationId ?? randomUUID();
        const finishFile = async (folder?: string | null) => {
            if (!candidate || !isFileWindow || !fileTarget) return;
            if (candidate.panel.querySelector('.workbench-directory')) this.tabs.publishCandidate(candidate);
            else {
                this.retainEditor(this.viewLoads.detach(load));
                await this.tabs.commitDefault(candidate, await this.fileWindowLabelFor(fileTarget, folder));
                reportWindowOpen('file', windowOperationId, navigationStarted);
            }
            candidate = undefined;
        };
        const operation = this.tail.then(async () => {
            finishPresentation = this.presentationState?.begin?.();
            if (this.closed) throw new Error('Session workspace closed');
            load.check();
            if (options.newTab) {
                if (this.tabs.current) this.tabs.keep(this.tabs.current.id);
                this.tabs.keep(id);
            }
            this.openingProjects = new Map(this.initialConversation?.resourceId === path ? [[this.initialConversation.project.path, Promise.resolve(this.initialConversation.project)]] : []);
            if (options.systemPathOpening) this.openingProjects.set(options.systemPathOpening.value.project.path, Promise.resolve(options.systemPathOpening.value.project));
            if (id === this.active && !options.reload && (!conversation || this.tabs.current?.value) && !this.tabs.current?.failed && (branch === undefined || branch === this.activeBranch)) {
                if (target.kind === 'project-files' || target.kind === 'files') this.scheduleFileNavigation(path, options.fileNavigation);
                else if (directoryTarget) {
                    if (!options.preserveProject) this.projectNavigation?.selectScope(path);
                    this.scheduleNavigation(path, {reveal: true, preserveProject: options.preserveProject});
                }
                return;
            }
            if (target.kind === 'favorite') throw new Error('Favorite navigation was not resolved');
            const reusable = this.tabs.get(id);
            let saved = false;
            if (target.kind === 'session' && (!reusable?.value || reusable.failed || options.reload || branch !== undefined && branch !== reusable.value.branch)) {
                await this.flushEditor(); saved = true; load.check();
                await load.read(async () => { opened = await this.prepareEditorSession(target.sessionId); });
            } else if ('sessionId' in target && target.kind !== 'session') await load.read(async () => { await this.prepareSession?.(target.sessionId); });
            // Revisiting a retained Session tab needs no manifest read: activation binds the Session again and remounts on a branch change.
            const cachedFolder = target.kind === 'session' ? this.sessionFolders.get(id) : undefined;
            const retainedRevisit = target.kind === 'session' && !!reusable?.value && !reusable.failed && !options.reload
                && branch === undefined && cachedFolder !== undefined;
            const openingManifest = opened?.manifest ?? ('sessionId' in target && !retainedRevisit
                ? await load.read(() => this.getSessionManifest(target.sessionId)) : undefined);
            if (openingManifest && target.kind === 'session') {
                if (openingManifest.folder) this.sessionFolders.set(id, openingManifest.folder);
                else this.sessionFolders.delete(id);
            }
            load.check();
            const tabId = id;
            const old = origin = this.tabs.current;
            if (old?.conversationId && old.preview) this.tabs.keep(old.id);
            const directoryPage = directoryTarget || Boolean(fileTarget && !isFileWindow);
            const sidebarListing = directoryPage || target.kind === 'tasks';
            const replaceDirectory = !options.newTab && !reusable && (directoryPage || options.fromSidebar && sidebarListing)
                && old?.value && !old.pinned && !old.dirty && !old.value.editor && !old.value.previewCleanup
                && !!old.panel.querySelector('.workbench-directory');
            if (options.fromSidebar && old && !replaceDirectory) this.tabs.keep(old.id);
            if (!replaceDirectory && old?.value && !old.value.editor && !old.value.previewCleanup && old.id !== id && id.startsWith(old.id + '/')) this.tabs.keep(old.id);
            await this.leaveEditor(saved); load.check();
            const existing = this.tabs.get(tabId);
            if (existing?.value && !existing.failed && !options.reload && target.kind !== 'task' && target.kind !== 'tasks' && (target.kind !== 'session' || !openingManifest || existing.value.branch === (branch ?? openingManifest.currentBranch ?? 'main'))) {
                this.tabs.activate(tabId); await this.restoreEditor(existing.value);
                if (!await load.read(() => this.checkRemoteFiles(path, target, load))) { this.onSelect(this.getActiveResourceId()!); return; }
                if (directoryTarget || (target.kind === 'files' || target.kind === 'project-files') && !existing.value.editor && !existing.value.previewCleanup) {
                    await refreshDirectoryList(existing.panel); load.check();
                }
                const navigationFolder = openingManifest ? openingManifest.folder : cachedFolder;
                const navigationPath = navigationFolder !== undefined && 'sessionId' in target ? `${folderBrowserPath(navigationFolder)}/${target.sessionId}` : path;
                if (target.kind === 'project-files' || target.kind === 'files') this.scheduleFileNavigation(path, options.fileNavigation);
                else if (directoryTarget) {
                    if (!options.preserveProject) this.projectNavigation?.selectScope(path);
                    this.scheduleNavigation(navigationPath, {reveal: true, preserveProject: options.preserveProject});
                }
                else {
                    const archived = target.kind === 'remote' && target.archived;
                    this.scheduleNavigation(navigationPath, {reveal: true, preserveProject: !archived, reuseScope: target.kind === 'remote' && !archived});
                }
                if (isFileWindow && fileTarget && (!existing.defaultLabel || !existing.pinned) && !existing.panel.querySelector('.workbench-directory'))
                    await this.tabs.commitDefault(existing, await this.fileWindowLabelFor(fileTarget, openingManifest?.folder));
                this.onSelect(this.getActiveResourceId()!); return;
            }
            const openingManifestChecked = openingManifest ?? ('sessionId' in target ? await load.read(() => this.getSessionManifest(target.sessionId)) : undefined);
            if (existing?.value) await this.tabs.close(tabId, false);
            if (replaceDirectory && old) await this.tabs.close(old.id, false);
            load.check();
            const title = target.kind === 'remote' && target.nativeSessionId
                ? this.sidebarUI?.getNode(path)?.metadata.title || t('harness.remoteSessions')
                : path.split('/').pop() || t('project.workspace');
            const preview = !isFileWindow && !conversation && !options.newTab && (!options.fromSidebar || !!sidebarListing);
            const tab = await this.tabs.open(tabId, title, preview, isFileWindow);
            if (isFileWindow) candidate = tab;
            load.check();
            if (!await load.read(() => this.checkRemoteFiles(path, target, load))) {
                if (candidate && origin?.value) throw new FSError('EIO', t('remote.projectOffline'));
                if (candidate) { this.tabs.publishCandidate(candidate); candidate = undefined; }
                this.active = path; this.activeBranch = undefined; this.onSelect(path);
                this.scheduleFileNavigation(path, options.fileNavigation); return;
            }
            if (target.kind === 'session') {
                if (!opened) await load.read(async () => { opened = await this.openLocalView(target.sessionId); });
                this.tabs.setIcon(tabId, ENTITY_ICONS.chat);
            }
            if (directoryTarget) {
                this.active = id;
                this.activeBranch = undefined;
                if (!options.preserveProject) this.projectNavigation?.selectScope(path);
                this.onSelect(id); this.message(t('status.loading'));
                await load.read(() => this.showDirectory(path)); load.check();
                this.scheduleNavigation(path, {reveal: true, preserveProject: options.preserveProject});
                return;
            }
            if (target.kind === 'project-files') {
                let reconcileEvents: (() => void) | undefined;
                if (options.directory || target.path === WORKSPACE_PATH || this.sidebarUI?.getNode(path)?.type === 'directory')
                    await load.read(() => this.showDirectory(path, {signal: load.signal}));
                else reconcileEvents = await this.openProjectFile(path, target, load, options.systemPathOpening);
                load.check();
                if (this.closed) throw new Error('Session workspace closed');
                this.active = path; this.activeBranch = undefined;
                await finishFile();
                if (current()) {this.onSelect(path); this.scheduleFileNavigation(path, options.fileNavigation);}
                reconcileEvents?.();
                return;
            }
            if (target.kind === 'remote') {
                if (!finishLoading) this.message(t('status.loading'));
                const failure = this.initialFailure; this.initialFailure = undefined;
                if (failure?.resourceId === path) throw Object.assign(new FSError('EIO', failure.code), failure);
                const prepared = this.initialConversation?.resourceId === path ? this.initialConversation : this.opening
                    ? await load.read(async () => unopenedConversation = await this.traceConversationOpen(path,target.nativeSessionId,options.navigation,load.signal)) : undefined;
                if (prepared === this.initialConversation) this.initialConversation = undefined;
                const project = prepared?.project ?? await this.projectForOpen(target.folder); load.check();
                if (!project || project.path !== target.folder) throw Object.assign(new FSError('ENOENT',t('kanban.errors.DECISION_CONVERSATION_PROJECT_MISSING')),{reason:'REMOTE_PROJECT_MISSING'});
                if (!target.profileId) throw new FSError('EINVAL','Remote profile is required');
                if (prepared) this.openingProjects?.set(project.path, Promise.resolve(project));
                const controls = conversationLifetime(prepared?.conversation ?? await this.projects!.remoteMounts!.projectConversation(project.project.id, target.profileId, target.nativeSessionId, {signal: load.signal, timeoutMs: 3000}, target.archived));
                unopenedConversation = undefined;
                let remoteEditor: IEditor | undefined;
                try {
                    const mount = await this.editorMount(target.folder, undefined, {project}); load.check();
                    const tab = this.tabs.get(tabId)!;
                    tab.conversationId = controls.conversationId;
                    if (controls.conversationId) {tab.panel.dataset.conversationId = controls.conversationId; mount.dataset.conversationId = controls.conversationId;}
                    const mounts = this.projects!.remoteMounts!;
                    const connectionId = prepared
                        ? prepared.connection?.id : mounts.list(project.project.id).find(mount => mount.at === '/')?.connectionId;
                    const connectionName = prepared ? prepared.connection?.name : connectionId && mounts.connectionName(connectionId);
                    const serverName = connectionName ?? project.displayName ?? project.name;
                    remoteEditor = await this.factory(mount, {conversation: controls, conversationInitial: prepared, signal: load.signal,
                        conversationPath: id => sessionDisplayPath(remoteSessionPath(target.folder, target.profileId, id, target.archived), project.project.id),
                        saveProjectAttachment: this.projectAttachmentWriter(project),
                        onConversationTitle: title => {if (this.tabs.get(tabId) === tab && !load.signal.aborted) this.tabs.title(tabId, title);},
                        mountMoreMenu: target.nativeSessionId ? container => this.mountNativeSessionMenu(container, tab, target, project) : undefined,
                        conversationSource: {kind: controls.kind, label: harnessPresentation(controls.kind, target.profileId).label},
                        mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
                        mountCompactNavigation: container => this.tabs.mountCompactNavigation(container, project.displayName ?? project.name, () => this.toggleSidebar()),
                        onStartConversationDraft: input => this.startSessionDraft(folderBrowserPath(target.folder), input),
                        hostContext: {...this.hostContext, toggleSidebar: () => this.toggleSidebar(),
                            openSystemPath: value => this.openSystemPath(project.project.id, value),
                            navigate: request => this.hostContext?.navigate(request) ?? Promise.resolve()},
                        title: `${serverName} · ${project.name} · ${controls.kind} · ${target.profileId}`,
                        removeConversationSession: async nativeId => {
                            if (nativeId === target.nativeSessionId) throw new Error(t('branch.deleteCurrentHint'));
                            const result = await this.backend.manageRemoteSession(target.folder, target.profileId!, nativeId, {kind: 'delete', preserveSessionId: target.nativeSessionId}, {signal: this.dialogs.signal, timeoutMs: 30_000});
                            for (const tab of this.tabs.values()) {
                                if (!tab.id.startsWith('/')) continue;
                                const route = resolveBrowserTarget(tab.id);
                                if (route.kind === 'remote' && route.folder === target.folder && route.profileId === target.profileId
                                    && route.nativeSessionId && result.deletedSessionIds.includes(route.nativeSessionId)) await this.tabs.close(tab.id, false);
                            }
                            await this.sidebarUI?.refresh();
                        },
                        onConversationSession: nativeId => {
                            if (nativeId === target.nativeSessionId) return;
                            const next = remoteSessionPath(target.folder, target.profileId, nativeId);
                            setTimeout(() => { if (this.active === path && !this.closed) void this.openResource(next).then(async () => {
                                await this.tabs.close(tabId, false); await this.sidebarUI?.refresh();
                            }).catch(error => this.report(error)); }, 0);
                        }, initialInputState: {...options.initialInputState,
                            ...(connectionId && {agentId: 'remote:' + JSON.stringify([connectionId, target.profileId])})}});
                    load.check(); this.editor = remoteEditor;
                } catch (error) { if (remoteEditor) await remoteEditor.destroy(); else await controls.close(); throw error; }
                this.tabs.setIcon(tabId, harnessPresentation(controls.kind, target.profileId).icon);
                this.remoteStatus.attach(tabId, project.project.id);
                this.tabs.title(tabId, target.draft ? t('harness.create') : harnessSessionDisplayTitle(controls.snapshot()));
                this.active = path; this.activeBranch = undefined; this.onSelect(path);
                this.scheduleNavigation(path, {reveal: true, preserveProject: true,
                    project: target.archived ? project : undefined, reuseScope: !target.archived});
                return;
            }
            const manifest = openingManifestChecked!;
            const suffix = target.kind === 'session' ? '' : target.kind === 'files' ? '/files' + (target.path === '/' ? '' : target.path)
                : target.kind === 'tasks' ? '/tasks' : '/tasks/' + target.taskId;
            path = `${folderBrowserPath(manifest.folder)}/${target.sessionId}${suffix}`;
            if (target.kind === 'session' || target.kind === 'files') {
                const cwd = target.kind === 'session' ? undefined : target.path.slice(0, target.path.lastIndexOf('/')) || '/';
                let acquired: FileSystemContextOwner | undefined;
                let assets: FileSystemView | undefined;
                let editor: IEditor | undefined;
                let previewCleanup: (() => void) | undefined;
                let mount: HTMLElement | undefined;
                try {
                    const prepared = opened;
                    const context = prepared
                        ? (acquired = { context: prepared.context, release: () => prepared.dispose() })
                        : await load.read(async () => acquired = await this.files.acquireFiles(target.sessionId, cwd));
                    opened = undefined;
                    load.check();
                    mount = await this.editorMount(manifest.folder, target.kind === 'session' ? manifest.id : undefined, { manifest, ...(prepared ? { project: prepared.project } : {}) });
                    if (target.kind === 'session') {
                        const tab = this.tabs.get(tabId)!; tab.conversationId = manifest.id;
                        tab.panel.dataset.conversationId = manifest.id; mount.dataset.conversationId = manifest.id;
                    }
                    load.check();
                    const fileNode = target.kind === 'files' ? await load.read(() => context.context.fs.driver.getNode(target.path)) : undefined;
                    if (fileNode) this.tabs.setIcon(tabId, this.sidebarUI!.getResourceIcon(fileNode));
                    if (fileNode?.type === 'directory') {
                        await context.release(); acquired = undefined;
                        load.check(); await this.showDirectory(path);
                    } else if (target.kind === 'session') {
                        load.check();
                        assets = createFileSystemView({ viewId: `editor-attachments:${target.sessionId}`, mounts: [{ mountId: 'attachments', at: '/', root: '/attachments', fs: context.context.fs, access: 'rw' }] });
                        editor = await load.read(async () => editor = await this.factory(mount!,
                            await this.localEditorOptions(prepared!, context, assets!, branch, options.initialInputState, load.signal)));
                        load.check();
                        const tab = this.tabs.get(tabId)!;
                        const {attachSessionPanels} = await load.read(() => import('../superadmin/session-panels'));
                        load.check();
                        previewCleanup = attachSessionPanels(tab.panel, {
                            visits: this.boardVisits,
                            sessionId: target.sessionId, branch: branch ?? manifest.currentBranch ?? 'main',
                            management: prepared?.project?.project.id === SUPERADMIN_PROJECT_ID ? this.management : undefined,
                            backend: this.backend, openUrl: this.management?.openUrl, editor: () => tab.value?.editor,
                            isActive: () => this.visible && !this.closed && this.tabs.current === tab,
                            openResource: path => this.openResource(path), report: error => this.report(error),
                        });
                    } else {
                        let revision: string | undefined;
                        const bytes = await load.read(() => context.context.fs.driver.readContent(target.path, { encoding: 'binary', signal: load.signal, onRevision: value => { revision = value; } }));
                        load.check();
                        const content = decodeEditorFileText(target.path, bytes, fileNode?.mimeType);
                        if (content === undefined) {
                            previewCleanup = this.showBinary(mount, target.path, bytes);
                            if(!fileNode?.metadata._readOnly&&!fileNode?.metadata._disabled)this.addPreviewUpload();
                        } else {
                            const readOnly = (await context.context.fs.capabilitiesAt(target.path)).readonly;
                            editor = await load.read(async () => editor = await createRecoverableFileEditor(withUploadButton(this.fileFactory,this.fileUploadControl()), mount!, { ...fileContentFormat(target.path), target: { kind: 'file', path: target.path, sessionId: target.sessionId }, files: context.context,
                                mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
                                mountWindowList: container => this.tabs.mountWindowList(container),
                                initialContent: content.content, signal: load.signal, title: target.path.split('/').pop(), readOnly,
                                hostContext: { chatFromFile: this.hostContext?.chatFromFile
                                    ? reference => this.hostContext!.chatFromFile!(reference, { sessionId: target.sessionId }) : undefined,
                                    openFile: async (file, anchor) => this.openLinkedFile((await this.sessionPath(target.sessionId)) + '/files' + file, anchor),
                                    toggleSidebar: () => this.toggleSidebar(), navigate: request => this.hostContext?.navigate(request) ?? Promise.resolve(),
                                    saveContent: readOnly ? undefined : async (_path, text) => {
                                        // A failed write must never look like a successful save: the
                                        // editor keeps its dirty state, and the user is told now.
                                        try {
                                            const data = content.encoding === 'utf-8' ? text : await encodeEditorFileText(text, content.encoding);
                                            await context.context.fs.driver.writeContent(target.path, data, { ifRevision: revision, onRevision: value => { revision = value; } });
                                        }
                                        catch (error) { const failure = localizeRemoteWriteError(error); this.report(failure); throw failure; }
                                        this.refresh();
                                    } },
                            }, 'session:' + target.sessionId));
                        }
                    }
                    load.check();
                    if (this.closed) throw new Error('Session workspace closed');
                    if (editor || previewCleanup) {
                        this.editor = editor; this.context = context; this.assets = assets; this.previewCleanup = previewCleanup;
                        // L4: an open file activates Skills whose globs match it.
                        if (target.kind === 'files') this.mountEditorSkills(target.sessionId, target.path);
                    }
                } catch (error) {
                    mount?.remove();
                    const cleanup = load.drain().then(async () => {
                        try { previewCleanup?.(); await editor?.destroy(); }
                        finally { await Promise.allSettled([assets?.dispose(), acquired?.release()]); }
                    });
                    if (error instanceof ViewLoadCancelled) this.finishReads(cleanup); else await cleanup;
                    throw error;
                }
            } else if (target.kind === 'tasks') await this.showDirectory(path);
            else await this.showTask(path);
            load.check();
            if (this.closed) throw new Error('Session workspace closed');
            this.active = id;
            this.activeBranch = target.kind === 'session' ? branch ?? manifest.currentBranch ?? 'main' : undefined;
            await finishFile(manifest.folder);
            if (!current()) return;
            this.onSelect(this.getActiveResourceId()!);
            this.scheduleNavigation(path, {reveal: true, preserveProject: true});
        }).finally(() => {finishLoading?.(); finishPresentation?.();});
        const result = operation.then(async () => {
            if (this.viewLoads.isCurrent(load) && this.tabs.current) {
                this.pendingTarget = undefined;
                const cancel = this.viewLoads.detach(load);
                if (!this.tabs.current.value) this.retainEditor(cancel); else cancel();
                const tab = this.tabs.current;
                if (conversation && tab.id === id && tab.value && !tab.failed) {
                    await this.tabs.claimEmpty(tab);
                    await this.tabs.trimRecent(tab);
                    reportWindowOpen('conversation', windowOperationId, navigationStarted);
                }
            }
        }).catch(async error => {
            if ((isFileWindow || conversation) && !(error instanceof ViewLoadCancelled))
                reportWindowOpen(conversation ? 'conversation' : 'file', windowOperationId, navigationStarted, {error});
            if (candidate && await this.restoreFailedWindow(candidate, origin)) {
                if (error instanceof ViewLoadCancelled) return;
                if (this.pendingTarget?.load === load) this.pendingTarget = undefined;
                void this.reportNavigationFailure(error, path, {operationId: randomUUID(), durationMs: Math.round(performance.now() - navigationStarted)});
                this.report(error);
                throw error;
            }
            if (this.viewLoads.isCurrent(load) && error instanceof FSError
                && (error as FSError & { reason?: string }).reason === 'PROJECT_ROOT_OVERLAP') {
                this.showProjectAccessError(error, id);
                return;
            }
            if (!(error instanceof ViewLoadCancelled)) {
                if (load.signal.aborted) return;
                void this.reportNavigationFailure(error, path, {operationId: randomUUID(), durationMs: Math.round(performance.now() - navigationStarted)});
                if (!this.viewLoads.isCurrent(load)) return;
                if(target.kind==='remote'&&this.onUnavailableResource&&await load.read(() => this.missingRemoteReference(target,error)).catch(failure => {
                    if (!(failure instanceof ViewLoadCancelled)) throw failure;
                    return false;
                })){
                    if(await this.onUnavailableResource(path)){
                        if(this.tabs.current?.id===id)await this.tabs.close(id,false);
                        this.active=this.tabs.current?.id??null;this.activeBranch=undefined;
                        if(this.tabs.current?.value)await this.restoreEditor(this.tabs.current.value);else this.showWelcome();
                        this.onSelect(this.active??'/','replace');
                    }else if(this.tabs.current?.id===id){this.active=id;this.activeBranch=undefined;this.tabs.current.failed=true;this.message(describeErrorReason(error));this.onSelect(id);}
                    return;
                }
                if (!this.viewLoads.isCurrent(load)) return;
                if (origin?.value?.editor && this.tabs.current === origin && this.editor === origin.value.editor) {
                    this.report(error); throw error;
                }
                if (this.tabs.current?.id === id) {
                    this.active = id; this.activeBranch = undefined; this.tabs.current.failed = true;
                    const folder = target.kind === 'project-files' ? target.folder : undefined;
                    const project = folder && await this.projectForOpen(folder);
                    if (project && this.projects?.remoteMounts?.list(project.project.id).length)
                        await this.showRemoteFileFailure(path, project.project.id, load, error);
                    else this.message(describeErrorReason(localizeMountError(error)));
                    this.onSelect(id);
                    this.scheduleNavigation(path, {reveal: true, preserveProject: directoryTarget ? options.preserveProject : true});
                } else if (!this.editor && this.tabs.current?.value) await this.restoreEditor(this.tabs.current.value);
                throw error;
            }
            if (this.closed) throw new Error('Session workspace closed');
        }).finally(async () => {
            this.openingProjects = undefined;
            const cleanup = load.drain().then(async () => { await Promise.all([opened?.dispose(), unopenedConversation?.conversation.close()]); });
            if (load.signal.aborted) this.finishReads(cleanup); else await cleanup;
            if (this.pendingTarget?.load === load && !load.signal.aborted) this.pendingTarget = undefined;
        });
        this.tail = result.catch(() => {}); return result;
    }
    private async traceConversationOpen(path:string,sessionId:string|undefined,navigation:ConversationOpenTrace|undefined,signal:AbortSignal) {
        const started=performance.now(),trace:ConversationOpenTrace={operationId:randomUUID(),source:navigation?.source??'workbench-open',
            ...(navigation?{parentOperationId:navigation.operationId}:{})};
        const entry={operation:'workbench.conversation.open',...trace,
            ...(/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId??'')?{sessionId}:{})};
        sidebarLog.info('workbench.conversation.open',{...entry,stage:'start',result:'started',durationMs:0});
        try {
            const result=this.sources!.conversation(await this.opening!.openConversation(path, trace, globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches ? 'compact' : undefined));
            sidebarLog.info('workbench.conversation.open',{...entry,stage:'reply',result:signal.aborted?'superseded':'success',durationMs:Math.round(performance.now()-started)});
            return result;
        } catch(error) {
            const {remoteCode,code,requestId}=(error??{}) as {remoteCode?:string;code?:string;requestId?:string};
            const failure=remoteCode??code??'CONVERSATION_OPEN_FAILED';
            sidebarLog.warn('workbench.conversation.open',{...entry,stage:'reply',result:signal.aborted?'superseded':'failure',
                code:/^[A-Z][A-Z0-9_]{0,63}$/.test(failure)?failure:'CONVERSATION_OPEN_FAILED',
                ...(/^[a-f0-9-]{36}$/i.test(requestId??'')?{requestId}:{}),durationMs:Math.round(performance.now()-started)});
            throw error;
        }
    }
    private async missingRemoteReference(target:Extract<ReturnType<typeof resolveBrowserTarget>,{kind:'remote'}>,error:unknown):Promise<boolean> {
        if((error as {code?:string})?.code!=='ENOENT')return false;
        if((error as FSError&{reason?:string}).reason==='REMOTE_PROJECT_MISSING')return true;
        if(!target.profileId||!target.nativeSessionId||!this.projects?.remoteMounts)return false;
        const project=await this.projects.forFolder(target.folder);if(!project)return false;
        const client=await this.projects.remoteMounts.projectHarness(project.project.id);
        try {if(!client.inspect)return false;await client.inspect(target.profileId,target.nativeSessionId);return false;}
        catch(cause){return(cause as {code?:string}).code==='ENOENT';}
        finally {await client.close();}
    }
    private async prepareEditorSession(id: string): Promise<SessionOpenView> {
        const prepared = this.initialSession; this.initialSession = undefined;
        if (prepared?.manifest.id === id) return prepared;
        await prepared?.dispose();
        return this.openLocalView(id);
    }
    private async openLocalView(id: string): Promise<SessionOpenView> {
        return this.sources?.session(id, this.backend) ?? this.backend.openSessionView(id);
    }
    private async activatePrepared(prepared: SessionOpenView, branch?: string) {
        const initial = this.initialData;
        this.initialData = undefined;
        if (initial?.sessionId === prepared.manifest.id && (!branch || branch === initial.manifest.currentBranch)) return initial;
        return this.opening?.openSession ? prepared.activate(branch, {taskAttachmentKey: 'ui.privileged.active-task'}) : prepared.activate(branch);
    }
    private inRoot(resource: string): boolean {
        const root = folderBrowserPath(SUPERADMIN_PROJECT_PATH);
        return resource === root || resource.startsWith(root + '/');
    }
    private async refreshRootAccess(force = false): Promise<void> {
        if (!this.management) throw new Error(t('conversationNavigation.adminDenied'));
        const management = this.management;
        // A recent successful check is reused; the server re-authorizes every operation itself.
        if (force) this.rootAccessCheckedAt = Number.NEGATIVE_INFINITY;
        if (!this.rootAccess && performance.now() - this.rootAccessCheckedAt < ROOT_ACCESS_TTL_MS) return;
        if (!this.rootAccess) this.rootAccess = management.port.capabilities().then(capabilities => {
            management.canOperate = capabilities.canOperate;
            management.isAdmin = capabilities.isAdmin;
            this.projectNavigation?.refreshActions();
            if (!capabilities.canView) throw new Error(t('conversationNavigation.adminDenied'));
            this.rootAccessCheckedAt = performance.now();
        }).finally(() => {this.rootAccess = undefined;});
        return this.rootAccess;
    }
    private async reportNavigationFailure(error: unknown, path: string, timing?: {operationId: string; durationMs: number}): Promise<void> {
        try {
            const target = resolveBrowserTarget(path);
            if (target.kind === 'remote') {
                reportRemoteFailure(error, {stage: target.nativeSessionId ? 'session-open' : 'directory-open', profileId: target.profileId, sessionId: target.nativeSessionId, ...timing});
                return;
            }
            const folder = browserTargetFolder(target, path, 'sessionId' in target ? (await this.repository.getManifest(target.sessionId)).folder : undefined);
            const project = await this.projects?.forFolder(folder);
            const remote = project && this.projects?.remoteMounts?.list(project.project.id).some(mount => mount.connectionId);
            if (remote) reportRemoteFailure(error, {stage: 'project-open', projectId: project!.project.id, ...timing});
        } catch { /* Diagnostic lookup must not replace the original navigation failure. */ }
    }
    private showProjectAccessError(error: FSError, resourceId: string): void {
        const details = error as FSError & { projectId?: string; location?: unknown; conflictingProjects?: unknown };
        console.warn('[Project access] Root overlap', { resourceId, projectId: details.projectId,
            location: details.location, conflictingProjects: details.conflictingProjects });
        const panel = document.createElement('div'); panel.className = 'session-detail';
        const notice = document.createElement('p'); notice.setAttribute('role', 'alert');
        notice.dataset.projectAccessError = ''; notice.textContent = error.message;
        panel.append(notice); this.tabs.content.replaceChildren(panel);
        this.active = resourceId; this.activeBranch = undefined;
        this.onSelect(resourceId);
    }
    private async syncBranchRoute(expected: string | null, session?: WorkbenchRefreshView['session']): Promise<void> {
        // Serialize reconciliation with navigation so a stale read cannot close a newer editor.
        const operation = this.tail.then(async () => {
            if (this.closed || !this.visible || !expected || this.active !== expected) return;
            const id = this.active, sessionId = workbenchSessionId(id);
            if (!sessionId) return;
            const manifest = session?.id === sessionId ? session.manifest : await this.getSessionManifest(sessionId).catch(error => {
                if (error?.code !== 'ENOENT') throw error;
                return null;
            });
            if (this.closed || !this.visible || this.active !== expected) return;
            if (!manifest) {
                if (this.tabs.current) await this.tabs.close(this.tabs.current.id, false);
                else await this.closeEditor();
                this.message('选择一个会话，或新建会话');
                this.onSelect('', 'replace');
                return;
            }
            if (this.activeBranch === undefined || !this.editor) return;
            this.familyActions?.updateMetadata(manifest);
            const current = manifest.currentBranch ?? 'main';
            if (current === this.activeBranch) {
                if (manifest.lastResponseAt) await this.editor.commands.refreshCommittedResponse?.(manifest.lastResponseAt);
            } else {
                this.activeBranch = current;
                const tab = this.tabs.current;
                if (tab?.value) { tab.value.branch = current; }
                this.onSelect(sessionRoute(id, current), 'push');
            }
        });
        this.tail = operation.catch(() => {});
        await operation;
    }
    private async reloadAfterMount(sessionId: string): Promise<void> {
        if (this.closed) return;
        this.refresh();
        if (this.active === sessionId) {
            const manifest = await this.getSessionManifest(sessionId);
            await this.openResource(sessionId, { reload: true, branch: manifest.currentBranch });
        }
    }
    private async manageMounts(sessionId: string): Promise<void> {
        if (this.directoryMounts && await (await import('../files/mount-dialog')).showMountDialog(this.directoryMounts, this.files, sessionId, 'mount', this.dialogs.signal)) await this.reloadAfterMount(sessionId);
    }
    private showBinary(mount: HTMLElement, path: string, bytes: ArrayBuffer): () => void {
        const extension = path.split('.').pop()?.toLowerCase() ?? '';
        const imageTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
        const url = URL.createObjectURL(new Blob([bytes], { type: imageTypes[extension] ?? 'application/octet-stream' }));
        const panel = document.createElement('div'); panel.className = 'session-detail';
        const title = document.createElement('h2'); title.textContent = path.split('/').pop() ?? path; panel.append(title);
        if (imageTypes[extension]) { const image = document.createElement('img'); image.src = url; image.alt = title.textContent; image.style.maxWidth = '100%'; panel.append(image); }
        const download = document.createElement('a'); download.href = url; download.download = title.textContent; download.textContent = '下载文件'; panel.append(download);
        mount.replaceChildren(panel);
        return () => URL.revokeObjectURL(url);
    }
    private async readDirectoryData(path: string, source?: {fs?: IFileSystem; node?: FSNode; signal?: AbortSignal},
        refresh = false, tab = this.tabs.current) {
        const target = resolveBrowserTarget(path);
        const revision = this.navigationFiles?.revision;
        const roomRevision = this.roomIndexRevision;
        if (this.projects && this.browser?.readDirectory && !['project-files', 'files'].includes(target.kind)) {
            const prepared = path === '/' && !refresh ? this.sources?.initialNavigation(path) : undefined;
            const data = prepared ? this.sources!.navigation(prepared) : await this.browser.readDirectory(path, {refresh});
            if (!source?.signal?.aborted && !this.closed && this.tabs.current === tab && tab) {
                this.directoryNavigation.set(tab.panel, {view: data, revision: this.navigationFiles!.revision});
                if (revision === this.navigationFiles?.revision && roomRevision === this.roomIndexRevision) this.acceptRoomSummaries(data);
                else if (data.rooms && roomRevision !== this.roomIndexRevision) this.scheduleRefresh('room-index');
                this.directorySeeds?.seed(data.directories.map(directory => ({...directory,
                    nodes: directory.nodes ?? (directory.entryIndices ?? []).map(index => data.nodes[index]), revision: this.navigationFiles!.revision,
                    stale: directory.stale || revision !== this.navigationFiles?.revision})));
            }
            return data;
        }
        const files = target.kind === 'project-files' || target.kind === 'files';
        if (refresh && !files) await this.browser?.invalidateNavigation();
        const folder = browserTargetFolder(target, path);
        const [directory, project] = await Promise.all([
            files ? this.browser!.readFileDirectory(path, source) : Promise.all([projectDirectoryNodes(this.navigationFiles!, path), this.navigationFiles!.driver.getNode(path)])
                .then(([nodes, node]) => ({nodes, node})),
            folder && this.projects ? this.projectForOpen(folder) : undefined,
        ]);
        return {...directory, project: project ?? null, rooms: undefined};
    }
    private async showDirectory(path: string, source?: {fs?: IFileSystem; node?: FSNode; signal?: AbortSignal},
        prepared?: Awaited<ReturnType<SessionWorkbench['readDirectoryData']>>): Promise<void> {
        if (!this.browser) throw new Error('Session browser not started');
        const target = resolveBrowserTarget(path);
        if (target.kind === 'tasks') return this.showTasks(target.sessionId);
        const generation = ++this.contentVersion;
        const owner = this.tabs.current!;
        const previous = this.conversationDirectories.get(owner.panel);
        const retained = previous?.path === path && owner.panel.contains(previous.element) ? previous : undefined;
        const data = prepared ?? await traceBoot('projectDirectory.read', () => this.readDirectoryData(path, source, !!retained, owner));
        if (this.closed || generation !== this.contentVersion || this.tabs.current !== owner) return;
        if (retained) {retained.update(data); return;}
        const {nodes, node: directoryNode, project, rooms} = data;
        const panel = document.createElement('div'); panel.className = 'session-detail session-detail--directory';
        const heading = document.createElement('h2');
        heading.textContent = path === '/' ? t('workbench.allProjects') : directoryNode ? directoryEntryName(directoryNode) : t('workbench.allProjects');
        if (this.closed || generation !== this.contentVersion) return;
        panel.append(heading);
        if (directoryNode?.metadata.sessionFolder === true) {
            const label = document.createElement('p'); label.className = 'project-workbench__directory';
            label.textContent = t('project.sessionFolder'); panel.append(label);
        } else if (this.projects && target.kind === 'folder') {
            if (this.closed || generation !== this.contentVersion) return;
            if (project) {
                const directory = document.createElement('p'); directory.className = 'project-workbench__directory';
                directory.textContent = project.project.directory.startsWith('host:') ? project.project.directory.slice(5) : t('project.managedDirectory'); panel.append(directory);
                const remote = this.projects.remoteMounts?.list(project.project.id).find(mount => mount.at === '/');
                if (remote?.connectionId) directory.textContent = `${this.projects.remoteMounts!.connectionName(remote.connectionId) ?? project.displayName ?? project.name}: /${remote.alias}${remote.root === '/' ? '' : remote.root}`;
            }
        }
        if (target.kind === 'files' && target.path === '/' && this.directoryMounts) {
            const button = document.createElement('button'); button.textContent = '挂载目录 / 管理挂载';
            button.onclick = () => { void this.manageMounts(target.sessionId).catch(error => this.report(error)); }; panel.append(button);
            if (nodes.every(node => node.name === 'attachments')) { const hint = document.createElement('p'); hint.textContent = '尚未挂载工作目录，此会话仅能访问附件'; panel.append(hint); }
        }
        if (target.kind === 'files' && target.path === '/' && this.manageTwin) {
            const button = document.createElement('button'); button.type = 'button'; button.textContent = t('twin.title');
            button.onclick = () => { void this.manageTwin!(target.sessionId).catch(error => this.report(error)); }; panel.append(button);
        }
        if (target.kind === 'files' && target.path === '/' && this.manageMemory) {
            const button = document.createElement('button'); button.textContent = t('memory.manage.title');
            button.onclick = () => { void this.manageMemory!(target.sessionId, this.dialogs.signal).catch(error => this.report(error)); };
            panel.append(button);
        }
        const parent = path.slice(0, path.lastIndexOf('/')) || '/';
        const actions = await projectDirectoryActions(path, directoryNode, this.projects, {
            decisions:this.openProjectDecisions,
            rooms: this.backend.listRooms && (id => this.openResource(roomPath(id))),
            conversations: path => this.openResource(path),
            session: parent => this.openResource(`${parent}/@new`), project: () => this.createProject('/'),
            entry: (directory, type) => this.createDirectoryEntry(directory, type), report: error => this.report(error),
        }, project);
        if (this.closed || generation !== this.contentVersion) return;
        const search = this.projects && this.search ? await createProjectDirectorySearch(path, this.projects, this.search,
            (row, query) => this.openSearchMatch(row, query), project) : undefined;
        if (target.kind !== 'project-conversations' || !target.archived) search?.setSessionFilter(this.agentFilter);
        if (this.closed || generation !== this.contentVersion) { search?.destroy(); return; }
        if (search) this.tabs.current!.subscriptions.push(() => search.destroy());
        const favorites = this.projects ? directoryFavoriteAction(this.projects, this.repository, nodes) : undefined;
        const breadcrumbs = directoryBreadcrumbs(path, heading.textContent);
        const openDirectory = (id: string) => { void this.openResource(id, {directory: true, fromSidebar: true}).catch(error => this.report(error)); };
        const monitorAction = this.directoryMonitorAction();
        const conversationList = target.kind === 'project-conversations' || !!project && path === folderBrowserPath(project.path);
        const files = target.kind === 'project-files' || target.kind === 'files';
        const archiveSelected = target.kind === 'project-conversations' && !!target.archived;
        const primaryList = target.kind === 'project-conversations' && !target.recent && !target.cursor && !archiveSelected;
        const initialScope = primaryList && project && this.backend.listRooms
            ? this.conversationScopes.get(project.project.id) ?? 'sessions' : 'sessions';
        const filter = (scope: 'sessions' | 'swarms') => ({
            matches: (entry: DirectoryEntry) => (entry.type === 'room') === (scope === 'swarms'),
            searchLocally: scope === 'swarms',
        });
        let view: ReturnType<typeof createDirectoryView>;
        const workflowList=primaryList?this.createWorkflowList():undefined;
        if(workflowList) owner.subscriptions.push(()=>{workflowList.show();this.workflowLists.delete(workflowList);});
        workflowList?.show(initialScope==='swarms'?project?.project.id:undefined);
        const scopes = project && (primaryList || target.kind === 'project-files')
            ? this.createContentScopes(project, primaryList ? initialScope : 'files',
                primaryList ? scope => {view.setEntryFilter(filter(scope));workflowList?.show(scope==='swarms'?project.project.id:undefined);} : undefined) : undefined;
        const roomError = document.createElement('p');
        roomError.className = 'session-detail__error'; roomError.setAttribute('role', 'alert');
        this.showRoomListError(roomError, rooms);
        view = createDirectoryView({ title: heading.textContent || t('project.workspace'), path,
            breadcrumbs, openDirectory,
            entries: this.directoryRows(nodes, project, rooms),
            compactActivity: conversationList ? {icon: ACTION_ICONS.clock} : undefined,
            collapseGroups: conversationList || target.kind === 'remote' || target.kind === 'folder',
            compactToolbar: target.kind === 'project-conversations',
            pageSize: target.kind === 'project-conversations' || target.kind === 'remote' ? false : undefined,
            filterControls: conversationList && project ? this.archiveListControls(project, archiveSelected, scopes?.element) : scopes?.element,
            entryFilter: target.kind === 'project-conversations' ? filter(initialScope) : undefined,
            initialSort: conversationList || target.kind === 'folder' && nodes.some(node => node.metadata.harnessKind)
                || target.kind === 'remote' && target.profileId ? {key: 'modified', ascending: false} : undefined,
            open: id => { void this.openResource(id, {fromSidebar: true}).catch(error => this.report(error)); },
            activateEntry: entry => { void this.openResource(entry.id, {directory: entry.type === 'directory', fromSidebar: true}).catch(error => this.report(error)); },
            parent: path === '/' ? undefined : () => openDirectory(parent),
            refresh: (id, signal) => this.directoryEntries(owner, id, signal, favorites?.update, data => this.showRoomListError(roomError, data)),
            menu: event => { void this.showDirectoryMenu(event, target.kind === 'project-conversations' ? folderBrowserPath(target.folder) : path).catch(error => this.report(error)); },
            contextMenu: (event, id) => { void this.showDirectoryMenu(event, id).catch(error => this.report(error)); },
            selection: this.sidebarUI?.selectionPort(ids => this.selectDirectoryItems(ids)),
            upload: files && directoryNode?.type==='directory' && !directoryNode.metadata._readOnly && !directoryNode.metadata._disabled
                ? directoryUpload(path=>this.uploadProjectFiles(path)) : undefined,
            observation: this.observeDirectory(owner, target, files),
            bulkActions: this.sidebarUI && files ? directoryBulkActions(this.sidebarUI, ids => this.selectDirectoryItems(ids)) : monitorAction ? [monitorAction] : undefined,
            selectionActions: files ? undefined : this.remoteDirectoryActions(),
            favorite: favorites, search, actions });
        const list = view.element;
        if (files && directoryNode?.type === 'directory') {
            const label = breadcrumbs.map(item => item.label).join(' / ');
            const readOnly = directoryNode.metadata._readOnly === true || directoryNode.metadata._disabled === true;
            owner.subscriptions.push(this.bindFilePaste(list, owner, path, label, readOnly));
        }
        list.dataset.compactPath = 'true';
        owner.subscriptions.push(view.destroy);
        if (isManagedDirectory(target)) {
            this.conversationDirectories.set(owner.panel, {path, element: list, update: ({nodes, project, rooms}) => {
                favorites?.update(nodes);
                this.showRoomListError(roomError, rooms);
                view.setEntries(this.directoryRows(nodes, project, rooms));
            }});
            owner.subscriptions.push(() => this.conversationDirectories.delete(owner.panel));
        }
        if (scopes) owner.subscriptions.push(() => scopes.destroy());
        this.tabs.setNavigationLabel(owner.id, createDirectoryBreadcrumbs(breadcrumbs, openDirectory, directoryPresentation()));
        heading.remove(); panel.append(roomError, list);if(workflowList) panel.append(workflowList.element); this.tabs.title(owner.id, list.querySelector('h2')!.textContent!);
        this.tabs.setIcon(owner.id, this.sidebarUI?.getNode(path)?.icon ?? FILE_ICONS.folder);
        if (!this.closed) this.tabs.content.replaceChildren(panel);
        if (project && rooms) this.roomDirectories.set(owner.panel, project.project.id);
        else this.roomDirectories.delete(owner.panel);
    }
    private observeDirectory(owner: WorkbenchTab<RetainedEditor>, target: ReturnType<typeof resolveBrowserTarget>, files: boolean) {
        if (!this.navigationFiles?.on || files) return;
        const source = directoryObservation(this.navigationFiles, () => this.visible && !this.closed
            && document.visibilityState !== 'hidden' && this.tabs.current === owner, error => this.report(error));
        if (!isManagedDirectory(target)) return source;
        owner.subscriptions.push(source.subscribe(() => {
            if (this.tabs.current === owner) this.scheduleRefresh('directory', true, 500);
        }));
    }
    private archiveListControls(project: ProjectFolder, archived: boolean, filters?: HTMLElement): HTMLElement {
        const controls = document.createElement('div');
        controls.className = 'workbench-segmented';
        if (filters) controls.append(filters);
        const toggle = this.actionButton(controls, t('workbench.tags.showArchived'), () =>
            this.openResource(projectConversationsPath(project.path, {archived: !archived})));
        toggle.className = 'workbench-segmented__item';
        toggle.classList.toggle('is-active', archived);
        toggle.dataset.action = 'toggle-project-archive';
        toggle.setAttribute('aria-pressed', String(archived));
        return controls;
    }
    private createContentScopes(project: ProjectFolder, initial: ProjectResourceScope, filter?: (scope: 'sessions' | 'swarms') => void): ProjectScopeFilter {
        const {id} = project.project;
        const control = new ProjectScopeFilter(scope => {
            if (scope === 'sessions' || scope === 'swarms') {
                this.conversationScopes.set(id, scope);
                if (filter) {filter(scope); return;}
            }
            const target = scope === 'dream' ? projectDreamResource(id)
                : scope === 'files' ? folderBrowserPath(project.path) + '/@files' : projectConversationsPath(project.path);
            void this.openResource(target, {reload: scope === 'sessions' || scope === 'swarms'}).catch(error => this.report(error));
        }, initial);
        control.element.classList.add('workbench-project-scopes--content');
        control.setVisible(true, !!this.projectDream, !!this.backend.listRooms);
        return control;
    }
    private readonly backgroundDirectoryRefreshes = new Map<string, {generation: number; operationId: string}>();
    private async directoryEntries(owner: WorkbenchTab<RetainedEditor>, path: string, signal: AbortSignal,
        update?: (nodes: FSNode[]) => void, roomError?: (data: SessionDirectoryView['rooms']) => void) {
        const {nodes, node, project, rooms} = await this.readDirectoryData(path, {signal}, true, owner);
        signal.throwIfAborted();
        update?.(nodes);
        roomError?.(rooms);
        const target = resolveBrowserTarget(path), files = target.kind === 'project-files' || target.kind === 'files';
        const current = () => this.tabs.current === owner && this.active === path && this.resourceNavigationVisible && !signal.aborted;
        if (files && node && this.navigationFiles) {
            this.directorySeeds?.seed([{path, node, nodes, revision: this.navigationFiles.revision}]);
            if (current() && this.navigationReady && !this.backgroundDirectoryRefreshes.has(path))
                await this.sidebarUI?.refresh();
        } else if (current()) {
            await this.sidebarUI?.refresh();
            if (current()) await this.projectNavigation?.refresh();
        }
        return this.directoryRows(nodes, project, rooms);
    }
    private directoryRows(nodes: FSNode[], project: ProjectFolder | null, rooms: SessionDirectoryView['rooms']): DirectoryEntry[] {
        const parents = visibleSessionParents(nodes.map(node => ({id: node.path, custom: node.metadata})));
        const byPath = new Map(nodes.map(node => [node.path, node]));
        const entries = nodes.map(node => {
            const entry = this.directoryEntry(node);
            const parentId = parents.get(node.path);
            const parent = parentId && byPath.get(parentId);
            return parent ? {...entry, parentId, nestedName: nestedSessionTitle(node.metadata, entry.name, directoryEntryName(parent))} : entry;
        });
        return [...entries, ...(project && rooms ? roomDirectoryEntries(project.project.id, rooms.items) : [])];
    }
    private showRoomListError(element: HTMLElement, rooms: SessionDirectoryView['rooms']): void {
        element.hidden = !rooms?.errorCode;
        element.textContent = rooms?.errorCode ? t('room.directoryError', {code: rooms.errorCode}) : '';
    }
    private async showDirectoryMenu(event: MouseEvent, id: string): Promise<void> {
        const path = conversationResourcePath(id);
        await this.sidebarUI?.showItemMenu(event, path !== id && resolveBrowserTarget(path).kind === 'folder' ? path : id);
        for (let parent = parentBrowserPath(id); parent !== '/'; parent = parentBrowserPath(parent)) {
            if (resolveBrowserTarget(parent).kind !== 'project-conversations') break;
            this.sidebarUI?.setExpanded(parent, false);
        }
    }
    private directoryEntry(node: FSNode): DirectoryEntry {
        const target = resolveBrowserTarget(node.path), remote = target.kind === 'remote';
        const id = node.metadata.conversationMore === true && typeof node.metadata.navigationTarget === 'string' ? node.metadata.navigationTarget : node.path;
        return {id, name: directoryEntryName(node), type: target.kind === 'session' || remote && target.nativeSessionId ? 'session' : node.type,
            typeLabel: node.metadata.sessionFolder === true ? t('project.sessionFolder') : undefined,
            icon: this.sidebarUI!.getResourceIcon(node), created: node.createdAt > 0 ? node.createdAt : undefined,
            modified: node.modifiedAt > 0 ? node.modifiedAt : undefined, size: !remote && node.type === 'file' ? node.size : undefined,
            priority: navigationPriority(node.path),
            actionCapabilities: remote ? remoteSessionActionCapabilities({id: node.path, metadata: {custom: node.metadata}}) : undefined,
            disabled: node.metadata._disabled === true, description: localSessionStatus(node.metadata.sessionActivity)?.text
                || String(node.metadata.navigationDescription ?? node.metadata.harnessLabel ?? '')};
    }
    private projectAttachmentWriter(project?: ProjectFolder | null): EditorOptions['saveProjectAttachment'] {
        const driver = this.navigationFiles?.driver;
        if (!driver || !project) return;
        const parentPath = folderBrowserPath(project.path) + '/@files';
        return async (name, content, signal) => {
            signal.throwIfAborted();
            const node = await driver.createFile({parentPath, name, content, overwrite: false, signal})
                .catch(error => {throw localizeRemoteWriteError(error);});
            return './' + node.name;
        };
    }
    private bindFilePaste(list: HTMLElement, owner: WorkbenchTab<RetainedEditor>, path: string, label: string, readOnly: boolean) {
        let busy = false;
        const current = () => !this.closed && this.tabs.current === owner && list.isConnected;
        const upload = async (selection: Promise<File[]>) => {
            busy = true;
            try {
                const files = await selection;
                if (!files.length || !current()) return;
                const count = await this.writeProjectFiles(path, files);
                if (count && current()) await refreshDirectoryList(owner.panel);
            } catch (error) {
                this.report(error);
            } finally {
                busy = false;
            }
        };
        return bindDirectoryPaste(list, () => current() ? {
            label, blocked: readOnly ? t('workbench.tags.directoryReadOnly') : busy ? t('project.pasteBusy') : undefined,
            upload: selection => {void upload(selection);},
        } : undefined);
    }

    private addPreviewUpload() {
        const control=this.fileUploadControl();
        if(control)this.tabs.content.prepend(control);
    }

    private fileUploadControl() {
        const tab=this.tabs.current;
        if(!tab||!this.navigationFiles)return;
        const path=()=>parseSessionRoute(tab.id).path;
        const target=resolveBrowserTarget(path());
        if(target.kind!=='files'&&target.kind!=='project-files')return;
        return fileUploadButton(directoryUpload(folder=>this.uploadProjectFiles(folder,true)),path);
    }

    private uploadProjectFiles(path: string, keepFile=false): void {
        pickUploadFiles(files => {
            void this.writeProjectFiles(path, files).then(async count => {
                if (!count || this.closed) return;
                await this.sidebarUI?.refresh();
                if(!keepFile)await this.openResource(path, {reload: true});
            }).catch(error => this.report(error));
        });
    }

    private async writeProjectFiles(parentPath: string, files: File[]): Promise<number> {
        if (this.closed) return 0;
        const driver = this.navigationFiles!.driver;
        const signal = this.dialogs.signal;
        return uploadBatch(files, (name, content) => driver.createFile({parentPath, name, content, overwrite: false, signal}));
    }

    private async downloadProjectFile(path: string): Promise<void> {
        const content = await this.navigationFiles!.driver.readContent(path, {encoding: 'binary'});
        const url = URL.createObjectURL(new Blob([content]));
        const link = document.createElement('a'); link.href = url; link.download = path.split('/').pop()!;
        link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    private async createDirectoryEntry(path: string, type: 'file' | 'directory'): Promise<void> {
        await this.createDirectoryEntryPath(path, type);
    }
    private async createDirectoryEntryPath(path: string, type: 'file' | 'directory', options?: {openDirectory?: boolean}): Promise<string | undefined> {
        const operationId = randomUUID();
        let createdPath: string | undefined;
        const nameInput = document.createElement('input');
        await (await import('../files/project-dialog')).showNameDialog(t(type === 'file' ? 'project.createFile' : 'project.createFolder'), t('project.newFileName'), this.dialogs.signal, async name => {
            const run = (stage: string, action: () => Promise<unknown>) => this.runEntryStage(operationId, stage, !!createdPath, action);
            if (!createdPath) await run('create', async () => {
                const driver = this.navigationFiles!.driver;
                if (type === 'file') await driver.createFile({ parentPath: path, name, content: '' });
                else await driver.createDirectory({ parentPath: path, name });
                createdPath = `${path.replace(/\/$/, '')}/${name}`;
                nameInput.readOnly = true;
            });
            if (type === 'directory') {
                if (this.resourceNavigationVisible) await run('refresh', async () => { await this.sidebarUI?.refresh(); });
                else this.navigationDirty = true;
                if (options?.openDirectory !== false) await run('open', () => this.openResource(path, {reload: true}));
                else this.refreshCreatedFileDirectory(path, operationId);
            } else {
                if (!this.resourceNavigationVisible) this.navigationDirty = true;
                await run('open', () => this.openResource(createdPath!, {newTab: true}));
                this.refreshCreatedFileDirectory(path, operationId);
            }
        }, undefined, {nameInput});
        return createdPath;
    }
    private refreshCreatedFileDirectory(path: string, operationId: string): void {
        const pending = this.backgroundDirectoryRefreshes.get(path);
        if (pending) { pending.generation++; pending.operationId = operationId; return; }
        const state = {generation: 1, operationId};
        this.backgroundDirectoryRefreshes.set(path, state);
        void this.drainCreatedFileRefresh(path, state);
    }
    private async drainCreatedFileRefresh(path: string, state: {generation: number; operationId: string}): Promise<void> {
        try {
            let completed: number;
            do {
                completed = state.generation;
                const parent = this.tabs.get(path);
                if (!parent?.panel.querySelector('.workbench-directory')) return;
                try {
                    await this.runEntryStage(state.operationId, 'background-refresh', true, () => refreshDirectoryList(parent.panel));
                    parent.panel.querySelector('[data-creation-refresh-error]')?.remove();
                } catch (error) {
                    if (!this.closed && this.tabs.get(path) === parent) this.showDirectoryRefreshFailure(parent.panel, error, path, state.operationId);
                }
            } while (!this.closed && completed !== state.generation);
        } finally { this.backgroundDirectoryRefreshes.delete(path); }
    }
    private showDirectoryRefreshFailure(panel: HTMLElement, error: unknown, path: string, operationId: string): void {
        panel.querySelector('[data-creation-refresh-error]')?.remove();
        const notice = document.createElement('div'); notice.className = 'session-detail__error';
        notice.dataset.creationRefreshError = ''; notice.setAttribute('role', 'alert');
        notice.textContent = describeErrorReason(error);
        const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = t('workbench.refresh');
        retry.onclick = () => this.refreshCreatedFileDirectory(path, operationId);
        notice.append(retry); panel.append(notice);
    }
    private async runEntryStage(operationId: string, stage: string, created: boolean, action: () => Promise<unknown>): Promise<void> {
        const started = performance.now();
        try {
            await action();
            sidebarLog.info('project.entry.create', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            sidebarLog.warn('project.entry.create', {operationId, stage, result: 'failure', code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'ENTRY_OPERATION_FAILED', durationMs: Math.round(performance.now() - started)});
            throw new Error(`${t(stage === 'background-refresh' ? 'project.createdRefreshFailed' : created ? 'project.createdFollowupFailed' : 'project.createEntryFailed')} ${describeErrorReason(error)}`);
        }
    }
    private showTasks(sessionId: string): Promise<void> { return this.taskView.list(sessionId); }
    private showTask(path: string): Promise<void> { return this.taskView.detail(path); }
    private async exportSelection(context: VFSToolbarContext): Promise<void> {
        if (!context.selectedIds.length) throw new Error(t('vfs.toolbar.selectExport'));
        const archive = await (await this.backend.archiveExporter()).export(await Promise.all(context.selectedIds.map(path => archiveTarget(path, this.projects!))));
        if (!this.closed) (await import('../files/archive-transfer')).downloadArchive(JSON.stringify(archive, null, 2));
    }
    private async importSelection(context: VFSToolbarContext): Promise<void> {
        const path = context.selectedIds[0] ?? context.parentPath ?? context.activeId ?? '/';
        const file = await (await import('../files/archive-transfer')).chooseArchive(this.dialogs.signal);
        if (!file || this.closed) return;
        const content = await file.text();
        if (this.closed) return;
        await (await this.backend.archiveImporter()).import(content, await archiveTarget(path, this.projects!));
        if (this.closed) return;
        await this.sidebarUI?.refresh();
        await this.projectNavigation?.refresh();
    }
    private async exportSessionItem(item: { path: string; type: string }): Promise<{ name: string; content: string; mimeType: string } | null> {
        const target = resolveBrowserTarget(item.path);
        if (target.kind === 'remote' && target.profileId && target.nativeSessionId && this.projects)
            return this.backend.exportRemoteSession(target.folder, target.profileId, target.nativeSessionId, {signal: this.dialogs.signal, timeoutMs: 20_000});
        if (target.kind !== 'session') return null;
        return this.backend.exportSession(target.sessionId);
    }

    private getSessionManifest(id: string) {
        return this.repository.getManifest(id);
    }
    private async sessionPath(id: string): Promise<string> {
        const manifest = await this.getSessionManifest(id);
        return `${folderBrowserPath(manifest.folder)}/${id}`;
    }
    private activityNavigationRoots(): string[] {
        const navigation = this.projectNavigation, selected = navigation?.currentProject();
        if (selected) return [folderBrowserPath(selected.path)];
        return ['/', ...(navigation?.registeredProjects() ?? []).map(project => folderBrowserPath(project.path))];
    }
    private fileNavigation: Promise<void> = Promise.resolve();
    private fileNavigationRevision = 0;
    private directorySelectionRevision = 0;
    private selectDirectoryItems(ids: string[]): void {
        ++this.directorySelectionRevision;
        this.sidebarUI?.cancelPendingSelection?.();
        this.sidebarUI?.setSelection(ids);
    }
    /** File content is ready before optional navigation I/O; stale work cannot select a newer route. */
    private scheduleFileNavigation(path: string, mode?: ProjectFileView): void {
        const target = resolveBrowserTarget(path);
        const project = this.projectNavigation?.currentProject();
        const sameProject = target.kind === 'project-files' && Boolean(project && project.path === target.folder);
        const reuseScope = sameProject || (mode === 'preserve' && target.kind === 'project-files' && !project);
        this.scheduleNavigation(path, {reveal: true, fileView: mode, preserveProject: true, reuseScope}, mode !== 'preserve');
    }
    private scheduleNavigation(path: string, options: ProjectNavigationOptions, select = true, prepared?: ProjectNavigationView): void {
        this.pendingNavigation = {path, options, select};
        if (!this.resourceNavigationVisible || !this.navigationReady) return;
        const revision = ++this.fileNavigationRevision, active = this.active, selection = this.directorySelectionRevision;
        const current = () => !this.closed && this.visible && this.resourceNavigationVisible && revision === this.fileNavigationRevision && this.active === active;
        const navigation = prepared ?? this.preparedDirectoryNavigation(path, options);
        const mayReuseScope = !!options.reuseScope && !navigation;
        this.sidebarLayout.navigation.inert = !mayReuseScope;
        this.fileNavigation = (mayReuseScope ? Promise.resolve() : this.fileNavigation).then(async () => {
            if (!current()) return;
            if (mayReuseScope && (this.navigationDirty || this.viewRefresh.dirty || this.viewRefresh.busy)) await this.viewRefresh.settle();
            if (!current()) return;
            const reuseScope = mayReuseScope && !this.navigationDirty && !this.viewRefresh.dirty && !this.viewRefresh.busy;
            if (reuseScope) this.projectNavigation?.trackSelection(path);
            else await traceBoot('projectFile.navigation', async () => this.projectNavigation?.sync(path, options, navigation));
            if (current() && !this.editor && !this.previewCleanup && !this.tabs.current?.failed && !this.tabs.content.inert) {
                const target = resolveBrowserTarget(path);
                const directory = target.kind === 'remote' && target.nativeSessionId ? path.slice(0, path.lastIndexOf('/')) : path;
                await this.sidebarUI?.expandPath(directory);
            }
            if (current() && select && selection === this.directorySelectionRevision) await this.selectPath(path);
            if (current()) this.pendingNavigation = undefined;
        }).catch(error => { if (current()) this.report(error); }).finally(() => { if (revision === this.fileNavigationRevision) this.sidebarLayout.navigation.inert = false; });
    }
    private preparedDirectoryNavigation(path: string, options: ProjectNavigationOptions): ProjectNavigationView | undefined {
        const cached = this.tabs.current && this.directoryNavigation.get(this.tabs.current.panel);
        const view = cached?.view, snapshot = view?.navigation;
        if (!snapshot || snapshot.path !== path || cached?.revision !== this.navigationFiles?.revision || view?.directories.some(directory => directory.stale)) return;
        const project = options.project ?? (options.preserveProject
            ? snapshot.projects.find(item => item.project.id === this.projectNavigation?.currentProject()?.project.id) : view?.project ?? undefined);
        return {...snapshot, project, loadPaths: project ? [projectConversationsPath(project.path, {recent: true})] : []};
    }
    private initialSidebarDirectory(path: string): {directory: string; sessionId?: string} | undefined {
        const target = resolveBrowserTarget(path);
        if (['folder', 'project-conversations'].includes(target.kind)) return {directory: path};
        if (target.kind === 'session') {
            // Only the path queued after opening the manifest identifies the current Session folder.
            const pending = this.pendingNavigation;
            if (this.opening || pending?.path !== path || !pending.options.preserveProject) return;
            return {directory: folderBrowserPath(browserTargetFolder(target, path)) || '/', sessionId: target.sessionId};
        }
        const supported = ['project-files', 'project-draft'].includes(target.kind) || target.kind === 'remote' && target.nativeSessionId;
        if (supported) return {directory: folderBrowserPath(browserTargetFolder(target, path))};
    }
    private async prepareResourceNavigation(): Promise<ProjectNavigationView | undefined> {
        const path = this.pendingNavigation?.path ?? this.active ?? this.initialResource;
        if (!path?.startsWith('/') || !this.browser?.readDirectory || !this.projects) return;
        if (path === '/') return this.preparedDirectoryNavigation(path, {});
        const target = this.initialSidebarDirectory(path);
        if (!target) return;
        if (this.opening && this.sources) return (await this.readNavigationSnapshot(path))?.navigation;
        return this.prepareSidebarDirectory(path, target.directory, target.sessionId);
    }
    private async prepareSidebarDirectory(path: string, directory: string, sessionId?: string): Promise<ProjectNavigationView | undefined> {
        const started = performance.now(), operationId = randomUUID(), revision = this.navigationFiles!.revision;
        const generation = this.directorySeeds?.generation, selected = this.projectNavigation?.currentProject()?.project.id;
        try {
            const data = await this.browser!.readDirectory!(directory, {projectId: selected ?? null, includeAncestors: true});
            if (!this.isSidebarTarget(path)) return;
            const stale = generation !== this.directorySeeds?.generation || selected !== this.projectNavigation?.currentProject()?.project.id
                || !this.matchesSidebarSnapshot(data, revision, path, sessionId);
            this.directorySeeds?.seed(data.directories.map(item => ({...item, revision, stale,
                nodes: item.nodes ?? (item.entryIndices ?? []).map(index => data.nodes[index])})));
            sidebarLog.debug('project.navigation.prepare', {operationId, stage: 'navigation.prepare', result: stale ? 'superseded' : 'success',
                count: data.directories.length, stale, revision, currentRevision: this.navigationFiles!.revision,
                sourceRevision: this.browser!.fs.revision, preparedRevision: data.directories[0]?.revision, durationMs: Math.round(performance.now() - started)});
            if (!stale && data.navigation) return {...data.navigation, path, ...(sessionId && {sessionId})};
        } catch (error) {
            this.logSidebarReadFailure(error, operationId, started);
        }
    }
    private isSidebarTarget(path: string): boolean {
        return !this.closed && this.visible && this.resourceNavigationVisible
            && (this.pendingNavigation?.path ?? this.active ?? this.initialResource) === path;
    }
    private matchesSidebarSnapshot(data: SessionDirectoryView, revision: number, path: string, sessionId?: string): boolean {
        if (revision !== this.navigationFiles!.revision || data.directories.some(item => item.stale)) return false;
        // A transparent parent can expose the session via a navigation alias in the ancestor snapshot.
        const matches = (node: FSNode) => (node.metadata.navigationTarget ?? node.path) === path;
        return !sessionId || data.nodes.some(matches) || data.directories.some(item => item.nodes?.some(matches));
    }
    private logSidebarReadFailure(error: unknown, operationId: string, started: number): void {
        const code = (error as {code?: unknown})?.code;
        sidebarLog.warn('project.navigation.prepare', {operationId, stage: 'navigation.prepare', result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'NAVIGATION_PREPARE_FAILED',
            durationMs: Math.round(performance.now() - started)});
    }
    private async readNavigationSnapshot(path: string, refresh = false, reads?: RefreshReads): Promise<SessionDirectoryView | undefined> {
        const started = performance.now(), operationId = randomUUID(), revision = this.navigationFiles!.revision, active = this.active;
        const roomRevision = this.roomIndexRevision;
        const generation = this.directorySeeds?.generation, selected = this.projectNavigation?.currentProject()?.project.id;
        const project = this.projectNavigation?.currentProject() ?? (!this.navigationReady
            ? this.opening?.draft?.project ?? this.preparedDirectoryNavigation(path, {})?.project : undefined);
        const scope = project ? [folderBrowserPath(project.path)] : [];
        const expanded = this.sidebarUI?.getSnapshot().expandedIds ?? this.uiPersistence?.load?.()?.expandedFolderIds ?? [];
        const expandedPaths = [...new Set([...scope, ...expanded.filter(isExpandableDirectory)])].slice(0, 64);
        try {
            const request = {resourceId: path, projectId: project?.project.id ?? null, expandedPaths, refresh};
            const response = reads && (reads.activity.length || reads.sessionId) && this.opening!.readRefresh
                ? await this.opening!.readRefresh({navigation: request, activity: reads.activity, sessionId: reads.sessionId}) : undefined;
            if (reads) reads.result = response;
            const initial = !refresh && !reads && !this.navigationReady ? this.sources!.initialNavigation(path) : undefined;
            const data = response?.navigation ?? initial ?? await this.opening!.readNavigation(request);
            const stale = this.closed || active !== this.active || revision !== this.navigationFiles!.revision
                || generation !== this.directorySeeds?.generation || selected !== this.projectNavigation?.currentProject()?.project.id
                || !!data.rooms && roomRevision !== this.roomIndexRevision || data.directories.some(directory => directory.stale);
            if (!stale) {
                this.sources!.navigation(data);
                this.acceptRoomSummaries(data);
                this.directorySeeds?.seed(data.directories.map(directory => ({...directory, revision,
                    nodes:directory.nodes ?? (directory.entryIndices ?? []).map(index => data.nodes[index])})));
            }
            sidebarLog.debug('project.navigation.prepare', {operationId, stage:'navigation.prepare', result:stale?'superseded':'success',
                count:data.directories.length, durationMs:Math.round(performance.now() - started)});
            return stale ? undefined : data;
        } catch (error) {
            this.logSidebarReadFailure(error, operationId, started);
            if (refresh) throw error;
        }
    }
    /**
     * Follow a favorite row to its live resource. Returns false when the route is not a
     * favorite, so the caller keeps handling it as a normal navigation target.
     */
    private async openFavorite(resourceId: string, routePath: string, options: OpenResourceOptions, current: () => boolean): Promise<boolean> {
        const projects = this.projects;
        const favorite = projects && resolveBrowserTarget(routePath);
        if (!projects || favorite?.kind !== 'favorite') return false;
        const resolved = await this.backend.resolveFavorite(favorite.folder, favorite.favoriteId);
        if (!current()) return true;
        await this.openResource(resolved.path, { ...options, fileNavigation: fileViewFor(resolved.kind) });
        // The resolved file is now active; keep the favorite row selected instead of its target.
        if (resolved.kind === 'file' && this.active === resolved.path) await this.selectPath(resourceId);
        return true;
    }
    private async selectPath(path: string): Promise<void> {
        if (!this.resourceNavigationVisible || !this.navigationReady) {
            this.pendingNavigation = {path, options: {reveal: true, preserveProject: true}, select: true}; return;
        }
        const project = this.projectNavigation?.registeredProjects().filter(item => path.startsWith(folderBrowserPath(item.path) + '/'))
            .sort((a, b) => b.path.length - a.path.length)[0];
        const recent = project && this.sidebarUI?.getNode(projectConversationsPath(project.path, {recent: true}));
        const row = recent?.children?.find(item => item.metadata.custom.navigationTarget === path);
        if (row && recent?.children) this.revealSessionFamily(row.id, recent.children);
        const selected=navigationSelectionPath(path,project?folderBrowserPath(project.path):undefined,!!this.sidebarUI?.getNode(path),row?.id);
        if(selected!==path&&!row)sidebarLog.debug('project.sidebar.target',{operationId:randomUUID(),stage:'navigation.resolve',result:'success',reason:'SESSION_NOT_IN_NAVIGATION',target:selected==='/'?'all-projects':'project-root',durationMs:0});
        await this.sidebarUI?.selectPath(selected);
    }
    private revealSessionFamily(id: string, rows: readonly VFSNodeUI[]): void {
        const parents = visibleSessionParents(rows.map(row => ({id: row.id, custom: row.metadata.custom})));
        const first = parents.get(id);
        for (let parent = first; parent; parent = parents.get(parent)) {
            this.sidebarUI?.setProjectedExpanded(parent);
        }
    }
    private async creationFolder(parent?: string | null): Promise<string | null> {
        const root = this.sidebarUI?.getContentRoot?.();
        const selected = this.active?.startsWith('/') ? this.active : this.sidebarUI?.getActiveSession()?.id;
        const draftProject = parent == null && this.active?.startsWith('draft:') && this.projects
            ? await this.projects.get(this.active.slice(6)) : undefined;
        const path = parent ?? (draftProject ? folderBrowserPath(draftProject.path) : undefined)
            ?? (root && selected?.startsWith(root + '/') ? selected : root) ?? selected ?? this.active;
        let folder = path ? folderPathFromBrowserPath(path) : null;
        if (path && !isFlowPath(path)) {
            const target = resolveBrowserTarget(path.startsWith('/') ? path : '/' + path);
            if (target.kind === 'session') folder = (await this.getSessionManifest(target.sessionId)).folder ?? null;
        }
        if (!this.projects) return folder;
        const project = await this.projects.forFolder(folder);
        if (!project) throw new Error(t('project.selectForSession'));
        const reason = sessionCreationReason(this.projects, project.project.id);
        if (reason) throw new Error(reason);
        return folder && folder.startsWith(project.path + '/') ? folder : this.projects.sessionFolder(project);
    }
    private actionButton(parent: HTMLElement, label: string, action: () => Promise<unknown>): HTMLButtonElement {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
        button.onclick = () => { button.disabled = true; void action().catch(error => this.report(error)).finally(() => { button.disabled = false; }); };
        parent.append(button); return button;
    }
    private recentSessionMenu() {
        return this.backend.readRecentProjectSessions && this.backend.readSessionMonitor
            ? [{id: 'recent-sessions', label: t('workbench.monitor.recentProjects'), onClick: () => this.showRecentSessions()}] : [];
    }
    private monitorSender() {
        return import('./session-monitor-send').then(({createMonitorSender}) => createMonitorSender({
            backend: this.backend,
            repository: this.repository,
            commandBus: this.commandBus,
            projects: this.projects,
            opening: this.opening,
        }));
    }
    private async showRecentSessions(activeProjectIds?: string[]): Promise<void> {
        if (this.monitorDialog?.open) {this.monitorDialog.focus(); return;}
        const [{showRecentSessionPicker}, initialState, projects, send] = await Promise.all([
            import('./recent-session-picker'), import('./session-monitor-state').then(({SessionMonitorStateStore}) =>
                (this.monitorStateStore ??= new SessionMonitorStateStore(this.backend)).load()),
            this.projects!.list(), this.monitorSender(),
        ]);
        if (!this.visible || this.closed || this.monitorDialog?.open) return;
        const currentId = this.projectNavigation?.currentProject()?.project.id;
        const initialProjectIds = currentId ? [currentId] : projects.slice(0, 8).map(project => project.project.id);
        this.monitorDialog = showRecentSessionPicker({
            visits: this.boardVisits,
            projects, initialProjectIds, initialState, signal: this.dialogs.signal,
            onStateChange: next => {void this.monitorStateStore!.save(next);},
            onClose: () => {this.monitorDialog = undefined;},
            read: ids => this.backend.readRecentProjectSessions!(ids),
            activeProjectIds,
            readActive: activeProjectIds ? ids => this.backend.readRecentProjectSessions!(ids, {recentOverview: true}) : undefined,
            transcript: requests => this.backend.readSessionMonitor!(requests),
            observe: changed => this.observeMonitor(changed),
            send,
            open: path => this.openResource(path, {newTab: true, fromSidebar: true}), report: error => this.report(error),
        });
    }
    private directoryMonitorAction(): NonNullable<DirectoryListOptions['bulkActions']>[number] | undefined {
        const owner = this.tabs.current, read = this.backend.readSessionMonitor?.bind(this.backend);
        if (!owner || !read) return;
        let stop: (() => void) | undefined;
        owner.subscriptions.push(() => stop?.());
        return {id: 'monitor', label: t('workbench.monitor.title'), allows: canMonitorSessions, run: async paths => {
            const [{mountSessionMonitor}, send] = await Promise.all([import('./session-monitor'), this.monitorSender()]);
            const list = owner.panel.querySelector<HTMLElement>('.workbench-directory');
            if (this.tabs.current !== owner || this.closed || !list) return;
            stop?.();
            ++this.contentVersion;
            const sessions = [...new Map(paths.map(path => {
                const sessionId = monitorSessionId(path)!;
                const node = this.sidebarUI?.getNode(path);
                const title = node?.metadata.title ?? t('workbench.monitor.session');
                const harnessLabel = typeof node?.metadata.custom?.harnessLabel === 'string' ? node.metadata.custom.harnessLabel : undefined;
                const activityAt = node?.metadata.lastModified ? Date.parse(node.metadata.lastModified) || undefined : undefined;
                return [sessionId, {sessionId, path, title, ...(harnessLabel ? {harnessLabel} : {}), ...(activityAt ? {activityAt} : {})}];
            })).values()];
            stop = mountSessionMonitor(list, sessions, read,
                path => this.openResource(path, {newTab: true, fromSidebar: true}),
                () => this.visible && !this.closed && this.tabs.current === owner,
                changed => this.observeMonitor(changed), {send, visits:this.boardVisits});
        }};
    }
    private observeMonitor(changed: (sessionId?: string) => void): () => void {
        const board = this.backend.blackboard?.onChange(event => changed(event.sessionId));
        const stop = this.observeSessionChanges(changed);
        return () => {board?.(); stop();};
    }
    private observeSessionChanges(changed: (sessionId?: string) => void): () => void {
        if (this.sources) return this.sources.observeSessionMonitor(changed);
        const stops = [
            this.repository.subscribe(event => {if (event?.kind !== 'ui-state') changed(event?.sessionId);}),
            this.kernel.onChanged(event => changed(event.sessionId)),
        ];
        const remote = this.projects?.remoteMounts;
        if (remote) {
            stops.push(remote.onChange(() => changed()));
            const status = remote.sessionStatus;
            if (status) {
                for (const project of this.projectNavigation?.registeredProjects() ?? []) {
                    if (remote.list(project.project.id).some(mount => mount.at === '/' && mount.serverProjectId)) {
                        stops.push(status.subscribe(project.project.id, () => changed()));
                    }
                }
            }
        }
        return () => stops.forEach(stop => stop());
    }
    private remoteDirectoryActions(): BrowserAction[] {
        const labels = {archive: 'harness.bulkArchive', unarchive: 'project.restoreArchived', delete: 'harness.delete'} as const;
        return (['archive', 'unarchive', 'delete'] as const).map(kind => ({
            id: kind, label: t(labels[kind]), placements: ['selection'],
            state: ({selection}) => {
                const allowed = selection.length > 0 && selection.every(row => row.actionCapabilities?.includes(kind));
                return {visible: allowed, enabled: allowed};
            },
            run: async ({selection}, signal) => {
                const nodes = await Promise.all(selection.map(row => this.navigationFiles!.driver.getNode(row.id, {signal})));
                signal.throwIfAborted();
                const items = remoteRemovalItems(nodes.flatMap(node => node ? [{id: node.path, metadata: {custom: node.metadata}}] : []));
                if (!items || items.length !== selection.length) throw new Error(t('harness.removalUnavailable'));
                if (kind === 'archive') await this.archiveRemoteSessions(items);
                else if (kind === 'unarchive') await this.restoreArchivedSessions({local: [], remote: items});
                else if (items.every(item => item.target.archived) && this.backend.requestArchivedNativeDeletion)
                    await this.deleteArchivedSessions({local: [], remote: items});
                else await this.removeRemoteSessions(items);
            },
        }));
    }
    private async applyRemoteSessionCommand(item: NonNullable<ReturnType<typeof remoteRemovalItems>>[number],
        command: {kind: 'delete' | 'archive'}, removed: Set<string>,
        committed: Map<string, Awaited<ReturnType<ApplicationBackend['manageRemoteSession']>>>): Promise<void> {
        const target = item.target, key = `${target.folder}/${target.profileId}/${target.nativeSessionId}`;
        if (removed.has(key) && !committed.has(item.id)) return;
        const result = committed.get(item.id) ?? await this.backend.manageRemoteSession(target.folder, target.profileId!, target.nativeSessionId!, command,
            {signal: this.dialogs.signal, timeoutMs: 30_000});
        committed.set(item.id, result);
        for (const id of result.deletedSessionIds ?? []) removed.add(`${target.folder}/${target.profileId}/${id}`);
        await this.closeManagedSessionTabs(target, command.kind, result.deletedSessionIds);
    }
    private async closeManagedSessionTabs(target: NonNullable<ReturnType<typeof remoteRemovalItems>>[number]['target'],
        kind: 'delete' | 'archive', deletedSessionIds?: string[]): Promise<void> {
        for (const tab of this.tabs.values()) {
            if (!tab.id.startsWith('/')) continue;
            const route = resolveBrowserTarget(tab.id);
            if (route.kind !== 'remote' || route.folder !== target.folder || route.profileId !== target.profileId || !route.nativeSessionId) continue;
            if (kind === 'delete' ? deletedSessionIds?.includes(route.nativeSessionId) : route.nativeSessionId === target.nativeSessionId)
                await this.tabs.close(tab.id, false);
        }
    }
    private async refreshAfterRemoteBatch(): Promise<void> {
        await this.browser?.invalidateNavigation();
        await this.sidebarUI?.refresh();
        await Promise.all(this.tabs.values().map(tab => refreshDirectoryList(tab.panel)));
    }
    private onNativeDeletionResult(event: ApplicationEventFact): void {
        const target = event.resourceId && remoteRemovalTarget(event.resourceId);
        if (!target) return;
        if (event.nativeDeletion?.code) {
            this.report(Object.assign(new Error(t('project.archivedDeletionFailed', {code: event.nativeDeletion.code})),
                {code: event.nativeDeletion.code}));
        } else {
            void this.closeManagedSessionTabs(target, 'delete', event.nativeDeletion?.deletedSessionIds).catch(error => this.report(error));
        }
        this.scheduleRefresh('native-session-deletion');
    }
    private async restoreArchivedSessions({local, remote}: {local: string[]; remote: NonNullable<ReturnType<typeof remoteRemovalItems>>}): Promise<void> {
        const operationId = randomUUID(), started = performance.now();
        try {
            if (local.length && await this.archiveTagEntries(local.map(path => ({kind: 'session', path})), false) === false)
                throw new FSError('ECAPABILITY', t('harness.removalUnavailable'));
            if (remote.length) await this.restoreRemoteArchives(remote, operationId);
            sidebarLog.info('session.archive.restore', {operationId, stage: 'restore', result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            sidebarLog.warn('session.archive.restore', {operationId, stage: 'restore', result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SESSION_ARCHIVE_RESTORE_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        } finally {await this.refreshAfterRemoteBatch().catch(error => this.report(error));}
    }
    private async restoreRemoteArchives(items: NonNullable<ReturnType<typeof remoteRemovalItems>>, operationId: string): Promise<void> {
        const options = {signal: this.dialogs.signal, timeoutMs: 30_000};
        if (!this.backend.manageRemoteSessions) {
            for (const {folder, profileId, sessionId} of nativeBatchTargets(items))
                await this.backend.manageRemoteSession(folder, profileId, sessionId, {kind: 'unarchive'}, options);
            return;
        }
        const rows = await this.backend.manageRemoteSessions(nativeBatchTargets(items), 'unarchive', operationId, options);
        const uncertain = rows.filter(row => row.outcome === 'unknown');
        if (uncertain.length) throw new Error(t('harness.batchUnknown', {count: String(uncertain.length)}));
        const rejected = rows.filter(row => row.outcome !== 'committed');
        if (rejected.length) {
            const code = rejected[0].code ?? 'EIO';
            throw Object.assign(new Error(t('harness.batchRejected', {count: String(rejected.length), code})), {code});
        }
    }
    private async deleteArchivedSessions({local, remote}: {local: string[]; remote: NonNullable<ReturnType<typeof remoteRemovalItems>>}): Promise<void> {
        if (!remote.length) {await this.confirmRemoveSessions(local); return;}
        const targets = this.localDeletionTargets(local);
        if (targets.size) await this.includeSessionDescendants(targets);
        const detail = document.createElement('p');
        detail.textContent = t('project.archivedDeletionConfirm');
        const operationId = randomUUID();
        let accepted = false;
        await (await import('../files/project-dialog')).showNameDialog(t('harness.delete'), '', this.dialogs.signal, async () => {
            if (!accepted) {
                await this.backend.requestArchivedNativeDeletion!(nativeBatchTargets(remote), operationId);
                accepted = true;
                Toast.show(t('project.archivedDeletionQueued'), 'success');
                await this.refreshAfterRemoteBatch().catch(error => this.report(error));
            }
            const ordinary = [...targets.keys()].filter(id => !targets.get(id));
            const managed = [...targets.keys()].filter(id => targets.get(id));
            if (managed.length) {
                if (!await this.removeManagementSessions(managed, false, ordinary)) throw new FSError('EIO', t('project.deletionRejected'));
            } else if (ordinary.length) await this.removeSessions(ordinary);
        }, detail, {hideName: true, confirmLabel: t('harness.delete')});
    }
    private async applyRemoteBatch(items: readonly NonNullable<ReturnType<typeof remoteRemovalItems>>[number][],
        command: {kind: 'delete' | 'archive'}, operationId: string) {
        const rows = await this.backend.manageRemoteSessions!(items.map(({id, target}) => ({
            id, folder: target.folder, profileId: target.profileId!, sessionId: target.nativeSessionId!,
        })), command.kind, operationId, {signal: this.dialogs.signal, timeoutMs: 30_000});
        const byId = new Map(items.map(item => [item.id, item.target]));
        const committed = rows.filter(row => row.outcome === 'committed');
        for (const row of committed) {
            const target = byId.get(row.id);
            if (target) await this.closeManagedSessionTabs(target, command.kind, row.deletedSessionIds)
                .catch(error => this.report(error));
        }
        if (committed.length) await this.refreshAfterRemoteBatch().catch(error => this.report(error));
        return rows;
    }
    private async removeRemoteSessions(items: NonNullable<ReturnType<typeof remoteRemovalItems>>): Promise<void> {
        const removed = new Set<string>(), committed = new Map<string, Awaited<ReturnType<ApplicationBackend['manageRemoteSession']>>>();
        try {
            await confirmRemoteRemoval(items, this.dialogs.signal, (item, command) => this.applyRemoteSessionCommand(item, command, removed, committed),
                this.backend.manageRemoteSessions ? (pending, command, operationId) => this.applyRemoteBatch(pending, command, operationId) : undefined);
        } finally {
            if (committed.size > 0) await this.refreshAfterRemoteBatch();
        }
    }
    private async archiveRemoteSessions(items: NonNullable<ReturnType<typeof remoteRemovalItems>>): Promise<void> {
        const removed = new Set<string>(), committed = new Map<string, Awaited<ReturnType<ApplicationBackend['manageRemoteSession']>>>();
        try {
            await archiveRemoteSelection(items, this.dialogs.signal, (item, command) => this.applyRemoteSessionCommand(item, command, removed, committed),
                this.backend.manageRemoteSessions ? (pending, command, operationId) => this.applyRemoteBatch(pending, command, operationId) : undefined);
        } finally {
            if (committed.size > 0) await this.refreshAfterRemoteBatch();
        }
    }
    private removeSession(id: string): Promise<void> {return this.removeSessions([id]);}
    private localDeletionTargets(paths: readonly string[]): Map<string, boolean> {
        return new Map(paths.flatMap(path => {
            const target = resolveBrowserTarget(path);
            return target.kind === 'session' ? [[target.sessionId, this.inRoot(path)] as const] : [];
        }));
    }
    private async confirmRemoveSessions(paths: readonly string[], refreshFromTagDrawer = false, promptSingleton = true): Promise<void | false> {
        const targets = this.localDeletionTargets(paths);
        if (!targets.size) return false;
        const selected = targets.size;
        await this.includeSessionDescendants(targets);
        const managed = [...targets].filter(([, management]) => management).map(([id]) => id);
        const ordinary = [...targets.keys()].filter(id => !targets.get(id));
        const prompt = targets.size > selected ? t('project.deleteSessionTreeConfirm', {count: targets.size})
            : managed.length === targets.size ? t('superadmin.session.deleteConfirm', {count: managed.length})
            : `${t('workbench.tags.bulkDelete')} (${targets.size})?`;
        if ((promptSingleton || targets.size > selected) && !window.confirm(prompt)) return false;
        if (managed.length) {
            if (!await this.removeManagementSessions(managed, refreshFromTagDrawer, ordinary)) return false;
        } else await this.removeSessions(ordinary);
    }
    private async includeSessionDescendants(targets: Map<string, boolean>): Promise<void> {
        const manifests = await Promise.all([...targets.keys()].map(id => this.getSessionManifest(id)));
        const folders = [...new Set(manifests.map(row => row.folder ?? null))];
        const readFolder = this.repository.listSummariesInFolder;
        const summaries = readFolder ? (await Promise.all(folders.map(folder => readFolder.call(this.repository, folder)))).flat()
            : (await this.repository.list()).filter(row => folders.includes(row.folder ?? null));
        for (const [managed, roots] of [
            [true, manifests.filter(row => this.inRoot(folderBrowserPath(row.folder))).map(row => row.id)],
            [false, manifests.filter(row => !this.inRoot(folderBrowserPath(row.folder))).map(row => row.id)],
        ] as const) for (const id of sessionSubtreeIds(roots, summaries)) targets.set(id, managed);
    }
    private localSessionBulkMenu(items: VFSNodeUI[], defaults: MenuItem<VFSNodeUI>[]): MenuItem<VFSNodeUI>[] {
        const paths = items.map(item => item.id);
        if (!paths.every(path => resolveBrowserTarget(path).kind === 'session')) return defaults;
        return defaults.map(item => 'id' in item && item.id === 'bulk-delete'
            ? {...item, onClick: async () => {await this.confirmRemoveSessions(paths);}} : item);
    }
    private async removeSessions(ids: readonly string[]): Promise<void> {
        let accepted = false;
        const batch = ids.length > 1 && this.lifecycle.requestSessionDeletions;
        if (batch) {
            this.deletionBatches++;
            this.viewRefresh.pause();
        }
        try {
            if (batch) {
                await this.acceptSessionDeletionBatch(ids);
                return;
            }
            for (const id of ids) {
                if (this.lifecycle.requestSessionDeletion) await this.lifecycle.requestSessionDeletion(id);
                else await this.lifecycle.deleteSession(id);
                accepted = true;
                await this.closeDeletedSessionTabs(id).catch(error => this.report(error));
            }
        } finally {
            if (batch) {
                this.deletionBatches--;
                this.scheduleRefresh('session-deletion');
                void this.viewRefresh.flush();
            } else if (accepted) await Promise.allSettled([this.sidebarUI?.refresh(), this.projectNavigation?.refresh()])
                .then(rows => { for (const row of rows) if (row.status === 'rejected') this.report(row.reason); });
        }
    }
    private async acceptSessionDeletionBatch(ids: readonly string[],
        request = this.lifecycle.requestSessionDeletions!.bind(this.lifecycle), onAccepted?: () => void): Promise<void> {
        for (let offset = 0; offset < ids.length; offset += 64) {
            const rows = await request(ids.slice(offset, offset + 64));
            for (const row of rows) {
                if (row.state === 'rejected') this.report(Object.assign(new Error(t('project.deletionRejected')), {code: row.code}));
                else {
                    onAccepted?.();
                    await this.closeDeletedSessionTabs(row.sessionId).catch(error => this.report(error));
                }
            }
        }
    }
    private async closeDeletedSessionTabs(id: string): Promise<void> {
        for (const tab of this.tabs.values()) if (tab.value?.active === id) {
            this.deletedTabs.add(tab);
            await this.tabs.close(tab.id);
        }
    }
    getNavigationScope(): string {
        return folderBrowserPath(this.projectNavigation?.currentProject()?.path) || '/';
    }
    async restoreNavigationScope(scope: string): Promise<void> {
        ++this.fileNavigationRevision; this.pendingNavigation = undefined;
        this.sidebar.inert = false; this.sidebarLayout.navigation.inert = false;
        this.projectNavigation?.cancelPending(); this.sidebarUI?.cancelPendingSelection?.();
        this.projectNavigation?.selectScope(scope); this.sidebarUI?.setSelection([]);
    }
    private toggleSidebar(): void {
        navigateWorkspaceBack(this.sidebar, () => this.sidebarUI?.toggleSidebar());
    }
    private installProjectNavigation(): void {
        this.sidebar.classList.add('project-workbench');
        const favorites = this.favoritesDrawer = new FavoritesDrawer(this.projects!,
            path => this.openResource(path, {fromSidebar: true}), error => this.report(error));
        this.subscriptions.add(() => favorites.destroy());
        this.familyActions = new SessionFamilyActions(this.projects!.sessions, this.dialogs.signal, {
            open: id => this.openResource(id, { reload: this.active === id }), child: id => this.createChild(id),
            remove: id => this.removeSession(id),
            childWithMaterial: async id => {
                if (this.active !== id) await this.openResource(id);
                await this.editor?.commands.createChildWithMaterial?.();
            },
            changed: async () => { await this.sidebarUI?.refresh(); await this.projectNavigation?.refresh(); },
            report: error => this.report(error),
        });
        this.projectNavigation = new ProjectNavigation(this.projects!, () => this.sidebarUI, {
            canCreateSession: project => project?.project.id !== SUPERADMIN_PROJECT_ID || this.management?.canOperate === true,
            extraMenu: this.management ? (['resources', 'schedules', 'archive'] as const).map(id => ({
                label: this.managementPageTitle(id), open: () => this.openResource('@root/' + id),
                visible: project => project?.project.id === SUPERADMIN_PROJECT_ID,
            })) : undefined,
            scopeChanged: id => {
                if (this.agentProjectId !== id) {this.agentProjectId = id; this.agentDrawer?.invalidate();}
                if (id && (!this.roomLists.has(id) || this.roomListDirty.has(id))) this.refreshRoomList(id);
            },
            rooms: this.backend.listRooms && (id => this.roomLists.get(id) ?? []),
            workflows:this.createWorkflowList(),
            refresh: () => this.refresh(),
            projectRenamed: (from, to) => this.remapProjectRoutes(folderBrowserPath(from.path), folderBrowserPath(to.path), to.name),
            projectSettings: id => this.projectSettingsDialog(id),
            showDream: !!this.projectDream,
            projectStatus: id => this.showProjectStatus(id),
            projectMenu: async (event, project) => {
                void this.syncMenu.refresh(project.project.id).catch(error => this.report(error));
                if (!this.dialogs.signal.aborted && this.projectNavigation?.currentProject()?.project.id === project.project.id)
                    await this.sidebarUI?.showItemMenu(event, folderBrowserPath(project.path));
            },
            projectsChanged: projects => { for (const project of projects) void this.syncMenu.refresh(project.project.id)
                .catch(error => reportRemoteFailure(error, {stage: 'sync-status', projectId: project.project.id})); },
            syncIndicator: id => this.syncMenu.indicator(id), syncStatus: id => this.syncMenu.openStatus(id),
            navigate: path => {
                this.sidebarLayout.selectView('navigation');
                return this.openResource(path, {fromSidebar: true});
            },
            createSession: path => this.openProjectComposer(path), createChild: id => this.createChild(id),
            fileActions: {create: (path, type) => this.createDirectoryEntry(path, type), upload: path => this.uploadProjectFiles(path)},
            retryDeletions: () => this.retrySessionDeletions(),
            contentChanged: () => {}, importItems: context => this.importSelection(context), exportItems: context => this.exportSelection(context),
            createProject: path => this.createProject(path), report: error => this.report(error),
            recentSessions: this.backend.readRecentProjectSessions && this.backend.readSessionMonitor ? () => this.showRecentSessions() : undefined,
        });
        this.projectNavigation.mountFavorites(favorites.element);
        this.sidebarLayout.mountContext(this.projectNavigation.context);
    }
    private syncFavoritesVisibility(): void {
        this.favoritesDrawer?.setHostVisible(!this.closed && this.visible && this.navigationVisible
            && this.sidebarLayout.activeView === 'navigation');
    }
    private familyMenu(id: string, path: string) {
        const run = (action: () => Promise<unknown>) => () => { void action().catch(error => this.report(error)); };
        return [
            { id: 'new-child', label: t('project.newChild'), onClick: run(() => this.createChild(id)) },
            { id: 'move-under', label: t('project.moveUnder'), onClick: run(() => this.familyActions!.move(id)) },
            { id: 'promote-session', label: t('project.promoteSession'), onClick: run(() => this.familyActions!.promote(id)) },
            { id: 'delete', label: t('project.deleteSessionTree'), onClick: run(() => this.confirmRemoveSessions([path])) },
            { id: 'delete-session-only', label: t('project.deleteSessionOnly'), onClick: run(() => this.familyActions!.remove(id)) },
        ];
    }
    async createChild(parentSessionId: string): Promise<string> {
        if (!this.projects) throw new Error('Projects unavailable');
        const parent = await this.getSessionManifest(parentSessionId);
        const project = await this.projects.forFolder(parent.folder);
        if (!project) throw new Error(t('project.selectForSession'));
        if (this.projects.remoteMounts?.projectOffline(project.project.id)) throw new Error(t('remote.projectOffline'));
        const id = await this.projects.sessions.createChild(parentSessionId);
        await this.sidebarUI?.refresh(); await this.openResource(id); this.editor?.focus?.(); return id;
    }
    private async createProject(selected?: string | null): Promise<void> {
        const path = selected ?? this.sidebarUI?.getActiveSession()?.id ?? '/';
        const folder = folderPathFromBrowserPath(path);
        const current = folder ? await this.projects!.forFolder(folder) : undefined;
        const parent = current ? current.parentPath : folder;
        await (await import('../files/project-dialog')).showProjectDialog(this.projects!, parent, this.dialogs.signal, async () => {
            await this.sidebarUI?.refresh(); await this.projectNavigation?.refresh();
        }, this.ownCellsProjects);
    }
    private showWelcome(): void {
        const panel = document.createElement('div'); panel.className = 'mm-placeholder project-workbench__welcome';
        const mark = document.createElement('span'); mark.className = 'project-workbench__mark'; mark.textContent = 'X1';
        const title = document.createElement('h1'); title.textContent = t('project.welcome');
        const hint = document.createElement('p'); hint.textContent = t('project.welcomeHint');
        panel.append(mark, title, hint);
        const project = this.projectNavigation?.currentProject();
        if (project) {
            this.actionButton(panel, t('project.createSession'), () => this.openProjectComposer(folderBrowserPath(project.path)));
        }
        else if (this.projects) this.actionButton(panel, t('project.create'), () => this.createProject('/'));
        this.tabs.content.replaceChildren(panel);
    }
    private remapProjectRoutes(from: string, to: string, title: string): void {
        ++this.fileNavigationRevision;
        const previousDraftPath = this.active && this.resourceRoute(this.active);
        for (const tab of this.tabs.values()) {
            const next = remapProjectPath(tab.id, from, to);
            if (next !== tab.id) this.tabs.rename(tab.id, next, tab.id === from ? title : tab.title);
            if (tab.value?.active) tab.value.active = remapProjectPath(tab.value.active, from, to);
            if (tab.value?.draftPath) {
                const path = remapProjectPath(tab.value.draftPath, from, to);
                if (path !== tab.value.draftPath) tab.value.draftLocation = undefined;
                tab.value.draftPath = path;
            }
        }
        if (this.active) {
            const next = remapProjectPath(this.active, from, to);
            if (next !== this.active) { this.active = next; this.onSelect(this.getActiveResourceId() ?? '', 'replace'); }
            else if (previousDraftPath !== this.resourceRoute(this.active)) this.onSelect(this.getActiveResourceId() ?? '', 'replace');
        }
    }

    private async openParentDirectory(id: string): Promise<void> {
        const room = roomRoute(id);
        if (room || isProjectDreamResource(id)) {
            const project = await this.projects!.get(room?.projectId ?? projectIdFromDreamResource(id));
            await this.openResource(folderBrowserPath(project.path), {directory: true});
            return;
        }
        if (id.startsWith('draft:')) {
            const project = await this.projects!.get(id.slice(6));
            const folder = await this.projects!.sessionFolder(project);
            await this.openResource(folderBrowserPath(folder) || '/', {directory: true});
            return;
        }
        const path = parseSessionRoute(id).path, target = resolveBrowserTarget(path);
        const parent = target.kind === 'session'
            ? folderBrowserPath((await this.getSessionManifest(target.sessionId)).folder) || '/'
            : parentBrowserPath(path);
        await this.openResource(parent, {directory: true});
    }

    private async describeDream(id: string): Promise<{context?: string; location?: string}> {
        const project = await this.projects?.get(projectIdFromDreamResource(id));
        return {context: project?.displayName ?? project?.name, location: project?.path};
    }
    private async describeOpenTab(id: string): Promise<{ context?: string; location?: string }> {
        const room = roomRoute(id);
        if (room) {
            const project = await this.projects?.get(room.projectId);
            return {context: project?.displayName ?? project?.name, location: project?.path};
        }
        if (id.startsWith('@agent/')) return {context: t('toolbox.agents'), location: decodeURIComponent(id.slice(7))};
        if (id.startsWith('draft:')) {
            const project = await this.projects?.get(id.slice(6));
            return { context: project?.displayName ?? project?.name, location: project?.path };
        }
        const path = parseSessionRoute(id).path, target = resolveBrowserTarget(path);
        const sessionFolder = 'sessionId' in target ? (await this.getSessionManifest(target.sessionId)).folder : undefined;
        const folder = browserTargetFolder(target, path, sessionFolder);
        const project = await this.projects?.forFolder(folder);
        return { context: project?.displayName ?? project?.name,
            location: target.kind === 'files' || target.kind === 'project-files' ? target.path : folder ?? '/' };
    }
    private async openSessionDocument(mount: HTMLElement, path: string, anchor?: string): Promise<void> {
        const source = this.active, tab = this.tabs.current, assets = this.assets;
        if (!source || !tab?.panel.contains(mount)) return;
        // Fetch code alongside the lookup. The normal open path reports any import failure.
        const markdown = fileContentFormat(path).contentFormat === 'markdown';
        if (markdown) void loadMdxEditor().catch(() => {});
        const session = assets ? {root: await this.sessionPath(source), attachments: assets.driver} : undefined;
        const folder = session ? folderPathFromBrowserPath(session.root) : folderPathFromBrowserPath(source);
        const route = await sessionDocumentRoute(path, folder ? folderBrowserPath(folder) : undefined, session);
        if (this.closed || !this.visible || this.active !== source || this.tabs.current !== tab) return;
        if (resolveBrowserTarget(route).kind === 'project-files') {
            if (this.backend.projectFiles) void import('./project-file-resource-editor').catch(() => {});
            if (markdown && this.studyStorage) void import('./project-study').catch(() => {});
        }
        await this.openLinkedFile(route, anchor);
    }
    private async editorMount(folder?: string | null, sessionId?: string, prepared?: { manifest?: ConversationManifest; project?: ProjectFolder | null }): Promise<HTMLElement> {
        const mount = document.createElement('div'); mount.className = 'session-editor-mount';
        const project = prepared && 'project' in prepared ? prepared.project : await this.projectForOpen(folder);
        const manifest = prepared?.manifest ?? (sessionId ? await this.getSessionManifest(sessionId) : undefined);
        this.tabs.content.replaceChildren();
        if (this.tabs.current) {
            this.tabs.current.projectId = project?.project.id;
            this.tabs.context(this.tabs.current.id, project?.displayName ?? project?.name);
            const target = this.tabs.current.id.startsWith('draft:') ? undefined : resolveBrowserTarget(parseSessionRoute(this.tabs.current.id).path);
            this.tabs.location(this.tabs.current.id, target?.kind === 'files' || target?.kind === 'project-files'
                ? target.path : folder ?? project?.path ?? '/');
        }
        if (sessionId && manifest) this.tabs.title(this.tabs.current!.id, manifest.title);
        if (sessionId || !prepared?.manifest) bindSessionDocuments(mount,
            (path, anchor) => this.openSessionDocument(mount, path, anchor), error => this.report(error));
        this.tabs.content.append(mount); return mount;
    }
    private async openProjectFile(resource: string, target: { folder: string; path: string }, load: ViewLoad, opening?: OpenResourceOptions['systemPathOpening']) {
        if (!this.projects) throw new Error('Projects unavailable');
        const project = this.projectForOpen(target.folder);
        const scope = async () => 'project:' + ((await project)?.project.id ?? target.folder);
        const options = this.projectFileEditorOptions(target.folder, project, load);
        if (opening) {
            opening.claimed = true;
            if (this.pendingTarget?.options.systemPathOpening === opening) this.pendingTarget.options.systemPathOpening = undefined;
        }
        if (this.backend.projectFiles && !opening?.value.workspace)
            return this.openAppBusProjectFile(resource, target, project, load, {...options, recoveryScope: scope});
        const opened = await openProjectFileEditor(this.projects, target, load, {
            ...options, prepared: opening?.value.workspace, recoveryScope: await scope(),
            readingPositions: this.backend.projectFileReadingPositions,
        });
        if (opened.node.type === 'directory') {
            const read = this.showDirectory(resource, {fs: opened.context.context.fs, node: opened.node, signal: load.signal})
                .finally(() => opened.context.release());
            await load.read(() => read); load.check(); return;
        }
        this.editor = opened.editor; this.context = opened.context; this.previewCleanup = opened.previewCleanup;
        if(opened.previewCleanup&&!opened.node.metadata._readOnly&&!opened.node.metadata._disabled&&
            !opening?.value.workspace?.initialFile?.readonly)this.addPreviewUpload();
        this.describeProjectFile(target.path, opened.node);
        if (opened.editor) this.trackProjectFileChanges(target.folder, target.path, (await project)?.project.id,
            changes => observeFileChanges(opened.context.context.fs, {
                relocated: nodes => nodes.forEach(node => changes(node.oldPath, node.newPath)),
                deleted: paths => paths.forEach(path => changes(path)),
            }));
    }

    private async openAppBusProjectFile(resource: string, target: {folder: string; path: string},
        project: Promise<ProjectFolder | null | undefined>, load: ViewLoad,
        options: Omit<ProjectFileEditorOptions, 'recoveryScope'> & {recoveryScope(): Promise<string>}) {
        const buffered: Array<[string, string?]> = [];
        let handleEvent: ((path: string, next?: string) => void) | undefined;
        let ready = false;
        const stop = this.listenProjectFileEvents(target.folder, (path, next) => {
            if (ready) handleEvent?.(path, next);
            else if (target.path === path || target.path.startsWith(path + '/') || buffered.length) buffered.push([path, next]);
        });
        try {
            const route = (path: string) => folderBrowserPath(target.folder) + '/@files' + projectRelativePath(path);
            const [opened, info] = await Promise.all([
                load.read(() => import('./project-file-resource-editor')).then(({openProjectFileResourceEditor}) =>
                    openProjectFileResourceEditor(this.backend.projectFiles!, target.path, load, {...options, route})),
                project,
            ]);
            if (opened.data.kind === 'directory') {
                stop(); await load.read(() => this.showDirectory(resource, {signal: load.signal})); return;
            }
            this.editor = opened.editor; this.previewCleanup = opened.previewCleanup;
            if(opened.previewCleanup&&!opened.data.readonly)this.addPreviewUpload();
            this.describeProjectFile(target.path, opened.data.node);
            this.trackProjectFileChanges(target.folder, target.path, info?.project.id, handler => {handleEvent = handler; return stop;});
            return () => {
                ready = true;
                for (const args of buffered.splice(0)) handleEvent?.(...args);
            };
        } catch (error) {stop(); throw error;}
    }

    private projectFileEditorOptions(folder: string, project: Promise<ProjectFolder | null | undefined>, load: ViewLoad): ProjectFileEditorOptions {
        return {
            mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
            mountWindowList: container => this.tabs.mountWindowList(container),
            factory: async(mount, options) => {
                if(this.studyStorage&&options.contentFormat==='markdown'){
                    const selected=await project;
                    if(selected)options=(await this.projectStudy()).editor(selected.project.id,options);
                    load.check();
                }
                return withUploadButton(this.fileFactory,this.fileUploadControl())(mount, {...options, defaultPluginOptions: {...options.defaultPluginOptions,
                'interaction:ai-chat': {...options.defaultPluginOptions?.['interaction:ai-chat'] as object,
                    association: {projectFolder: folder}}}});
            },
            mount: async () => {
                const selected = await project;
                load.check();
                return this.editorMount(folder, undefined, {project: selected ?? null});
            },
            showBinary: (mount, path, bytes) => this.showBinary(mount, path, bytes),
            deferCleanup: cleanup => this.finishReads(cleanup),
            changed: () => this.refresh(),
            host: { chatFromFile: this.hostContext?.chatFromFile
                ? reference => this.hostContext!.chatFromFile!(reference, {projectFolder: folder}) : undefined,
                openFile: (file, anchor) => this.openLinkedFile(folderBrowserPath(folder) + '/@files' + projectRelativePath(file), anchor),
                toggleSidebar: () => this.toggleSidebar(),
                navigate: request => this.hostContext?.navigate(request) ?? Promise.resolve() },
        };
    }

    private describeProjectFile(path: string, node: FSNode): void {
        this.tabs.setIcon(this.tabs.current!.id, this.sidebarUI!.getResourceIcon(node));
        this.tabs.title(this.tabs.current!.id, path.split('/').pop() || path);
    }

    private async openSystemPath(projectId: string, value: string): Promise<void> {
        const operationId = randomUUID(), started = performance.now(), source = this.active;
        let opening: OpenResourceOptions['systemPathOpening'];
        try {
            if (!this.projects) throw new Error(t('systemPath.unavailable'));
            const target = await resolveSystemPath(this.backend, projectId, value);
            opening = {value:target, claimed:false};
            if (this.closed || !this.visible || this.active !== source) throw new Error(t('systemPath.changed'));
            const route = folderBrowserPath(target.project.path) + '/@files/' + target.path;
            await this.openResource(route, {fileNavigation:'preserve', systemPathOpening:opening});
            if (target.line) await this.navigateSystemLine(route, target.line);
            sidebarLog.info('system.path.open', {operation:'system.path.open',operationId,stage:'open',result:'success',durationMs:performance.now()-started});
        } catch (error) {
            const code = (error as {code?: string}).code;
            sidebarLog.warn('system.path.open', {operation:'system.path.open',operationId,stage:'open',result:'failure',code:typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'PATH_OPEN_FAILED',durationMs:performance.now()-started});
            if (this.active !== source) this.report(error);
            throw error;
        } finally {
            if (opening && !opening.claimed) {
                if (this.pendingTarget?.options.systemPathOpening === opening) this.pendingTarget.options.systemPathOpening = undefined;
                await opening.value.workspace?.dispose();
            }
        }
    }
    private async navigateSystemLine(route: string, line: number): Promise<void> {
        const editor = this.editor;
        if (!editor || this.active !== route) throw new Error(t('systemPath.unavailable'));
        if (editor.getMode() !== 'edit' && editor.isDirty()) throw new Error(t('systemPath.dirty'));
        await editor.switchToMode('edit');
        if (this.closed || this.editor !== editor || this.active !== route) throw new Error(t('systemPath.changed'));
        const offset = systemLineOffset(editor.getText(), line);
        editor.gotoMatch({source:'editor', text:'', context:'', details:{from:offset, to:offset}});
    }
    private async openLinkedFile(path: string, anchor?: string): Promise<void> {
        await this.openResource(path);
        if (anchor) await this.editor?.navigateTo({ elementId: anchor });
    }
    private async openSearchMatch(row: ProjectSearchMatch, query: string): Promise<void> {
        const project = await this.projects?.forFolder(row.folder);
        if (!project || project.project.id !== row.projectId) throw new Error(t('project.search.navigateFailed'));
        if (row.bindingIdentity && row.bindingIdentity !== JSON.stringify(this.projects?.remoteMounts?.list(row.projectId))) throw new Error(t('project.search.navigateFailed'));
        const route = row.kind === 'remote-session' ? remoteSessionPath(row.folder, row.profileId!, row.sessionId!, row.archived)
            : row.kind === 'session' ? row.resourcePath! : folderBrowserPath(row.folder) + '/@files/' + row.path;
        if (row.kind === 'session') {
            const manifest = await this.repository.getManifest(row.sessionId!);
            const owner = await this.projects?.forFolder(manifest.folder);
            if (owner?.project.id !== row.projectId || folderBrowserPath(manifest.folder ?? null) + '/' + manifest.id !== route)
                throw new Error(t('project.search.navigateFailed'));
        }
        await this.openResource(row.kind === 'session' && row.branch ? sessionRoute(route, row.branch) : route);
        const activeId = row.kind === 'session' ? row.sessionId : route;
        if (!this.editor || this.active !== activeId) return;
        if (row.itemId) { await this.editor.navigateTo({elementId: row.kind === 'remote-session' ? 'native-item:' + row.itemId : row.itemId}); return; }
        if (row.kind === 'session') return;
        const editor = this.editor, results = await editor.search(searchKeywords(query)[0] ?? query);
        if (this.editor !== editor || this.active !== activeId) return;
        const offset = row.line ? this.editor.getText().split('\n').slice(0, row.line - 1).reduce((size, line) => size + line.length + 1, 0) : 0;
        const result = results.find(match => match.source === 'editor' && match.details.from >= offset) ?? results[0];
        if (result) this.editor.gotoMatch(result);
    }

    private async fileWindowLabelFor(target: { kind: 'project-files'; folder: string; path: string } | { kind: 'files'; sessionId: string; path: string },
        folder?: string | null): Promise<string> {
        const targetFolder = target.kind === 'project-files' ? target.folder : folder;
        const project = targetFolder ? await this.projectForOpen(targetFolder) : undefined;
        return fileWindowLabel(target.path, project?.project.id ?? (target.kind === 'files' ? target.sessionId : undefined));
    }

    private listenProjectFileEvents(folder: string, changed: (path: string, nextPath?: string) => void): () => void {
        const listener = ({resourceId, projectFile}: ApplicationEventFact) => {
            if (!resourceId || !projectFile || projectFile.action === 'updated') return;
            const old = resolveBrowserTarget(resourceId);
            if (old.kind !== 'project-files' || old.folder !== folder) return;
            if (projectFile.action === 'deleted') {changed(old.path); return;}
            if (!projectFile.nextPath) return;
            const next = resolveBrowserTarget(projectFile.nextPath);
            if (next.kind === 'project-files' && next.folder === folder) changed(old.path, next.path);
        };
        this.projectFileListeners.add(listener);
        return () => this.projectFileListeners.delete(listener);
    }

    private trackProjectFileChanges(folder: string, path: string, projectId: string | undefined,
        observe: (changed: (path: string, nextPath?: string) => void) => () => void): void {
        const editor = this.editor, tab = this.tabs.current!;
        this.fileRenameCleanup = observe((oldPath, newPath) => {
            if (path !== oldPath && !path.startsWith(oldPath + '/')) return;
            if (newPath === undefined) {
                if (!editor?.isDirty()) void this.tabs.close(tab.id, false).catch(error => this.report(error));
                return;
            }
            path = newPath + path.slice(oldPath.length);
            const filename = path.split('/').pop()!;
            editor?.updateNodeId?.(path);
            editor?.setTitle?.(buildRenamedFilename(filename, filename).title);
            const next = folderBrowserPath(folder) + '/@files' + projectRelativePath(path);
            const selected = this.tabs.current === tab;
            this.tabs.location(tab.id, path);
            this.tabs.rename(tab.id, next, filename, tab.defaultLabel ? fileWindowLabel(path, projectId) : undefined);
            if (tab.value) tab.value.active = next;
            if (selected) { this.active = next; if (this.visible) this.onSelect(next, 'replace'); }
            this.scheduleRefresh('file-rename');
        });
    }

    private remoteAgentControls(folder?: string | null, initialProject?: SessionOpenView['project']): import('@nestos/llm-ui-adapter/contracts').RemoteAgentControls | undefined {
        if (!folder || !this.projects?.remoteMounts) return;
        const projects = this.projects;
        const catalog = remoteDraftCatalog(projects, folder, initialProject);
        return {...catalog, send: async (id, text, nativeSelection, files) => {
            if (!(await catalog.list()).some(p => p.id === id)) throw new Error(t('toolbox.unavailable'));
            const [connectionId, serverProjectId, profileId] = JSON.parse(decodeURIComponent(id.slice('remote:'.length))) as [string, string, string];
            const project = await projects.forFolder(folder);
            if (!project) throw new Error(t('toolbox.unavailable'));
            await this.openResource(remoteSessionPath(project.path, profileId) + '/@new', {initialInputState: {text}});
            const grant = projects.remoteMounts!.list(project.project.id).find(m => m.at === '/');
            if (grant?.connectionId !== connectionId || grant.serverProjectId !== serverProjectId) throw new Error(t('toolbox.unavailable'));
            if (!this.editor?.commands.sendMessage) throw new Error('Remote conversation editor unavailable');
            if (await this.editor.commands.sendMessage({text, ...(files?.length ? {files} : {}), ...(nativeSelection ? {nativeSelection} : {})}) === false) throw new Error(t('toolbox.unavailable'));
        }};
    }
    private isRemoteProject(project: ProjectFolder): boolean {
        return project.project.source?.kind === 'remote' || !!this.projects?.remoteMounts?.list(project.project.id).some(mount => mount.at === '/');
    }
    private refreshRoomList(projectId: string): void {
        if (!this.backend.listRooms || !this.resourceNavigationVisible || !this.visible || this.closed) return;
        if (this.roomListPending.has(projectId)) return;
        this.roomListPending.add(projectId);
        this.roomListDirty.delete(projectId);
        const before = this.roomLists.get(projectId);
        void this.backend.listRooms(projectId).then(rooms => {
            if (!this.closed && this.roomLists.get(projectId) === before && !this.roomListDirty.has(projectId)) {
                this.roomLists.set(projectId, rooms); this.sidebarUI?.refreshList();
            }
        }, error => {if (!this.closed) this.report(error);}).finally(() => {
            this.roomListPending.delete(projectId);
            if (this.roomListDirty.has(projectId) && this.projectNavigation?.currentProject()?.project.id === projectId) this.refreshRoomList(projectId);
        });
    }
    private acceptRoomSummaries({project, rooms}: SessionDirectoryView): void {
        if (!project || !rooms || rooms.errorCode) return;
        this.roomListDirty.delete(project.project.id);
        this.roomLists.set(project.project.id, rooms.items);
        this.sidebarUI?.refreshList();
    }
    private invalidateRoomIndex(projectId: string): void {
        ++this.roomIndexRevision;
        if (this.roomLists.has(projectId) || this.roomListPending.has(projectId)) this.roomListDirty.add(projectId);
        this.tagDrawer?.invalidate();
        const tab = this.tabs.current;
        if (tab && this.roomDirectories.get(tab.panel) === projectId && this.active === tab.id) this.scheduleRefresh('room-index');
        else if (this.projectNavigation?.currentProject()?.project.id === projectId) this.refreshRoomList(projectId);
    }

    private async openRoom(id: string, route: RoomRoute,reload=false): Promise<void> {
        this.onBeforeNavigate?.(); ++this.openIntent; this.cancelViewLoad();
        const load = this.viewLoads.begin(), projects = this.projects;
        if (!projects || !this.backend.readRoom || !this.backend.listRooms || !this.backend.roomTargets || !this.backend.roomMentions || !this.backend.previewRoomReferences || !this.backend.changeRoom) throw new Error(t('toolbox.unavailable'));
        let origin: WorkbenchTab<RetainedEditor> | undefined, candidate: WorkbenchTab<RetainedEditor> | undefined;
        const work = this.tail.then(async () => {
            origin = this.tabs.current;
            await this.leaveEditor(); load.check();
            const selected = this.projectNavigation?.currentProject();
            const owner = selected?.project.id === route.projectId ? selected : await load.read(() => projects.get(route.projectId));
            const tab = candidate = await this.tabs.open(id, t('room.list'), false, true);
            load.check(); this.setRemoteFileAvailability(false);
            if (tab.value && reload) {await this.disposeTab(tab);tab.value=undefined;}
            if (tab.value) {
                await this.restoreEditor(tab.value);
                await load.read(() => this.roomPages.get(id)!.activate());
            } else await this.mountRoom(tab, route, owner, load);
            load.check();
            await this.tabs.commitDefault(tab, route.chain ? 'room-chain-' + (route.source?id:(route.chainId ?? route.projectId)) + (route.branchId ? '-'+route.branchId : '')+(route.invocationId?'-'+route.invocationId:'')
                : route.roomId ? 'room-' + route.roomId : 'rooms-' + route.projectId);
            candidate = undefined;
            if (selected?.project.id !== route.projectId) this.scheduleNavigation(folderBrowserPath(owner.path), {project: owner}, false);
            this.onSelect(id);
        }).catch(async error => {
            if (candidate) await this.restoreFailedWindow(candidate, origin);
            else if (origin?.value && !this.editor) await this.restoreEditor(origin.value);
            if (!load.signal.aborted) throw error;
        });
        this.tail = work.catch(() => {});
        await work;
    }
    private async selectRoomBranch(projectId: string, roomId: string, branchId: string): Promise<void> {
        const {readRoom, changeRoom} = this.backend;
        if (!readRoom || !changeRoom) throw new Error(t('toolbox.unavailable'));
        const scope = {projectId, roomId, operationId: randomUUID()};
        const room = await readRoom(scope);
        if (room.activeBranchId !== branchId) await changeRoom({...scope, operationId: randomUUID(), kind: 'branch.switch',
            revision: room.revision, branchId});
        await this.openResource(roomPath(projectId, roomId), {reload: true, fromSidebar: true});
    }

    private async mountRoom(tab: WorkbenchTab<RetainedEditor>, route: RoomRoute, owner: ProjectFolder, load: ViewLoad): Promise<void> {
        if (route.chain) return this.mountRoomChain(tab, route, owner, load);
        let initial:RoomView|undefined;
        if (route.roomId) {
            const {roomId,projectId}=route,backend=this.backend;
            initial=await load.read(()=>backend.readRoom!({roomId,projectId,operationId:randomUUID()})).catch(error=>{
                if ((error as {code?:string}).code!=='ROOM_NOT_FOUND' || !backend.roomWorkflows) throw error;
                return undefined;
            });
            if (initial?.workflow && initial.workflow.stageCount>1) return this.mountRoomChain(tab,
                {projectId,chain:true,chainId:initial.workflow.runId,branchId:initial.workflow.branchId},owner,load);
            if (!initial) {
                const view=await load.read(()=>backend.roomWorkflows!.readBranch({projectId,runId:roomId,operationId:randomUUID()}));
                return this.mountRoomChain(tab,{projectId,chain:true,chainId:roomId,branchId:view.branch.branchId},owner,load,view);
            }
        }
        const [{RoomPage}] = await load.read(() => Promise.all([
            import('../rooms/page'),
            import('@nestos/common').then(m => m.ensureLocaleDomain('room')),
        ]));
        const page = new RoomPage({...this.roomOptions(route.projectId,owner),roomId:route.roomId,initial});
        this.roomPages.set(tab.id, page);
        this.active = tab.id;
        this.previewCleanup = () => {this.roomPages.delete(tab.id); return page.destroy();};
        this.tabs.setIcon(tab.id, ACTION_ICONS.room);
        this.tabs.context(tab.id, owner.displayName ?? owner.name);
        this.tabs.location(tab.id, owner.path);
        this.retainEditor();
        await load.read(() => page.mount(tab.panel));
    }
    private roomOptions(projectId:string,owner:ProjectFolder):RoomPageOptions {
        const open=(roomId:string)=>this.openResource(roomPath(projectId,roomId));
        return {projectId,backend:this.backend as RoomBackend,workflow:this.backend.roomWorkflows,open,
            observeUpdates:(id,listener)=>this.watchRoom(roomPath(projectId,id),listener),
            navigation:{openRoom:open,openAdvanced:()=>this.openResource(roomChainPath(projectId)),
                openRun:(run,branch)=>this.openResource(roomChainPath(projectId,run,branch),{reload:true})},
            openNative: (profile, session) => this.openResource(remoteSessionPath(owner.path, profile, session)),
            changed: room => {
                this.tabs.title(roomPath(projectId, room.id), room.settings.title);
                if (room.workflow?.stageCount && room.workflow.stageCount>1 || room.workflow?.lifecycleMode==='bounded_stage') return;
                this.acceptRoomSummary(projectId, {id: room.id, title: room.settings.title, createdAt: room.createdAt,
                    updatedAt: room.updatedAt,managed:!!room.workflow,branches: room.branches?.filter(branch => branch.id !== 'main')});
            }};
    }
    private watchRoom(path:string,listener:()=>void):()=>void {
        const listeners=this.roomListeners.get(path) ?? new Set<()=>void>();
        listeners.add(listener);
        this.roomListeners.set(path,listeners);
        return ()=>{listeners.delete(listener);if (!listeners.size) this.roomListeners.delete(path);};
    }
    private async mountRoomChain(tab: WorkbenchTab<RetainedEditor>, route: RoomRoute, owner: ProjectFolder, load: ViewLoad,
        initial?:Awaited<ReturnType<RoomWorkflowOperatorPort['readBranch']>>): Promise<void> {
        const [{RoomChainPage}] = await load.read(() => Promise.all([
            import('../rooms/chain-page'),
            import('@nestos/common').then(m => m.ensureLocaleDomain('room')),
        ]));
        const backend = this.backend;
        if (!backend.roomChains || !backend.changeRoomChain || !backend.listRooms || !backend.roomTargets || !backend.readRoom)
            throw new Error(t('toolbox.unavailable'));
        const room=this.roomOptions(route.projectId,owner);
        const page = new RoomChainPage({...route,initial,changed:()=>this.invalidateWorkflowLists(route.projectId),openRoom:room.open,
            renderRoom: async (id, readOnly) => {
                const [{RoomPage}] = await Promise.all([
                    import('../rooms/page'),
                    import('@nestos/common').then(m => m.ensureLocaleDomain('room')),
                ]);
                return new RoomPage({...room, roomId: id, readOnly, changed: () => {}});
            },
            openNative:(profile,session)=>this.openResource(remoteSessionPath(owner.path,profile,session)),backend: {blackboard:backend.blackboard,roomWorkflows:backend.roomWorkflows,roomChains: backend.roomChains, changeRoomChain: backend.changeRoomChain,
            readRoom: backend.readRoom, listRooms: backend.listRooms, roomTargets: backend.roomTargets, discussionGroups: backend.discussionGroups},
            open: (id,branch) => this.openResource(roomChainPath(route.projectId, id,branch), {fromSidebar: true}),
            title: title => this.tabs.title(tab.id, title),
        });
        this.roomPages.set(tab.id, page);
        this.active = tab.id;
        this.previewCleanup = () => {this.roomPages.delete(tab.id); return page.destroy();};
        this.tabs.title(tab.id, t('room.chain.title'));
        this.tabs.setIcon(tab.id, ACTION_ICONS.room);
        this.tabs.context(tab.id, owner.displayName ?? owner.name);
        this.tabs.location(tab.id, owner.path);
        this.retainEditor();
        await load.read(() => page.mount(tab.panel));
    }
    private acceptRoomSummary(projectId: string, room: RoomSummary): void {
        const current = this.roomLists.get(projectId);
        const previous = current?.find(item => item.id === room.id);
        if (previous?.title === room.title && previous.createdAt === room.createdAt && previous.updatedAt === room.updatedAt
            && JSON.stringify(previous.branches) === JSON.stringify(room.branches)) return;
        ++this.roomIndexRevision;
        if (!current) this.roomListDirty.add(projectId);
        const activityAt = room.updatedAt ? undefined : previous?.activityAt;
        this.roomLists.set(projectId, [...(current ?? []).filter(item => item.id !== room.id), {...room, activityAt}]);
        this.sidebarUI?.refreshList();
    }

    private async openProjectDream(id: string): Promise<void> {
        const dream = this.projectDream, projects = this.projects;
        if (!dream || !projects) throw new Error(t('toolbox.unavailable'));
        const projectId = projectIdFromDreamResource(id);
        const operationId = randomUUID(), started = performance.now();
        const intent = ++this.openIntent;
        this.onBeforeNavigate?.(); this.cancelViewLoad();
        const load = this.viewLoads.begin();
        let origin: WorkbenchTab<RetainedEditor> | undefined, candidate: WorkbenchTab<RetainedEditor> | undefined;
        const work = this.tail.then(async () => {
            origin = this.tabs.current;
            await this.leaveEditor(); load.check();
            const project = this.projectNavigation?.currentProject();
            const owner = project?.project.id === projectId ? project : await load.read(() => projects.get(projectId));
            const tab = await this.tabs.open(id, t('dream.title'), false, true);
            candidate = tab;
            load.check();
            this.setRemoteFileAvailability(false);
            if (tab.value) await this.restoreEditor(tab.value);
            else {
                const [{DreamPage}] = await load.read(() => Promise.all([
                    import('../dream/page'),
                    import('@nestos/common').then(m => m.ensureLocaleDomain('dream')),
                ]));
                const page = new DreamPage(dream.service, projects, dream.openSession, dream.openTask, dream.openDecision, owner, dream.harness);
                this.active = id; this.previewCleanup = () => page.destroy();
                this.tabs.context(id, owner.displayName ?? owner.name);
                this.tabs.location(id, owner.path);
                this.retainEditor();
                await load.read(() => page.mount(tab.panel));
                const scopes = this.createContentScopes(owner, 'dream');
                tab.panel.prepend(scopes.element);
                tab.subscriptions.push(() => scopes.destroy());
            }
            load.check();
            await this.tabs.commitDefault(tab, 'dream-' + encodeURIComponent(projectId));
            reportWindowOpen('dream', operationId, started);
            candidate = undefined;
            if (this.closed || intent !== this.openIntent) return;
            if (project?.project.id !== projectId) this.scheduleNavigation(folderBrowserPath(owner.path), {project: owner}, false);
            this.onSelect(id);
        }).catch(async error => {
            if (candidate) await this.restoreFailedWindow(candidate, origin);
            else if (origin?.value && !this.editor) await this.restoreEditor(origin.value);
            if (!load.signal.aborted) {
                reportWindowOpen('dream', operationId, started, {error});
                throw error;
            }
        });
        this.tail = work.catch(() => {});
        await work;
    }
    private managementSessionMenu(id: string, title: string, defaults: MenuItem<VFSNodeUI>[]): MenuItem<VFSNodeUI>[] {
        const options = this.management!;
        const readActions = defaults.filter(entry => 'id' in entry && ['export', 'favorite'].includes(entry.id));
        if (!options.canOperate) return readActions;
        return [
            ...readActions,
            {id: 'rename', label: t('superadmin.session.rename'), onClick: async () => {
                const name = (await globalThis.prompt(t('superadmin.session.promptRename'), title))?.trim();
                if (name && name !== title) await this.changeManagementSession('rename', id, () => options.port.renameSession(id, name));
            }},
            {id: 'archive', label: t('superadmin.session.archive'), onClick: () => this.changeManagementSession('archive', id,
                async operationId => (await import('../superadmin/archive')).setManagementArchive(options.port, id, true, operationId))},
            {id: 'delete', label: t('project.deleteSessionTree'), onClick: async () => {
                await this.confirmRemoveSessions([folderBrowserPath((await this.getSessionManifest(id)).folder) + '/' + id]);
            }},
        ];
    }
    private async changeManagementSession(operation: 'rename' | 'archive' | 'delete', id: string,
        commit: (operationId: string) => Promise<unknown>): Promise<void> {
        if (!await this.commitManagementSessionChange(operation, id, commit)) return;
        await this.refreshManagementSessionList();
    }
    private async retrySessionDeletions(): Promise<void> {
        const pending = await this.repository.pendingSessionDeletions();
        const managed = pending.filter(row => this.inRoot(folderBrowserPath(row.folder))).map(row => row.id);
        const ordinary = pending.filter(row => !this.inRoot(folderBrowserPath(row.folder))).map(row => row.id);
        if (managed.length) await this.removeManagementSessions(managed, false, ordinary);
        else await this.removeSessions(ordinary);
    }
    private async removeManagementSessions(ids: readonly string[], refreshFromTagDrawer = false, ordinary: readonly string[] = []): Promise<boolean> {
        await this.refreshRootAccess(true);
        if (!this.management?.canOperate) throw new FSError('EACCES', t('superadmin.denied'));
        const {port} = this.management;
        if (!port.requestSessionDeletions || ordinary.length && !this.lifecycle.requestSessionDeletions)
            throw new FSError('ECAPABILITY', t('project.deletionRejected'));
        this.deletionBatches++;
        this.viewRefresh.pause();
        let accepted = false;
        const markAccepted = () => {accepted = true;};
        try {
            await this.acceptSessionDeletionBatch(ids, port.requestSessionDeletions.bind(port), markAccepted);
            if (ordinary.length) await this.acceptSessionDeletionBatch(ordinary, undefined, markAccepted);
            return accepted;
        } catch (error) {
            if (!accepted) throw error;
            this.report(error);
            return true;
        } finally {
            this.deletionBatches--;
            if (accepted) await this.refreshManagementSessionList(refreshFromTagDrawer);
        }
    }
    private async commitManagementSessionChange(operation: 'rename' | 'archive' | 'delete', id: string,
        commit: (operationId: string) => Promise<unknown>): Promise<boolean> {
        const operationId = randomUUID(), started = performance.now();
        const fields = () => ({operation, operationId, sessionId: id, stage: 'commit', durationMs: Math.round(performance.now() - started)});
        try {
            await commit(operationId);
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            sidebarLog.warn('management.session.change', {...fields(), result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : 'MANAGEMENT_SESSION_CHANGE_FAILED'});
            this.report(error);
            return false;
        }
        sidebarLog.info('management.session.change', {...fields(), result: 'success'});
        if (operation === 'delete') await this.closeDeletedSessionTabs(id).catch(error => this.report(error));
        return true;
    }
    private canArchiveTagEntry(entry: {kind: string; path: string}): boolean {
        if (entry.kind === 'swarm') {
            const route = roomRoute(entry.path);
            if (route?.chainId && route.branchId && !route.invocationId) return Boolean(this.backend.roomWorkflows);
            return Boolean(route?.roomId && !route.branchId && !route.chainId && this.backend.changeRoom);
        }
        if (entry.kind !== 'session') return false;
        const target = resolveBrowserTarget(entry.path);
        if (target.kind === 'remote') return Boolean(target.profileId && target.nativeSessionId && !target.draft);
        if (target.kind !== 'session') return false;
        return this.inRoot(entry.path) ? Boolean(this.management?.canOperate) : true;
    }

    private async archiveTagEntries(entries: readonly {kind: string; path: string}[], archived: boolean): Promise<void | false> {
        const targets = entries.filter(entry => this.canArchiveTagEntry(entry));
        if (!targets.length) return false;
        const sessions = await this.sessionsReady;
        let changed = false;
        for (const entry of targets) {
            if (await this.archiveSingleTagEntry(entry, archived, sessions)) changed = true;
        }
        if (!changed) return false;
        this.scheduleRefresh('session-archive');
    }

    private async archiveSingleTagEntry(entry: {kind: string; path: string}, archived: boolean,
        sessions: Awaited<typeof this.sessionsReady>): Promise<boolean> {
        const kind = archived ? 'archive' : 'unarchive';
        if (entry.kind === 'swarm') {
            const route = roomRoute(entry.path);
            if (route?.chainId && route.branchId && this.backend.roomWorkflows) {
                await this.backend.roomWorkflows.change({projectId: route.projectId, runId: route.chainId, branchId: route.branchId, operationId: randomUUID(), kind});
                return true;
            }
            if (!route?.roomId || !this.backend.changeRoom) return false;
            await this.backend.changeRoom({projectId: route.projectId, roomId: route.roomId, operationId: randomUUID(), kind});
            return true;
        }
        const target = resolveBrowserTarget(entry.path);
        if (target.kind === 'remote' && target.profileId && target.nativeSessionId) {
            await this.backend.manageRemoteSession(target.folder, target.profileId, target.nativeSessionId, {kind}, {signal: this.dialogs.signal, timeoutMs: 30_000});
            return true;
        }
        if (target.kind !== 'session') return false;
        if (this.inRoot(entry.path)) {
            return Boolean(this.management?.canOperate && await this.commitManagementSessionChange('archive', target.sessionId,
                async operationId => (await import('../superadmin/archive')).setManagementArchive(this.management!.port, target.sessionId, archived, operationId)));
        }
        if (!sessions.archive) return false;
        await sessions.archive(target.sessionId, archived);
        return true;
    }

    private async refreshManagementSessionList(refreshFromTagDrawer = false): Promise<void> {
        if (!refreshFromTagDrawer) this.tagDrawer?.invalidate();
        this.scheduleRefresh('management-session');
        await this.viewRefresh.settle();
    }
    private managementPageTitle(id: 'resources' | 'schedules' | 'archive'): string {
        return id === 'archive' ? t('superadmin.session.showArchived') : t(`superadmin.nav.${id}`);
    }
    private async openManagementPage(id: 'resources' | 'schedules' | 'archive'): Promise<void> {
        const options = this.management!;
        ++this.openIntent; this.onBeforeNavigate?.(); this.cancelViewLoad();
        const load = this.viewLoads.begin();
        const work = this.tail.then(async () => {
            const origin = this.tabs.current;
            await this.leaveEditor(); load.check();
            const resource = '@root/' + id;
            const tab = await this.tabs.open(resource, this.managementPageTitle(id), false, true);
            try {
                if (tab.value) await this.restoreEditor(tab.value);
                else {
                    const report = (error: unknown) => this.report(error);
                    const {mountManagementArchive, mountManagementPage} = await load.read(() => import('../superadmin/management-pages'));
                    const cleanup = id === 'archive' ? await mountManagementArchive(tab.panel, options, session => this.openResource(session), report)
                        : await mountManagementPage(tab.panel, id, options, report);
                    this.previewCleanup = cleanup; this.active = resource;
                    this.retainEditor();
                }
                load.check(); this.tabs.publishCandidate(tab);
                this.onSelect(resource);
            } catch (error) {
                await this.restoreFailedWindow(tab, origin);
                if (!load.signal.aborted) throw error;
            }
        });
        this.tail = work.catch(() => {});
        await work;
    }
    private async restoreFailedWindow(tab: WorkbenchTab<RetainedEditor>, origin?: WorkbenchTab<RetainedEditor>): Promise<boolean> {
        if (this.tabs.current === tab && !tab.value && (this.editor || this.previewCleanup)) this.retainEditor();
        if (!await this.tabs.discardCandidate(tab, origin)) return false;
        this.setRemoteFileAvailability(false);
        if (origin?.value && this.tabs.current === origin) await this.restoreEditor(origin.value);
        return true;
    }
    private async openAgentSettings(agentId: string): Promise<void> {
        ++this.openIntent; this.onBeforeNavigate?.(); this.cancelViewLoad(); const load = this.viewLoads.begin();
        const work = this.tail.then(async () => {
            await this.leaveEditor(); load.check();
            const id = '@agent/' + encodeURIComponent(agentId), tab = await this.tabs.open(id, t('toolbox.agents'), false);
            if (tab.value) {await this.restoreEditor(tab.value); this.onSelect(id); return;}
            this.sidebarLayout.selectView('agents');
            const mount = document.createElement('div'); mount.className = 'session-detail agent-workspace-editor'; tab.panel.append(mount);
            const editor = await this.createAgentSettingsEditor(agentId, mount, load.signal);
            try {load.check();} catch (error) {await editor.destroy(); mount.remove(); throw error;}
            this.editor = editor; this.active = id; this.activeBranch = undefined;
            this.tabs.context(id, t('toolbox.agents')); this.tabs.setIcon(id, ENTITY_ICONS.agent);
            this.tabs.bind(tab, editor); this.retainEditor(this.viewLoads.detach(load)); this.onSelect(id);
        });
        this.tail = work.catch(() => {}); await work;
    }
    private async createAgentSettingsEditor(agentId: string, mount: HTMLElement, signal: AbortSignal): Promise<IEditor> {
        if (!this.agentOptions || !this.projects) throw new Error(t('toolbox.unavailable'));
        const projects = this.projects;
        const [{mountAgentProjectSettings}] = await Promise.all([import('./agent-project-settings')]);
        const mountSettings: NonNullable<EditorOptions['mountSettings']> = element => mountAgentProjectSettings(element, agentId, projects,
            this.agentProjects, projectId => this.showAgentSessions(agentId, projectId), project => {
                if (!agentId.startsWith('remote:')) return true;
                const [connection] = JSON.parse(agentId.slice(7)) as string[];
                return !!projects.remoteMounts?.list(project.project.id).some(item => item.at === '/' && item.connectionId === connection);
            }, !agentId.startsWith('remote:'));
        if (agentId.startsWith('remote:')) {
            const [{RemoteAgentDetailsEditor}, view] = await Promise.all([import('../toolbox/RemoteAgentDetailsEditor'), this.agentCatalog.get()]);
            const editor = new RemoteAgentDetailsEditor(mount, view.inventory, {target: {kind: 'file', path: '/@remote/' + encodeURIComponent(agentId) + '.agent'},
                signal, hostContext: this.hostContext, mountSettings}, projects);
            await editor.init(mount); return editor;
        }
        const definition = await this.agentOptions.read(agentId);
        if (!definition) throw new Error(t('toolbox.unavailable'));
        this.tabs.title('@agent/' + encodeURIComponent(agentId), definition.name);
        const {createAgentScopeEditor} = await import('./agent-scope-editor');
        return createAgentScopeEditor(mount, agentId, this.backend, projects, (container, mountSettings) => this.agentOptions!.createEditor(container, {target: {kind: 'entity', entityType: 'agent', id: agentId}, signal,
            initialContent: JSON.stringify(definition), title: definition.name, hostContext: this.hostContext, mountSettings,
            mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
            mountCompactNavigation: container => this.tabs.mountCompactNavigation(container, t('toolbox.agents'), () => this.toggleSidebar()),
            onStartConversation: () => this.startAgentDraft(agentId)}), () => this.agentDrawer?.invalidate(), () => this.showAgentSessions(agentId, this.agentProjectId));
    }
    private async showAgentSessions(agentId: string, projectId?: string): Promise<void> {
        const configured = projectId ?? await this.agentProjects.read(agentId);
        const project = configured ? await this.projects!.get(configured) : await this.projects!.getDefaultProject() ?? await this.projects!.personal();
        this.sidebarLayout.selectView('navigation');
        await this.setAgentFilter(agentId);
        await this.openResource(folderBrowserPath(project.path), {reload: true});
    }
    private async setAgentFilter(agentId?: string): Promise<void> {
        if (this.agentFilter === agentId) return;
        if (!this.browser?.setSessionFilter) throw new Error(t('toolbox.unavailable'));
        await this.browser.setSessionFilter(agentId); if (this.closed) return;
        this.agentFilter = agentId; this.agentFilterBar.replaceChildren(); this.agentFilterBar.hidden = !agentId;
        this.searchPanel?.setSessionFilter(agentId);
        if (agentId) {
            const name = agentId.startsWith('remote:') ? (await this.agentCatalog.get()).inventory.remoteAgents.get(agentId)?.name
                : (await this.agentOptions?.read(agentId))?.name;
            const text = document.createElement('span'); text.textContent = t('agentWorkspace.sessionFilter', {name: name ?? agentId});
            this.agentFilterBar.append(text); this.actionButton(this.agentFilterBar, t('agentWorkspace.clearFilter'), async () => {
                await this.setAgentFilter(); const path = this.projectNavigation?.currentProject()?.path;
                if (path) await this.openResource(folderBrowserPath(path), {reload: true});
            });
        }
        await this.sidebarUI?.refresh();
    }
    private async startAgentDraft(agentId: string): Promise<void> {
        const operationId = randomUUID(), started = performance.now(), operation = 'agent.chat.open';
        const intent = ++this.openIntent, origin = this.tabs.current, scope = this.getNavigationScope();
        const current = () => !this.closed && this.visible && intent === this.openIntent;
        let stage = 'project.resolve';
        agentLog.info('agent.chat.started', {operation, operationId, stage});
        try {
            this.onBeforeNavigate?.();
            const project = await this.agentDraftProject(agentId);
            if (!current()) return;
            stage = 'project.validate';
            if (!(await this.filterProjectAgents(project.project.id, [agentId])).length) throw new Error(t('agentWorkspace.scopeDenied'));
            stage = 'draft.open';
            await this.startSessionDraft(folderBrowserPath(project.path), undefined, agentId, undefined, current);
            if (!current() || !this.active?.startsWith('draft:')) return;
            this.projectNavigation?.selectScope(folderBrowserPath(project.path));
            const layout = this.container.closest<HTMLElement>('.mm-layout');
            if (layout) layout.dataset.mobileView = 'detail';
            agentLog.info('agent.chat.completed', {operation, operationId, stage, outcome: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            agentLog.error('agent.chat.failed', {operation, operationId, stage, outcome: 'failure',
                code: stage === 'project.validate' ? 'AGENT_PROJECT_INCOMPATIBLE' : stage === 'draft.open' ? 'AGENT_DRAFT_OPEN_FAILED' : 'AGENT_PROJECT_UNAVAILABLE',
                errorType: error instanceof Error ? error.name : typeof error, durationMs: Math.round(performance.now() - started)});
            if (current()) await this.restoreAgentLaunch(origin, scope);
            throw error;
        }
    }
    private async filterProjectAgents(projectId: string | undefined, ids: string[]): Promise<string[]> {
        if (!this.backend.readAgentProjectScopes) return ids;
        const scopes = await this.backend.readAgentProjectScopes(ids);
        return ids.filter(id => scopes[id]?.kind !== 'selected' || !!projectId &&
            (scopes[id] as {projectIds: string[]}).projectIds.includes(projectId));
    }
    private async agentDraftProject(agentId: string): Promise<ProjectFolder> {
        const current = this.projectNavigation?.currentProject(); if (current) return current;
        const configured = await this.agentProjects.read(agentId);
        return (configured ? await this.projects!.get(configured) : await this.projects!.getDefaultProject()) ?? await this.projects!.personal();
    }
    private async restoreAgentLaunch(origin: WorkbenchTab<RetainedEditor> | undefined, scope: string): Promise<void> {
        if (!origin?.value || this.tabs.get(origin.id) !== origin) return;
        const failed = this.tabs.current;
        this.tabs.activate(origin.id); await this.restoreEditor(origin.value);
        if (failed && failed !== origin && !failed.value) await this.tabs.close(failed.id, false);
        await this.restoreNavigationScope(scope);
        this.onSelect(origin.id, 'replace');
    }
    private draftPresentation(project: ProjectFolder): Pick<import('@nestos/llm-ui-adapter/contracts').SessionDraftControls, 'scope' | 'executorScope' | 'promptHarness'> {
        return {promptHarness: this.isRemoteProject(project), executorScope: this.isRemoteProject(project) ? 'remote' : 'local', scope: {
            id: project.project.id, label: project.displayName ?? project.name,
            choices: async () => (await this.projects!.list()).map(item => ({id: item.project.id, label: item.displayName ?? item.name,
                disabled: !!sessionCreationReason(this.projects!, item.project.id)})),
            select: async (id, selectedAgent, preferences) => {
                const target = await this.projects!.get(id);
                const localAgent = !this.isRemoteProject(target) && !selectedAgent?.startsWith('remote:') ? selectedAgent : undefined;
                await this.startSessionDraft(folderBrowserPath(target.path), undefined, preferences ? undefined : localAgent, preferences);
                this.projectNavigation?.selectScope(folderBrowserPath(target.path));
            },
        }};
    }
    private nativeSessionActions(id: string, target: Extract<ReturnType<typeof resolveBrowserTarget>, {kind: 'remote'}>,
        title: string, capability: unknown) {
        const selected = target.archived && this.backend.requestArchivedNativeDeletion && remoteRemovalItems([
            {id: remoteSessionPath(target.folder, target.profileId, target.nativeSessionId, true), metadata: {custom: {nativeManagement: capability}}},
        ]);
        return nativeSessionMenu(this.backend.manageRemoteSession, target, title, capability, this.dialogs.signal,
            () => this.tabs.close(id, false), async (command, resultTitle, deletedSessionIds) => {
                if (command.kind === 'delete') await this.closeManagedSessionTabs(target, 'delete', deletedSessionIds);
                else this.tabs.title(id, resultTitle);
                await this.sidebarUI?.refresh().catch(error => this.report(error));
                const next = command.kind === 'delete' ? remoteSessionPath(target.folder, target.profileId, undefined, target.archived)
                    : remoteSessionPath(target.folder, target.profileId, target.nativeSessionId, command.kind === 'rename' ? target.archived : command.kind === 'archive');
                await this.openResource(next, {reload: command.kind !== 'delete'}).catch(error => this.report(error));
            }, error => this.report(error), selected ? () => this.deleteArchivedSessions({local: [], remote: selected}) : undefined);
    }
    private mountNativeSessionMenu(container: HTMLElement, tab: WorkbenchTab<RetainedEditor>,
        target: Extract<ReturnType<typeof resolveBrowserTarget>, {kind: 'remote'}>, project: ProjectFolder): () => void {
        const path = remoteSessionPath(target.folder, target.profileId, target.nativeSessionId, target.archived);
        const releaseActions = mountNativeSessionActions(container, async signal => {
            const node = await this.browser?.fs.driver.getNode(path, {signal});
            return this.nativeSessionActions(tab.id, target, tab.title, node?.metadata?.nativeManagement);
        });
        const releaseLoop = this.createLoopFromSession && this.mountLoopSourceAction(container,
            {projectId: project.project.id, profileId: target.profileId!, sessionId: target.nativeSessionId!});
        return () => {releaseActions(); releaseLoop?.();};
    }
    private mountLoopSourceAction(container: HTMLElement, source: KanbanDecisionSourceSession): () => void {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = t('kanban.createLoopFromSession');
        button.onclick = () => {
            button.disabled = true;
            void this.createLoopFromSession!(source).catch(error => this.report(error)).finally(() => {button.disabled = false;});
        };
        container.append(button);
        return () => button.remove();
    }
    private mountManagementMenu(container: HTMLElement, sessionId: string, branch: string, title: string): () => void {
        const buttons: HTMLButtonElement[] = [];
        const {mcpGrants, canOperate, port} = this.management!;
        if (canOperate && this.backend.roomChains && this.backend.changeRoomChain) {
            const chains = this.actionButton(container, t('room.chain.title'),
                () => this.openResource(this.backend.roomWorkflows ? sessionRoomChainPath(sessionId, branch) : roomChainPath(SUPERADMIN_PROJECT_ID), {fromSidebar: true}));
            chains.dataset.action = 'open-management-room-chains';
            buttons.push(chains);
        }
        if (mcpGrants) {
            const access = this.actionButton(container, t('mcpGrants.title'), async () => {
                const {showMcpGrants} = await import('../superadmin/mcp-grants');
                return showMcpGrants({mcpGrants, port, canOperate, sessionId, branch, title}, this.dialogs.signal);
            });
            access.dataset.action = 'open-mcp-grants';
            buttons.push(access);
        }
        return () => buttons.forEach(button => button.remove());
    }
    private async localEditorOptions(prepared: SessionOpenView, context: FileSystemContextOwner, assets: FileSystemView,
        branch?: string, initialInputState?: EditorOptions['initialInputState'], signal?: AbortSignal,
        initialSubmission?: SessionSubmission): Promise<EditorOptions> {
        const manifest = prepared.manifest, id = manifest.id, project = prepared.project, scope = project;
        const root = project?.project.id === SUPERADMIN_PROJECT_ID;
        let displayedTitle = manifest.title;
        if (root) await Promise.all([this.refreshRootAccess(), ensureLocaleDomain('superadmin')]);
        return {signal, saveProjectAttachment: root ? undefined : this.projectAttachmentWriter(project), filterExecutors: ids => this.filterProjectAgents(project?.project.id, ids),
            mountMoreMenu: container => {
                const releaseInfo = this.familyActions?.mount(container, manifest, project?.project.id, root);
                const releaseManagement = root && this.management
                    ? this.mountManagementMenu(container, id, branch ?? manifest.currentBranch ?? 'main', displayedTitle) : undefined;
                return () => { releaseInfo?.(); releaseManagement?.(); };
            },
            mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
            onConversationTitle: title => {
                for (const tab of this.tabs.values()) if (tab.conversationId === id) this.tabs.title(tab.id, title);
                if (displayedTitle !== title) {
                    displayedTitle = title;
                    this.refreshSessionTitle(id);
                }
            },
            mountCompactNavigation: container => this.tabs.mountCompactNavigation(container, scope?.displayName ?? scope?.name ?? '', () => this.toggleSidebar()),
            onStartConversationDraft: !root && manifest.folder ? input => this.startSessionDraft(folderBrowserPath(manifest.folder), input) : undefined,
            ...(root && {readOnly: !this.management?.canOperate, allowExecutionModeSelection: false}),
            initialData: await this.activatePrepared(prepared, branch), remoteAgents: this.remoteAgentControls(manifest.folder, project), initialInputState,
            resolveSubmission: project && !root ? async () => {
                if (!initialSubmission) return this.projects!.drafts.submissionForSession(project.project.id, id);
                const submission = initialSubmission; initialSubmission = undefined; return submission;
            } : undefined,
            target: {kind: 'session', sessionId: id, branch: branch ?? manifest.currentBranch ?? 'main'}, files: context.context, assets, title: manifest.title,
            hostContext: {...this.hostContext!, openSystemPath: scope ? value => this.openSystemPath(scope.project.id, value) : undefined, directoryCommands: this.sessionDirectoryCommands(prepared), toggleSidebar: () => this.toggleSidebar()}};
    }
    private sessionDirectoryCommands(prepared: SessionOpenView): EditorHostContext['directoryCommands'] {
        if (!this.directoryMounts) return;
        const id = prepared.manifest.id;
        return {workspaceReadOnly: prepared.workspaceReadOnly,
            configureWorkspace: async mode => {if (await (await import('../files/mount-dialog')).showMountDialog(this.directoryMounts!, this.files, id, mode, this.dialogs.signal)) await this.reloadAfterMount(id);},
            addDirectory: async (directory, access) => {
                if (!directory) {await this.manageMounts(id); return '挂载管理已关闭';}
                try {const result = await this.directoryMounts!.addDirectory(id, directory, access); await this.reloadAfterMount(id); return result;}
                catch (error) {throw localizeMountError(error);}
            }, setHome: async directory => {
                try {
                    if (directory) {const result = await this.directoryMounts!.setHome(directory); await this.reloadAfterMount(id); return result;}
                    if (await (await import('../files/mount-dialog')).showMountDialog(this.directoryMounts!, this.files, id, 'home', this.dialogs.signal)) await this.reloadAfterMount(id);
                    return '默认目录设置已关闭';
                } catch (error) {throw localizeMountError(error);}
            }};
    }
    private async prepareLocalDraft(tab: WorkbenchTab<RetainedEditor>, id: string, mount: HTMLElement, signal: AbortSignal,
        createEditor = this.factory, submission?: SessionSubmission, opened?: SessionOpenView): Promise<IEditor> {
        const prepared = opened ?? await this.openLocalView(id), context = {context: prepared.context, release: () => prepared.dispose()};
        const assets = createFileSystemView({viewId: `editor-attachments:${id}`, mounts: [{mountId: 'attachments', at: '/', root: '/attachments', fs: prepared.context.fs, access: 'rw'}]});
        let editor: IEditor | undefined;
        try {
            signal.throwIfAborted();
            editor = await createEditor(mount, await this.localEditorOptions(prepared, context, assets, undefined, undefined, signal, submission));
            signal.throwIfAborted();
            if (tab.value) {tab.value.context = context; tab.value.assets = assets;}
            if (this.tabs.current === tab) {this.context = context; this.assets = assets;}
            return editor;
        } catch (error) {
            try {await editor?.destroy();} finally {await Promise.allSettled([assets.dispose(), context.release()]);}
            throw error;
        }
    }
    private async prepareRemoteDraft(tab: WorkbenchTab<RetainedEditor>, project: ProjectFolder, draftId: string,
        request: import('@nestos/llm-ui-adapter/contracts').SessionDraftMaterialization, signal: AbortSignal, nativeId?: string): Promise<IEditor> {
        if (!request.agentId?.startsWith('remote:')) throw new Error(t('toolbox.unavailable'));
        const [connectionId, , profileId] = JSON.parse(decodeURIComponent(request.agentId.slice(7))) as string[];
        if (!profileId || request.agentId !== this.remoteDraftExecutor(project, profileId)) throw new Error(t('toolbox.unavailable'));
        const remote = this.projects!.remoteMounts!;
        const controls = conversationLifetime(await remote.projectConversation(project.project.id, profileId, nativeId, {signal, timeoutMs: 3000}, false, nativeId ? undefined : draftId, request.title));
        if (tab.value?.draft) tab.value.draft.remote = controls;
        let editor: IEditor | undefined;
        try {
            editor = await (request.createEditor ?? this.factory)(request.container, {signal, conversation: controls,
                conversationPath: id => sessionDisplayPath(remoteSessionPath(project.path, profileId, id), project.project.id),
                conversationSource: {kind: controls.kind, label: harnessPresentation(controls.kind, profileId).label},
                title: `${remote.connectionName(connectionId!) ?? project.displayName ?? project.name} · ${controls.kind} · ${profileId}`, initialInputState: {agentId: request.agentId},
                onStartConversationDraft: input => this.startSessionDraft(folderBrowserPath(project.path), input),
                mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
                mountCompactNavigation: container => this.tabs.mountCompactNavigation(container, project.displayName ?? project.name, () => this.toggleSidebar()),
                hostContext: {...this.hostContext!, toggleSidebar: () => this.toggleSidebar()},
                onConversationSession: () => {void this.projects!.drafts.reconcile(project.project.id).catch(error => this.report(error));}});
            if (tab.value?.draft) tab.value.draft.remote = controls;
            signal.throwIfAborted();
            rememberHarness(project.project.id, request.agentId);
            return editor;
        } catch (error) {
            try {await editor?.destroy();} finally {await controls.close();}
            throw error;
        }
    }
    private async promoteDraftTab(event: ProjectDraftPromotion): Promise<void> {
        const tab = this.tabs.get(`draft:${event.projectId}`), value = tab?.value;
        if (!tab || value?.draft?.id !== event.draftId || this.closed) return;
        const project = event.remote ? await this.projects!.get(event.projectId) : undefined;
        const path = event.remote ? remoteSessionPath(project!.path, event.remote.profileId, event.remote.nativeSessionId) : event.sessionId;
        const title = event.remote ? value.draft.remote?.snapshot?.().title ?? formatDefaultFileTitle() : (await this.getSessionManifest(event.sessionId)).title;
        const duplicate = this.tabs.get(path), replaceActive = duplicate && duplicate !== tab && this.tabs.current === duplicate;
        if (duplicate && duplicate !== tab) await this.tabs.close(path, false);
        if (this.closed || this.tabs.get(tab.id) !== tab || value.draft?.id !== event.draftId) return;
        await this.applyDraftPromotion(tab, project, event, path, title);
        if (this.tabs.current === tab) await this.tabs.claimEmpty(tab);
        if (replaceActive) {this.tabs.activate(path); await this.restoreEditor(value); this.onSelect(this.getActiveResourceId()!, 'replace');}
    }
    private applyDraftPromotion(tab: WorkbenchTab<RetainedEditor>, project: ProjectFolder | undefined, event: ProjectDraftPromotion, path: string, title: string) {
        const value = tab.value!, finish = this.presentationState?.begin?.() ?? this.uiPersistence?.begin?.();
        try {
            this.tabs.rename(tab.id, path, title); this.tabs.setIcon(path, event.remote ? harnessPresentation(value.draft?.remote?.kind ?? event.remote.profileId).icon : ENTITY_ICONS.chat);
            value.active = path; value.branch = event.remote ? undefined : 'main'; value.draft = undefined; value.draftPath = undefined; value.draftLocation = undefined;
            const mount = tab.panel.querySelector<HTMLElement>('.session-editor-mount')!;
            const confirming = value.editor?.commands.confirmDraft?.((createEditor?: EditorFactory) => event.remote
                ? this.prepareRemoteDraft(tab, project!, event.draftId, {container: mount, createEditor,
                    agentId: 'remote:' + encodeURIComponent(JSON.stringify([event.remote.connectionId, event.remote.serverProjectId, event.remote.profileId]))}, this.dialogs.signal, event.remote.nativeSessionId)
                : this.prepareLocalDraft(tab, event.sessionId, mount, this.dialogs.signal, createEditor));
            if (event.remote) this.remoteStatus.attach(path, event.projectId);
            if (this.tabs.current === tab) {this.active = path; this.activeBranch = value.branch; this.onSelect(this.getActiveResourceId()!, 'replace');}
            this.scheduleRefresh('project.draftPromoted');
            return confirming;
        } finally {finish?.();}
    }
    private async resetProjectDraft(folder: string): Promise<void> {
        const project = await this.projects!.forFolder(folder);
        if (!project) throw new Error(t('project.selectForSession'));
        const composer = await this.projects!.drafts.open(project.project.id, project.path);
        const note = document.createElement('p'); note.textContent = t('project.resetDraftEffect');
        await (await import('../files/project-dialog')).showNameDialog(t('project.resetDraft'), '', this.dialogs.signal, async () => {
            const current = await this.projects!.drafts.open(project.project.id, project.path);
            if (current.id !== composer.id) throw new Error(t('project.resetDraftChanged'));
            await current.clear();
            await this.tabs.close(`draft:${project.project.id}`, false);
            await this.browser?.invalidateNavigation();
            await this.startSessionDraft(folderBrowserPath(project.path));
            await this.sidebarUI?.refresh();
        }, note, {hideName: true, confirmLabel: t('project.resetDraft')});
    }
    private openProjectComposer(path?: string): Promise<void> {
        if (this.inRoot(path ?? this.getNavigationScope())) return this.createResource({parentPath: path, reuseUnsent: true}).then(() => {});
        return path ? this.openResource(path + '/@new', {fromSidebar: true}) : this.startSessionDraft();
    }
    private async openTagDraft(project: ProjectFolder): Promise<void> {
        const path = folderBrowserPath(project.path);
        if (!this.isRemoteProject(project) || this.inRoot(path)) return this.openProjectComposer(path);
        const intent = ++this.openIntent;
        const current = () => !this.closed && this.visible && intent === this.openIntent;
        const controls = this.remoteAgentControls(project.path, project);
        const profiles = await controls?.list();
        if (!current()) return;
        await pickProjectHarness(project, profiles ?? [], this.dialogs.signal, async executor => {
            if (!current()) return;
            this.onBeforeNavigate?.();
            const reason = sessionCreationReason(this.projects!, project.project.id);
            if (reason) throw new Error(reason);
            let initial = profiles;
            const remoteAgents = controls && {...controls, list: async () => {
                const prepared = initial; initial = undefined;
                return prepared ?? controls.list();
            }};
            await this.startSessionDraft(path, undefined, executor, undefined, current, {remoteAgents, projectId: project.project.id});
            if (current() && this.active === 'draft:' + project.project.id) rememberHarness(project.project.id, executor);
        }, async () => { if (current()) await this.projectSettingsDialog(project.project.id); });
    }
    private async pickTagProject(action: TagProjectAction): Promise<void> {
        const navigation = this.projectNavigation, projects = this.projects;
        if (!navigation || !projects) return;
        const cached = navigation.registeredProjects();
        const intent = this.openIntent;
        const choices = action === 'create-session' || !cached.length ? await projects.list() : cached;
        if (this.closed || !this.visible || intent !== this.openIntent) return;
        const title = t(action === 'create-session' ? 'workbench.tags.createProjectSession'
            : action === 'create-swarm' ? 'workbench.tags.createProjectSwarm'
            : action === 'browse-files' ? 'workbench.tags.browseProjectFiles' : 'workbench.tags.openProject');
        navigation.pickProject({title, projects: choices, report: error => this.report(error),
            disabled: project => {
                if (action === 'open-project' || action === 'browse-files') return;
                if (project.project.id === SUPERADMIN_PROJECT_ID && !this.management?.canOperate)
                    return t('superadmin.denied');
                return action === 'create-session' ? sessionCreationReason(projects, project.project.id) : undefined;
            },
            select: async project => {
                const path = folderBrowserPath(project.path);
                if (action === 'browse-files') {
                    await this.tagDrawer?.browseProjectFiles(project);
                    return;
                }
                if (action === 'create-session') return this.openTagDraft(project);
                return this.openResource(action === 'create-swarm' ? roomPath(project.project.id) : path, {fromSidebar: true});
            },
        });
    }
    private async openDraftResource(path: string, target: ReturnType<typeof resolveBrowserTarget>, options: OpenResourceOptions, current: () => boolean): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        try {
            if (target.kind !== 'project-draft' && target.kind !== 'remote') return;
            const parent = folderBrowserPath(target.folder), remoteProfile = target.kind === 'remote' ? target.profileId : undefined;
            const retained = this.tabs.values().some(tab => tab.id.startsWith('draft:') && tab.value);
            const route = this.backend.openProjectDraft && !retained ? `${parent}/@new` : undefined;
            const prepared = route && path === this.opening?.resourceId ? this.initialDraft : undefined;
            this.initialDraft = undefined;
            const text = options.initialInputState?.text;
            await this.startSessionDraft(parent, text ? {text, files: []} : undefined, undefined, undefined, current, {route, remoteProfile, prepared});
            draftLog.info('draft.open', {operationId, stage: 'resource.open', result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const raw = (error as {code?: unknown})?.code;
            const network = raw === 'HTTP_CONNECTION_LOST' || error instanceof Error && /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/i.test(error.message);
            const code = network ? 'HTTP_CONNECTION_LOST' : typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'DRAFT_OPEN_FAILED';
            draftLog.warn('draft.open', {operationId, stage: 'resource.open', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            if (!current()) return;
            if (!network) throw error;
            this.showDraftConnectionFailure(path, options);
        }
    }
    private showDraftConnectionFailure(path: string, options: OpenResourceOptions): void {
        const content = this.tabs.content;
        content.querySelector('[data-draft-connection-error]')?.remove();
        const notice = document.createElement('div'); notice.className = 'session-detail__error';
        notice.dataset.draftConnectionError = ''; notice.setAttribute('role', 'alert');
        notice.textContent = t('project.draftLoading.connection');
        this.actionButton(notice, t('project.draftLoading.retry'), async () => {notice.remove(); await this.openResource(path, options);});
        content.append(notice);
    }
    private remoteDraftExecutor(project: ProjectFolder, profile: string): string {
        const mount = this.projects?.remoteMounts?.list(project.project.id).find(item => item.at === '/' && item.access === 'rw');
        if (!mount?.connectionId || !mount.serverProjectId) throw new Error(t('toolbox.unavailable'));
        return 'remote:' + encodeURIComponent(JSON.stringify([mount.connectionId, mount.serverProjectId, profile]));
    }
    async startSessionDraft(parent?: string, input?: {text: string; files: File[]}, agentId?: string,
        preferences?: import('@nestos/llm-ui-adapter/contracts').SessionDraftPreferences, navigationCurrent?: () => boolean,
        opening?: {route?: string; remoteProfile?: string; prepared?: ProjectDraftOpening;
            projectId?: string; remoteAgents?: import('@nestos/llm-ui-adapter/contracts').RemoteAgentControls}): Promise<void> {
        const retainedLocation = !opening?.route && parent && navigationCurrent
            ? this.tabs.values().find(tab => !tab.failed && tab.value?.draftPath === parent + '/@new')?.value?.draftLocation
            : undefined;
        const resolvedFolder = opening?.route || retainedLocation ? undefined : await this.creationFolder(parent);
        if (navigationCurrent && !navigationCurrent()) return;
        this.cancelViewLoad(); const load = this.viewLoads.begin();
        let receiver: IEditor | undefined;
        const work = this.tail.then(async () => {
            await this.leaveEditor(); load.check();
            this.setRemoteFileAvailability(false);
            const opened = opening?.prepared ?? (opening?.route ? await this.backend.openProjectDraft!(opening.route) : undefined);
            const reusable = retainedLocation && this.tabs.get('draft:' + retainedLocation.project.project.id)?.value?.draftLocation === retainedLocation;
            const location = reusable ? retainedLocation : undefined;
            const folder = opened?.folder ?? location?.folder ?? resolvedFolder ?? (retainedLocation ? await this.creationFolder(parent) : undefined);
            const project = opened?.project ?? location?.project ?? await this.projects?.forFolder(folder);
            load.check();
            if (!project || !this.projects || !folder) throw new Error('Project required for a draft');
            if (opening?.projectId && opening.projectId !== project.project.id) throw new Error(t('toolbox.unavailable'));
            if (opening?.remoteProfile) agentId = this.remoteDraftExecutor(project, opening.remoteProfile);
            this.projectNavigation?.showDraft(project);
            const draftId = `draft:${project.project.id}`;
            const draftPath = folderBrowserPath(project.path) + '/@new';
            const retained = this.tabs.get(draftId);
            const tab = await this.tabs.open(draftId, t('project.createSession'), false);
            this.tabs.setIcon(draftId, FILE_BROWSER_ICONS.newSession);
            if (retained?.value) { await this.restoreEditor(retained.value); receiver = this.editor;
                await this.selectPath(draftPath); this.onSelect(draftPath, 'replace'); return; }
            const mount = await this.editorMount(folder, undefined, {project});
            const composer = opened?.composer ?? await this.projects.drafts.open(project.project.id, folder);
            const draftOptions = createProjectDraftControls(composer, {
                begin: () => this.beginDraftHandoff(),
                prepare: this.sources && composer === this.opening?.draft?.composer && this.opening?.prepareDraftSession
                    ? async (id, request) => {
                        const prepared = await this.opening!.prepareDraftSession!(id, request);
                        return {...prepared, view: this.sources!.trackSession(prepared.sessionId, prepared.view)};
                    } : undefined,
                check: async () => {
                    load.check();
                    const reason = sessionCreationReason(this.projects!, project.project.id);
                    if (reason) throw new Error(reason);
                },
                identity: id => {
                    tab.conversationId = id; tab.panel.dataset.conversationId = id; mount.dataset.conversationId = id;
                    if (tab.value?.draft) tab.value.draft.id = id;
                },
                remote: request => this.prepareRemoteDraft(tab, project, tab.conversationId ?? composer.id!, request, load.signal),
                open: async (id, request, submission, view) => {
                    if (request) return this.prepareLocalDraft(tab, id, request.container, load.signal, request.createEditor, submission, view);
                    await Promise.all([this.openResource(id), this.sidebarUI?.refresh()]);
                    await this.tabs.close(draftId, false);
                    await this.selectPath(await this.sessionPath(id));
                    if (!this.editor) throw new Error('Session editor unavailable');
                    return this.editor;
                },
            }, {...this.draftPresentation(project), scope: {...this.draftPresentation(project).scope!, move: async id => {
                const target = await this.projects!.get(id);
                if (!composer.move) throw new Error(t('project.draftProjectLocked'));
                await composer.move(id);
                await this.startSessionDraft(folderBrowserPath(target.path));
                this.projectNavigation?.selectScope(folderBrowserPath(target.path));
                await this.tabs.close(draftId, false);
            }}, presentation: {titleChanged: title => {
                this.tabs.title(draftId, title.trim() || t('project.createSession'));
            }}});
            const remoteAgents = opening?.remoteAgents ?? this.remoteAgentControls(folder, project);
            if (!opening?.remoteAgents && this.backend.readProjectDraftConfiguration)
                bindDraftConfiguration(draftOptions, project, this.projects, remoteAgents, opened?.configuration,
                    executor => this.backend.readProjectDraftConfiguration!(project.project.id, executor));
            const editor = await this.factory(mount, { signal: load.signal, hostContext: {...this.hostContext!, toggleSidebar: () => this.toggleSidebar()},
                mountTitleBar: (container, parts) => this.tabs.mountTitleBar(container, parts, () => this.toggleSidebar()),
                mountCompactNavigation: (container, label) => this.tabs.mountCompactNavigation(container, project.displayName ?? project.name, () => this.toggleSidebar(), label), sessionDraft: draftOptions,
                saveProjectAttachment: this.projectAttachmentWriter(project), filterExecutors: ids => this.filterProjectAgents(project.project.id, ids), remoteAgents });
            try { load.check(); } catch (error) { await editor.destroy(); mount.remove(); throw error; }
            this.editor = receiver = editor; this.active = draftId; this.editor.focus?.();
            tab.conversationId = composer.id; tab.panel.dataset.conversationId = composer.id;
            mount.dataset.conversationId = composer.id;
            this.retainEditor(this.viewLoads.detach(load));
            if (tab.value) {
                tab.value.draftPath = draftPath;
                tab.value.draftLocation = {project, folder};
                if (composer.id) tab.value.draft = {id: composer.id, projectId: project.project.id};
            }
            await this.selectPath(draftPath); this.onSelect(draftPath, 'replace');
        });
        this.tail = work.catch(() => {}); await work;
        if (input && receiver && this.editor === receiver) await receiver.commands.appendDraft?.(input);
        if (agentId && receiver && this.editor === receiver) await receiver.commands.selectDraftAgent?.(agentId);
        if (preferences && receiver && this.editor === receiver) await receiver.commands.inheritDraftPreferences?.(preferences);
    }

    async createResource(options: { title?: string; parentPath?: string | null; initialInputState?: { text?: string; agentId?: string }; reuseUnsent?: true } = {}): Promise<string> {
        if (this.closed) throw new Error('Session workspace closed');
        const root = this.inRoot(options.parentPath ?? this.getNavigationScope());
        // Access refresh runs in parallel with the draft request; the server re-authorizes the creation itself.
        const access = root ? this.refreshRootAccess() : undefined;
        access?.catch(() => {});
        if (!this.management) await access;
        const requestedId = root && this.management ? randomUUID() : undefined;
        const reuse = options.reuseUnsent && !options.initialInputState;
        const id = requestedId && this.management ? (await this.management.port.createSessionDraft({sessionId: requestedId, title: options.title,
            ...(reuse && {reuseUnsent: true, preferredSessionId: workbenchSessionId(this.active)})})).sessionId
            : await this.sessions.create(options.title || formatDefaultFileTitle(), await this.creationFolder(options.parentPath));
        await access;
        const opening = this.openResource(id, { initialInputState: options.initialInputState });
        if (!requestedId) {
            await Promise.all([opening, this.sidebarUI?.refresh()]);
            if (!this.closed && this.active === id) await this.selectPath(await this.sessionPath(id));
        } else {
            await opening;
            if (!this.closed && this.active === id)
                await this.selectManagementDraft(id, requestedId === id);
        }
        return id;
    }
    private async selectManagementDraft(id: string, created: boolean): Promise<void> {
        const path = `${folderBrowserPath(SUPERADMIN_SESSIONS_FOLDER)}/${id}`;
        if (created && !this.sidebarUI?.getNode(path)) {
            // Join repository invalidations and defer hidden navigation until it becomes visible.
            this.navigationDirty = true;
            if (this.resourceNavigationVisible && this.navigationReady) {
                this.viewRefresh.mark('management-draft', false);
                void this.viewRefresh.settle().then(async () => {
                    if (!this.closed && this.active === id) await this.selectPath(path);
                }).catch(error => this.report(error));
                return;
            }
        }
        await this.selectPath(path);
    }
    firstSidebarResource(): string | undefined | Promise<string | undefined> {
        if (!this.openIntent && this.sidebarLayout.activeView === 'tags') return this.tagDrawer?.firstResource();
        if (!this.resourceNavigationVisible || this.openIntent) return;
        return this.sidebarUI?.getFirstNavigationResource(node => node.type === 'directory'
            && (!this.projects || typeof node.metadata.custom.projectId === 'string'));
    }
    projectIdForResource(resource: string): string | undefined {
        try { return this.tabs.get(initialSessionId(resource) ?? parseSessionRoute(resource).path)?.projectId; }
        catch { return undefined; }
    }
    resourceRoute(resource: string): string | undefined {
        const target = workbenchHarnessTarget(resource);
        if (!target) return this.tabs.get(resource)?.value?.draftPath;
        for (const tab of this.tabs.values()) {
            const location = tab.value?.draftLocation;
            if (!tab.failed && location?.project.project.id === target.projectId)
                return remoteSessionPath(location.project.path, target.profileId, target.sessionId, target.archived);
            if (tab.projectId !== target.projectId || !tab.value || tab.failed) continue;
            const parsed = resolveBrowserTarget(tab.id);
            if (parsed.kind === 'remote' && parsed.nativeSessionId === target.sessionId && parsed.profileId === target.profileId
                && !!parsed.archived === target.archived) return tab.id;
        }
    }
    getActiveResourceId(): string | null {
        return this.active && this.activeBranch !== undefined ? sessionRoute(this.active, this.activeBranch) : this.active;
    }
    setWaitingInput(id: string, waiting: boolean): void {
        if (this.closed || this.waiting.has(id) === waiting) return;
        waiting ? this.waiting.add(id) : this.waiting.delete(id);
        this.waitingDirty = true;
        if (this.resourceNavigationVisible) this.viewRefresh.mark('waiting-input');
    }
    private refreshWaiting(): void {
        if (!this.waitingDirty || !this.activityVisible()) return;
        this.waitingDirty = false;
        this.sidebarUI?.refreshList();
    }
    /** Editor open/close drives the L4 glob mount; a failure must not break the editor. */
    private mountEditorSkills(sessionId: string, path: string): void {
        this.openEditorTarget = { sessionId, path };
        void this.sessionSkills?.mountByGlob(sessionId, path).catch(error => this.report(error));
    }

    private async unmountEditorSkills(): Promise<void> {
        const open = this.openEditorTarget;
        this.openEditorTarget = undefined;
        if (open) await this.sessionSkills?.unmountByGlob(open.sessionId, open.path).catch(error => this.report(error));
    }

    private recoveringView = false;
    assertRecovery(): void { this.tabs.assertRecovery(); }
    captureRecovery(): unknown { return this.tabs.captureRecovery(); }
    restoreRecovery(state: unknown): void {
        this.pauseRemoteTabTitles();
        this.tabs.restoreRecovery(state);
        this.refreshRemoteTabTitles();
    }
    suspendForRecovery(): void { this.recoveringView = true; this.pauseRemoteTabTitles(); this.tabs.suspendForRecovery(); }

    private clearEditorFields(): void {
        this.editor = undefined; this.context = undefined; this.assets = undefined; this.editorLease = undefined;
        this.previewCleanup = undefined; this.fileRenameCleanup = undefined; this.active = null; this.activeBranch = undefined;
    }
    private retainEditor(cancel?: () => void): void {
        const tab = this.tabs.current; if (!tab || tab.value) return;
        tab.value = { editor: this.editor, context: this.context, assets: this.assets, previewCleanup: this.previewCleanup,
            renameCleanup: this.fileRenameCleanup, active: this.active, branch: this.activeBranch, cancel, skills: this.openEditorTarget };
        this.tabs.bind(tab, this.editor);
    }
    private async restoreEditor(value: RetainedEditor): Promise<void> {
        await value.editor?.activate?.();
        this.editor = value.editor; this.context = value.context; this.assets = value.assets;
        this.previewCleanup = value.previewCleanup; this.fileRenameCleanup = value.renameCleanup;
        this.active = value.active; this.activeBranch = value.branch;
        this.remoteStatus?.activate(this.tabs.current?.id);
        this.familyActions?.activate(this.tabs.current?.panel.querySelector('.session-family__section') ?? null);
        if (value.skills) this.mountEditorSkills(value.skills.sessionId, value.skills.path);
    }
    private async flushEditor(): Promise<void> {
        await this.editor?.flushPendingSave?.();
        if (this.editor?.isDirty?.() && !this.editor.flushPendingSave) throw new Error(t('workbench.pending'));
    }
    private async leaveEditor(saved = false): Promise<void> {
        if (this.tabs.current?.value) {
            if (!saved) await this.flushEditor();
            this.editor?.cancelPendingRender?.(); this.remoteStatus?.activate(undefined);
            await this.unmountEditorSkills(); this.clearEditorFields();
        } else await this.closeEditor();
    }
    private async disposeTab(tab: WorkbenchTab<RetainedEditor>): Promise<void> {
        const value = tab.value; if (!value) return;
        const deleting = this.deletedTabs.has(tab), discard = this.recoveringView || deleting;
        if (deleting) value.editor?.suspendForRecovery?.();
        if (!discard) {
            await value.editor?.flushPendingSave?.();
            if (value.editor?.isDirty?.() && !value.editor.flushPendingSave) throw new Error(t('workbench.pending'));
        }
        value.lease ??= new EditorLease(value.editor, async () => {
            await value.previewCleanup?.(); value.renameCleanup?.(); value.cancel?.();
            this.familyActions?.release(tab.panel.querySelector('.session-family__section'));
            if (this.openEditorTarget && value.skills?.sessionId === this.openEditorTarget.sessionId && value.skills.path === this.openEditorTarget.path) await this.unmountEditorSkills();
            await Promise.all([value.assets?.dispose(), value.context?.release()]);
        });
        try {await value.lease.dispose(discard);}
        catch (error) {if (!discard) throw error; if (deleting) this.report(error);}
        this.remoteStatus?.detach(tab.id);
        if (this.tabs.current === tab) this.clearEditorFields();
    }

    private async closeEditor(): Promise<void> {
        if (!this.editorLease) {
            const editor = this.editor, assets = this.assets, context = this.context;
            this.editorLease = new EditorLease(editor, async () => {
                ++this.contentVersion;
                await this.previewCleanup?.(); this.previewCleanup = undefined;
                this.fileRenameCleanup?.(); this.fileRenameCleanup = undefined;
                await this.unmountEditorSkills();
                const results = await Promise.allSettled([assets?.dispose(), context?.release()]);
                const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
                if (errors.length) throw new AggregateError(errors, 'Editor resource cleanup failed');
            });
        }
        await this.editorLease.dispose();
        this.editorLease = undefined;
        this.editor = undefined; this.assets = undefined; this.context = undefined; this.active = null;
        this.activeBranch = undefined;
    }
    async destroy(): Promise<void> {
        ++this.openIntent; this.cancelViewLoad(); this.closed = true; this.localActivity.close(); ++this.fileNavigationRevision;
        this.pauseRemoteTabTitles();
        this.projectNavigation?.destroy(); this.searchPanel?.destroy(); this.navigationFilters.destroy();
        this.sidebarUI?.cancelPendingSelection?.(); this.dialogs.abort(); this.subscriptions.dispose();
        const steps: Array<() => void | Promise<unknown>> = [
            () => this.tagDrawer?.destroy(), () => this.agentDrawer?.destroy(),
            () => this.agentCatalog.close(), () => this.remoteStatus?.destroy(),
            () => Promise.all([this.tail, this.viewRefresh.close(), this.navigationTask?.catch(() => {})]),
            () => this.fileNavigation, () => Promise.all(this.readCleanup), () => this.initialSession?.dispose(),
            () => {this.initialSession = undefined; this.sidebarLayout.save(this.tabs.snapshot());},
            () => this.tabs.destroy(), () => this.closeEditor(), () => this.sidebarUI?.destroy(), () => this.sidebarLayout.destroy(),
            () => this.navigationFiles?.dispose(), () => this.browser?.dispose(), () => this.chatConfiguration?.dispose(),
        ];
        for (const step of steps) {
            try {await step();} catch (error) {if (!this.recoveringView) throw error;}
        }
        this.tabs.content.replaceChildren();
    }
}

/** Session and Task entries are virtual containers, not writable creation directories. */
function sessionCreationParent(path: string | null): string | null {
    if (!path) return null;
    if (isFlowPath(path)) return null;
    const target = resolveBrowserTarget(path);
    if (target.kind === 'folder' || target.kind === 'files' || target.kind === 'project-files') return path;
    const folders = path.split('/').filter(Boolean);
    const sessionIndex = folders.findIndex(segment => !segment.startsWith('folder:'));
    return sessionIndex > 0 ? '/' + folders.slice(0, sessionIndex).join('/') : null;
}

function isFlowPath(path: string): boolean { return path === '/@flows' || path.startsWith('/@flows/'); }

function isManagedDirectory(target: ReturnType<typeof resolveBrowserTarget>): boolean {
    return ['folder', 'favorites', 'project-conversations'].includes(target.kind)
        || target.kind === 'remote' && !target.nativeSessionId && !target.draft;
}
/** Persisted expansion can name routes this build no longer serves; drop those instead of failing boot. */
function isExpandableDirectory(path: string): boolean {
    if (isFlowPath(path)) return true;
    try { return resolveBrowserTarget(path).kind === 'folder'; } catch { return false; }
}

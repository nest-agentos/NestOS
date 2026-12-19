import type {RecentProjectSessions, SessionMonitorInterest, SessionMonitorResult} from '../session/monitor';
import type { IFileSystem, OperationOptions } from '@nestos/vfs-core';
import type { ConfigurationImportPort, IConnectionService, IAgentManagementService } from '@nestos/kernel-adapters/contracts';
import type { ISessionRepository, SessionManagementPort, ICommandBus } from '@nestos/llm-session/contracts';
import type { KernelViewPort } from '@nestos/durable-kernel/contracts';
import type { IToolService } from '@nestos/tools/contracts';
import type { HarnessSession, HarnessConversationSnapshot } from '@nestos/cells-driver/harness';
import type { SessionFilesPort, DirectoryMountPort, FileSystemsPort } from './files';
import type { ProjectFolder, ProjectService, ProjectSessions, NativeSessionCommand, ResolvedProjectFavorite } from './projects';
import type { ProjectDraftOpening } from './conversation-workbench';
import type { SessionExport, WorkbenchView, SessionOpenView, WorkbenchArchiveExporter, WorkbenchArchiveImporter, NestosInitialFiles } from './session';
import type { SettingsPort, SettingsWorkspaceSource } from '../settings';
import type { ToolboxInventory, ToolboxResources, OcrService, ModelConfigurationCommands } from './configuration';
import type { DigitalTwinService } from './digital-twin';
import type { ProjectSyncService } from './sync';
import type { TaskDetail, TaskEventQuery, TaskEventView, SessionTaskQuery, SessionTaskPage } from './task-view';

import type {RoomChange, RoomMention, RoomReferencePreview, RoomScope, RoomSummary, RoomTarget, RoomView} from './rooms';
import type {ProjectTagsMutation, ProjectTagsSnapshot, WorkbenchTagPage, WorkbenchTagQuery} from './tags';

/** Frontend consumers receive capabilities, never backend construction dependencies. */
export interface ApplicationServices {
    vfs: FileSystemsPort;
    llmDriver: IConnectionService & ConfigurationImportPort;
    agentService: IAgentManagementService & ConfigurationImportPort & { getAgentResourceId(id: string): string | undefined };
    configuration: ModelConfigurationCommands;
    sessionRepository: ISessionRepository;
    sessionFiles: SessionFilesPort;
    directoryMounts: DirectoryMountPort;
    projects: ProjectService;
    flowEngine: { engine: IFileSystem };
    kernel: { kernel: KernelViewPort; toolCatalog: Pick<IToolService, 'getToolDefinitions' | 'listTools'> & {
        describeTools?(): Promise<import('@nestos/llm-session/contracts').ToolCommandOption[]>;
    } };
    sessionManager: Omit<SessionManagementPort, 'getSessionRuntime'>;
    commandBus: ICommandBus;
    projectSync?: ProjectSyncService;
    digitalTwin?: DigitalTwinService;
    dream?: import('./dream').DreamService;
    kanban?: import('@nestos/kanban/contracts').KanbanClient;
    startBackground?(): void;
    prepareSession?(sessionId: string): Promise<boolean>;
}
export interface ToolboxView {
    inventory: ToolboxInventory;
    resources: ToolboxResources;
    files: IFileSystem;
    initial: import('./configuration').ToolboxNavigation;
    dispose(): Promise<void>;
}
/** Boundary operations are asynchronous; synchronous selectors belong to loaded snapshots. */
export interface ApplicationBackend {
    swarmsAvailable?: boolean;
    roomWorkflows?: import('./room-chains').RoomWorkflowOperatorPort;
    projectFiles?: import('./project-files').ProjectFileAccess;
    projectFileReadingPositions?: import('./project-files').ProjectFileReadingPositions;
    projectDocumentChat?(path: string): import('./document-chat').DocumentChatFile;
    resolveProjectSystemPath?(projectId: string, path: string, operationId: string): Promise<{project: ProjectFolder; path: string}>;
    remoteTerminals?: import('./server-terminal').RemoteTerminals;
    serverTerminals?: import('./server-terminal').ServerTerminals;
    events?: import('./events').ApplicationEvents;
    blackboard?: import('../superadmin').SessionBlackboardPort;
    superadmin?: import('../superadmin').SuperadminPort;
    diagnostics?: import('./diagnostics').ApplicationDiagnostics;
    projectDiagnosticAccess?: import('./service-control').ProjectDiagnosticAccess;
    flowInstallations?: import('./flow-installation').FlowInstallations;
    reportClientDiagnostic?(diagnostic: ClientDiagnostic): Promise<void>;
    readRecentProjectSessions?(projectIds: string[], options?: {summaryOnly?: true; activeOnly?: true; recentOverview?: true}): Promise<RecentProjectSessions>;
    readWorkbenchTags?(query: WorkbenchTagQuery): Promise<WorkbenchTagPage>;
    readSessionMonitor?(interests: SessionMonitorInterest[]): Promise<SessionMonitorResult[]>;
    sessionResponse(sessionId: string, query?: SessionResponseQuery): Promise<SessionResponse | undefined>;
    studyPromptPresets(): Promise<Array<{id: string; name: string; content: string}>>;
    listTextModels(options?: {configuredConnectionsOnly?: true}): Promise<Array<{id: string; name: string; model?: string; models: Array<{id: string; name: string}>; available: boolean; reason?: string; default: boolean; thinkingOffAvailable?: boolean}>>;
    generateText(request: {sessionId: string; modelId?: string; connectionId?: string; operationId: string; prompt: string; source: string; previousDraft: string;
        thinkingEnabled?: boolean; document?: {name: string; text: string}}): Promise<string>;
    cancelTextGeneration(operationId: string): Promise<void>;
    assistantOverview?(): Promise<import('./assistant').AssistantOverview>;
    editorSwaps?: import('./editor-swap').EditorSwapFactory;
    documentChatFile(request: import('./document-chat').DocumentChatFileRequest): Promise<import('./document-chat').DocumentChatFile>;
    documentChatBacklinks(sessionId: string, branch: string): Promise<import('./document-chat').DocumentChatLink[]>;
    openView(request: import('./open-view').OpenViewRequest): Promise<import('./open-view').OpenedApplicationView>;
    prepareSessionBranch(request: import('@nestos/llm-session/contracts').SubmissionRequest): Promise<import('@nestos/llm-session/contracts').SubmissionRequest>;
    submitSession(request: import('@nestos/llm-session/contracts').SubmissionRequest): Promise<import('@nestos/llm-session/contracts').SubmissionReceipt>;
    createSessionDraft(request: SessionDraftRequest): Promise<string>;
    calendarView(): Promise<import('../calendar').CalendarView>;
    mailView(): Promise<import('@nestos/mail/contracts').MailClient>;
    navigationView(options: { root: string; scope: string; fileFavorites?: boolean }): Promise<import('./navigation').NavigationView>;
    warmNavigation(roots: string[]): Promise<void>;
    openWorkbench?(request: import('./conversation-workbench').WorkbenchOpenRequest): Promise<import('./conversation-workbench').ResourceWorkbenchView>;
    openConversationWorkbench?(request: import('./conversation-workbench').ConversationWorkbenchRequest): Promise<import('./conversation-workbench').ConversationWorkbenchView>;
    workbenchView(options?: { displayedFilesPolicy?: 'gitignore' | 'all'; chatControls?: boolean; initialNavigation?: boolean; initialSessionId?: string; initialSessionScope?: 'superadmin'; managementProject?: boolean }): Promise<WorkbenchView>;
    openSessionView(sessionId: string): Promise<SessionOpenView>;
    openManagementSession(request: import('./session').ManagementSessionOpenRequest): Promise<import('./session').OpenedManagementSession>;
    readSessionExecution: import('./session').ReadSessionExecution;
    readProjectDraftConfiguration?(projectId: string, executorId?: string): Promise<import('./conversation-workbench').ProjectDraftConfiguration>;
    openProjectDraft?(path: string): Promise<ProjectDraftOpening>;
    readAgentProjectScopes(ids: string[]): Promise<Record<string, import('./agent-project-scope').AgentProjectScope>>;
    saveAgentProjectScope(id: string, scope: import('./agent-project-scope').AgentProjectScope): Promise<void>;
    listRooms?(projectId: string): Promise<RoomSummary[]>;
    roomTargets?(projectId: string): Promise<RoomTarget[]>;
    roomMentions?(request: RoomScope & {query: string}): Promise<RoomMention[]>;
    previewRoomReferences?(request: RoomScope & {text: string}): Promise<RoomReferencePreview>;
    readRoom?(request: RoomScope): Promise<RoomView>;
    changeRoom?(request: RoomChange): Promise<RoomView>;
    roomChains?(request: import('./room-chains').RoomChainRead): Promise<import('./room-chains').RoomChainReadResult>;
    changeRoomChain?(request: import('./room-chains').RoomChainChange): Promise<import('./room-chains').RoomChainSummary>;
    readProjectTags?(projectIds?: string[]): Promise<ProjectTagsSnapshot[]>;
    mutateProjectTags?(mutation: ProjectTagsMutation): Promise<ProjectTagsSnapshot>;
    discussionGroups?(request: import('./discussion-groups').DiscussionGroupsRead): Promise<import('./discussion-groups').DiscussionGroupsView>;
    changeDiscussionGroup?(request: import('./discussion-groups').DiscussionGroupChange): Promise<import('./discussion-groups').DiscussionGroupEntry>;
    listGameSaves?(request: import('./game-archive').GameArchiveListRequest): Promise<import('./game-archive').GameArchivePage>;
    readGameSave?(request: import('./game-archive').GameArchiveReadRequest): Promise<unknown>;
    writeGameSave?(request: import('./game-archive').GameArchiveWriteRequest): Promise<void>;
    readUiDocuments(names: string[]): Promise<Record<string, unknown>>;
    writeUiDocuments(documents: Record<string, unknown>): Promise<void>;
    listPinnedWindows?(): Promise<import('./pinned-windows').PinnedWindow[]>;
    setPinnedWindow?(change: import('./pinned-windows').PinnedWindowChange): Promise<void>;
    settings(sources: readonly SettingsWorkspaceSource[]): Promise<SettingsPort>;
    readKanbanHarnessDefaults?(): Promise<import('../settings').KanbanHarnessDefaultsView>;
    readKanbanHarnessModels?(profileId:string): Promise<import('@nestos/kanban/contracts').KanbanHarnessModel[]>;
    saveKanbanHarnessDefaults?(request: import('../settings').SaveKanbanHarnessDefaults): Promise<import('../settings').KanbanHarnessDefaults>;
    readDreamHarnessDefaults?(): Promise<import('../settings').DreamHarnessDefaultsView>;
    readDreamHarnessModels?(profileId: string): Promise<import('../settings').DreamHarnessModel[]>;
    saveDreamHarnessDefaults?(request: import('../settings').SaveDreamHarnessDefaults): Promise<import('../settings').DreamHarnessDefaults>;
    ocr(): Promise<OcrService>;
    initialFiles(): Promise<NestosInitialFiles>;
    projectSessions(): Promise<ProjectSessions>;
    skillsFiles(): Promise<IFileSystem>;
    toolboxView(): Promise<ToolboxView>;
    archiveExporter(): Promise<WorkbenchArchiveExporter>;
    archiveImporter(): Promise<WorkbenchArchiveImporter>;
    exportSession(sessionId: string): Promise<SessionExport>;
    exportRemoteSession(folder: string, profileId: string, sessionId: string, options?: OperationOptions): Promise<SessionExport>;
    openSystemPath(projectId: string, path: string, operationId: string): ReturnType<ProjectService['openSystemPath']>;
    resolveFavorite(folder: string, favoriteId: string): Promise<ResolvedProjectFavorite>;
    manageRemoteSession(folder: string, profileId: string, sessionId: string, command: NativeSessionCommand, options?: OperationOptions): Promise<HarnessConversationSnapshot>;
    manageRemoteSessions?(items: import('./projects').NativeSessionBatchTarget[], kind: 'archive' | 'unarchive' | 'delete',
        operationId: string, options?: OperationOptions): Promise<import('./projects').NativeSessionBatchResult[]>;
    requestArchivedNativeDeletion?(items: import('./projects').NativeSessionBatchTarget[], operationId: string):
        Promise<{operationId: string; state: 'accepted'}>;
    unmountProject(projectId: string): Promise<void>;
    conversationBranches(folder: string, profileId: string, sessionId: string, options?: OperationOptions): Promise<HarnessSession[]>;
    taskDetails(sessionId: string, taskId: string): Promise<TaskDetail>;
    taskAttachment: import('@nestos/durable-kernel/contracts').ReadTaskAttachment;
    sessionTasks(sessionId: string, options?: SessionTaskQuery): Promise<SessionTaskPage>;
    taskEvents(sessionId: string, taskId: string, options?: TaskEventQuery): Promise<TaskEventView>;
}
/** Client-reported metadata only; no message, stack, input or arbitrary details. */
export interface ClientDiagnostic {
    operation: string; operationId: string; sessionId?: string; stage: string;
    code: string; result: 'retrying' | 'failure' | 'success'; durationMs: number;
    confirmation?: {receivedAt:number; publishedAt:number; queueMs:number; readMs:number; renderMs:number; frameMs:number};
    remoteCode?: string; requestId?: string;
    scroll?: {
        gestures: number; steps: number; dropped: number; batches: number; maxBatch: number;
        queueMs: number; rpcMs: number; frameMs: number;
        starts?: number; moves?: number; vertical?: number; cancelled?: number; forwarded?: number;
        untracked?: number; local?: number; pointerMoves?: number; detached?: number; eventMs?: number; historyMs?: number;
        frames?: number; outputs?: number; truncated?: number; bottom?: number; pending?: number; received?: number;
    };
    http?: {
        browserSessionId: string; traceId: string; spanId: string; occurredAt: number;
        method: 'GET' | 'POST' | 'OTHER'; route: '/api/application' | '/api/application/events' | '/api/application/files' | '/api/health' | '/api/identity' | '/resource';
        rpcKind?: string; rpcMethod?: string; rpcMethods?: string[];rpcBatchSize?:number;rpcAttempt?:number;capabilityKind?:string;networkCode?:string; requestBytes?: number; status?: number; contentLength?: number;
        responseType?: 'json' | 'html' | 'text' | 'other'; errorKind?: 'abort' | 'network' | 'type' | 'other'; online?: boolean;
    };
}

/** Omit selectors to read the latest round in the selected (or current) branch. */
export interface SessionResponseQuery {branch?: string; operationId?: string; roundId?: string}
export interface SessionResponse {
    roundId: string;
    operationId?: string;
    status: import('@nestos/llm-session/contracts').Round['status'];
    text: string;
    finishReason?: string;
}
export interface SessionDraftRequest {
    sessionId?: string;
    branchName?: string;
    inputTarget?: import('@nestos/llm-flow/contracts').TargetRef;
    title: string;
    inputText: string;
    source?: { projectFolder?: string; sessionId?: string };
    folderSegments?: readonly string[];
}
export interface ApplicationClient { services: ApplicationServices; backend: ApplicationBackend }

import {warmWorkbenchNavigation} from './warm-workbench-navigation';
import {handoffStore,invalidateLinkedBoards} from '../session/blackboard';
import {sessionHandoffs,handoffTools,swarmTemplates} from '../kanban/handoff-tools';
import {protectManagementRepository} from '../superadmin/session-access';
import {deliveryTools} from '../session/deliveries';
import {sessionReleaseTools} from '../session/release';
import {resolveServiceProject,serviceProjectCandidate} from '../presets/managed-service-deployment';
import {mailCollection} from '../mail/collection';
import {stopMailArchiveCleanup} from '../mail/lifecycle';
import {isProjectDirectoryPreparation,prepareKanbanProjectDirectory} from '../presets/kanban-project-directory';
import {nativeRestartIdle} from '../kanban/restart-barrier';
import {requestManagementCleanup} from '../kanban/cleanup-review-conversations';
import {createIndependentCallExecutionReader,createSessionActivityReader} from '@nestos/llm-session';
import {originalSession} from '../projects/original-execution-session';
import {archiveTemporaryReviewSession} from '../kanban/temporary-review-session';
import {readRetainedHarnessConnection} from '../projects/harness-default-conversation';
import {createSessionExecutionReader} from '../session/execution-facts';
import {developmentCompletedResult} from '../presets/kanban-completed-result';
import {kanbanHarnessTarget} from '../presets/kanban-harness-target';
import {kanbanHarnessSettings} from '../presets/kanban-harness-settings';
import {kanbanHarnessDefaults} from '../kanban/harness-defaults';
import {dreamHarnessDefaults} from '../dream/harness-defaults';
import {NativeSessionRecovery} from '../projects/session-recovery';
import {createTaskRecovery} from '../kanban/task-recovery';
import {managedServiceDeployment,serviceDeploymentView} from '../presets/managed-service-deployment';
import {decisionConversations} from '../kanban/decision-conversations';
import {serviceDiagnosticsPlugins} from '../kanban/service-diagnostics-plugin';
import {kanbanSessionResource} from '../kanban/session-resource';
import {developmentDeliveryPlan} from '../presets/kanban-delivery-plan';
import {developmentSessionOperation} from '../presets/kanban-session-operation';
import {nativeSessionArchive} from '../projects/session-archive';
import {ensureKanbanConfiguration} from '../presets/kanban-global-configuration';
import {controlCall} from '../kanban/call-lifecycle';
import {kanbanJournalOptions} from '../kanban/host-policy';
import {developmentWorkExchange} from '../presets/kanban-channel-exchange';
import {cleanupStep, cleanupStage, type CleanupStep} from './cleanup-stage';
import {nativeSessionResource} from '../projects/session-resource';
import {OperationLifetime} from '../run/operation-lifetime';
import {nativeWorkPlanning} from '../presets/kanban-native-planning';
import {developmentDelivery} from '../presets/kanban-development-delivery';
import {developmentContinuation} from '../presets/kanban-development-continuation';
import {createSubmissionControl as submissionControl} from '@nestos/llm-session';
import {createSessionSubmission as sessionSubmission,recoverSubmissionHistory} from '@nestos/llm-session';
import {developmentLifecycle} from '../presets/kanban-development-lifecycle';
import {developmentWorkResources, developmentSessionResources} from '../presets/kanban-work-resources';
import {developmentReviewAdapter} from '../presets/kanban-development-review';
import {managementOperationScopes} from '../presets/kanban-management-operations';
import {itemOperationReporter} from '@nestos/kanban-development';
import {developmentBatchVerification} from '../presets/kanban-batch-verification';
import {createItemOperations} from '@nestos/kanban-development';
import {createPublishedOperation as publishedOperation} from '@nestos/llm-session';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';
import {developmentCatalog,kanbanWorkSkillProvider} from '@nestos/kanban-development';
import {handoffDevelopmentReports,inspectDevelopmentReports} from '../presets/kanban-report-delivery';
import {validateDevelopmentOptions, requiresDevelopmentProject} from '../presets/kanban-development-policy';
import {prepareHarnessDraftConnection} from '../projects/harness-draft-connection';
import {reportKanbanHealth, kanbanFailureCode} from '../kanban/health-events';
import {withProjectEnvironment} from '../projects/project-environment';
import {createPersonalKanban} from '../kanban/personal';
import {initializeManagedAgentDirectory} from '../kanban/managed-agent-ownership';
import type {ManagedAgentDirectory} from '../configuration/managed-agent-directory';
import {developmentPreparation,validateSoftwarePlanning} from '../presets/kanban-development';
import {developmentTaskRecheck} from '../presets/kanban-development-recheck';
import {observeDevelopmentPermissions,softwareApprovalModule} from '../presets/kanban-execution-permissions';
import type {KanbanApprovalModule} from '../kanban/decision-modules';
import {developmentObserver} from '../presets/kanban-development-observer';
import {startKanbanMonitor} from '@nestos/kanban/execution';
import {UserEventService} from '../events/service';
import {attachRuntimeEvents} from '../events/runtime-events';
import {DiagnosticJournal} from '../diagnostics/journal';
import {seedStudyFiles} from '../presets/study-files';
import {
    bindTwinWorkspaces, isCollectionExecutionSession, isTwinAnalysisSession, PublishedScannerCollector, PublishedScannerExecutor,
    resolveTwinExecution, type TwinWorkspaceBinding,
} from '@nestos/digital-twin';
import {SuperadminSwarmActions} from '../superadmin/swarm-actions';
import {FlowLibraryCommand,roomPath} from '@nestos/app-contracts';
import {recoverFlowSchedulers} from './flow-scheduler-recovery';
import {listDreamGitRepositories, readDreamGitHistory} from '../dream/git-history';
import {DreamHost} from '../dream/host';
import {DreamScheduleManager} from '../dream/schedule-manager';
import {DreamOutbox} from '../dream/outbox';
import {DreamDownstream} from '../dream/downstream';
import {DreamRecompute} from '../dream/recompute';
import {dreamSearchTools} from '../dream/search-tools';
import {DREAM_OUTBOX_INDEX} from '../dream/evidence-store';
import {dreamScheduleProgram, dreamRoundProgram} from '../dream/schedule-program';
import {dreamScheduleEffect} from '../dream/schedule-effect';
import {
    createSuperadminTools,
    createSuperadminTriggerEffect,
    superadminScheduleProgram,
    SuperadminService,
    SUPERADMIN_SESSIONS_FOLDER,
    type SuperadminHostPort,
} from '../superadmin';
import {isSuperadminSessionFolder, superadminInitialTitle} from '../superadmin/session-context';
import {createSessionBlackboardTools} from '../session/blackboard';
import {assertProjectSessionFolder} from '../superadmin/session-access';
import {RoomExecution} from '../rooms/execution';
import {RoomSpeech} from '../rooms/speech';
import {expireRooms, roomArchiveWorker} from '../rooms/archive';
import {RoomStore} from '../rooms/store';
import {RoomService} from '../rooms/service';
import {bindLocalApplicationServices} from '../host/application-services';
import {isRoomExecutionSession} from '../rooms/execution-session';
import {RoomChainExecution} from '../rooms/chain-execution';
import {workflowTurnGuard} from '../rooms/workflow-turn';
import {WorkflowExecution} from '../rooms/workflow-execution';
import {WorkflowSessionMaterials} from '../rooms/workflow-session';
import {WorkflowOperator} from '../rooms/workflow-service';
import {RoomChains} from '../rooms/chain-service';
import {authorizeScheduledRound} from '../dream/schedule-authority';
import {DREAM_SCHEDULE_INDEX} from '../dream/config-store';
import {migrateNotes} from './migrate-notes';
import {trackNotesCloze} from '../vfs/cloze-lifecycle';
import {createSessionTaskCallAuthority} from '../session/task-call-authority';
import {renewSessionWriteLease} from '../kernel/session-lease';
import {FlowInstallationService} from '../configuration/flow-installation';
import {FlowToolPackages} from '../configuration/flow-tool-packages';
import { createUsageCostEstimator } from '../projects/usage-estimator';
import {createSessionExecutionPreparer} from '../session/prepare-session-execution';
import { applicationStartupPolicy, type ApplicationStartupMode } from './startup-policy';
import { ConversationContexts } from './conversation-contexts';
import { conversationIdle } from './conversation-idle';
import { ConversationViews } from './conversation-views';
import { recoverInstructionQueues } from '../session/instruction-queue-recovery';
import { StartupCoordinator } from './startup-coordinator';
import { ProjectSyncService, type ProjectSyncProvider } from '../projects/sync/service';
import type { Coordinator } from '@nestos/vfs-sync';
import { seedDefaultFlows } from '../presets/default-flows';
import { createAgentFlowAvailability } from '../configuration/agent-flow-availability';
import {createAgentPublicationDependencies} from '../configuration/agent-publications';
import { createAgentCompositionPreparation } from '../configuration/agent-composition';
import { createRemoteExecutionProvider } from '../projects/execution/remote-provider';
import { ProjectExecutionService } from '../projects/execution/service';
import { RemoteExecutionIsolationUnavailable } from '../projects/execution/policy';
import type { ProjectExecutionProvider } from '../projects/execution/contracts';
import { attachProjectDraftRecovery } from './project-draft-recovery';
import { diagnosticFailure } from '../diagnostics/failure';
import { ProjectRemoteMountService, type RemoteFileSourceProvider } from '../projects/remote-mounts';
import { HarnessConnectionService } from '../projects/harness-connections';
import { createHarnessExecutionProvider } from '../projects/harness-execution';
import {createTaskAssetReader} from './task-assets';
import { createHarnessCleanupState } from '../projects/harness-cleanup-state';
import {createHarnessCleanupContextReader, createHarnessContextCleanup} from '../projects/harness-context-cleanup';
import { FSError } from '@nestos/vfs-core';
import { ModelConfigurationCommands } from '../configuration/model-commands';
import { resumeSessionDeletions } from './resume-session-deletions';
import { SessionLifecycleService } from '@nestos/llm-session';
import {createArchivedNativeDeletion} from '../session/archived-native-deletion-target';
import { SessionDeletionWorker } from '@nestos/llm-session';
import type { IStorageBackend, MountOptions } from '@nestos/vfs-core';
import type { LLMDeviceDriver, CodexAppServerTransport } from '@nestos/kernel-adapters/llm/core';
import { t, traceBoot, createModuleLogger, randomUUID } from '@nestos/common';
import { type ILLMLogger } from '@nestos/driver-llm/contracts';
import {
    SessionRepository, SessionDirectoryStorageResolver, createInstructionQueueSessions, SessionExecutionActivity,
    VFSAgentService, FlowEngine, FlowDefinitionStore,
} from '@nestos/llm-session';
import { createKernelRuntime, type HeadlessKernelRuntime, type CreateKernelRuntimeOptions } from './create-kernel-runtime';
import { ProjectService } from '../projects/project-service';
import { RunCatalog } from '../run/run-catalog';
import { SessionFilesService } from '../vfs/session-files';
import { DirectoryMountService, type DirectorySourceProvider } from '../vfs/directory-mounts';
import { SessionUnfinishedTasksError } from '../vfs/errors';
import { createSessionAttachmentMounts } from '../vfs/session-attachments';
import { acquireSessionProcessContext, type SessionProcessFactory } from '../vfs/session-process-context';
import { workspaceRoot } from '../session/workspace-paths';
import { SessionLeaseStore, type SessionOwnerKind } from '../kernel/session-lease';
import { recoverSessionsWithLeases } from './session-recovery';
import { createConversationSystem } from './conversation-system';
import { createInfrastructure } from './infrastructure';
import { syncSkillsToKernel } from '../kernel/sync-skills';
import type { DigitalTwinService } from '../digital-twin/service';
import { createNativeDigitalTwin } from '../digital-twin/native-service';
import {sessionChannelSkillSource} from '../projects/session-channel-skills';

export interface ApplicationPlatformServices {
    sessionFiles: SessionFilesService;
    directoryMounts: DirectoryMountService;
}

export interface ApplicationKernelPlatform {
    additionalTools?: CreateKernelRuntimeOptions['additionalTools'];
    scopeForEffect?: CreateKernelRuntimeOptions['scopeForEffect'];
    fileContextForScope?: CreateKernelRuntimeOptions['fileContextForScope'];
    createSessionProcesses?: SessionProcessFactory;
    configureSession?: CreateKernelRuntimeOptions['configureSession'];
    skillSource?: CreateKernelRuntimeOptions['skillSource'];
    skillSourceForSession?: CreateKernelRuntimeOptions['skillSourceForSession'];
    skillToolHandlerFactory?: CreateKernelRuntimeOptions['skillToolHandlerFactory'];
    /** Bind host factories to initialized file grants before any Session recovery. */
    configure?(kernel: HeadlessKernelRuntime, services: ApplicationPlatformServices): void | Promise<void>;
    /** Host reconciliation after acquiring the Session write lease, before recovering tasks. */
    beforeSessionRecovery?(sessionId: string): Promise<void>;
    /**
     * Host-provided isolated workspace manager for chat-embedded Flow runs.
     *
     * Flows whose frozen run policy asks for a non-shared workspace mode need this port; when it
     * is absent the executor fails closed with `requires a configured workspace manager` (the
     * Web host has no workspace channel). See doc/design/flow-execution-model.md.
     */
    flowWorkspaceManager?: import('@nestos/llm-flow').FlowWorkspaceManager;
}

export interface ApplicationRuntime {
    archivedNativeDeletion?: ReturnType<typeof createArchivedNativeDeletion>;
    sessionArchiveFiles?: import('@nestos/app-contracts/services').SessionArchiveFiles;
    roomExecution?: Pick<RoomExecution, 'admit'>;
    roomBackend?: import('@nestos/app-contracts/services').LocalApplicationServices['roomBackend'];
    roomChainService?: RoomChains;
    authorizeWorkflowWrite?(projectId: string): Promise<void>;
    sessionHandoffs?:import('@nestos/app-contracts/services').HandoffPort;
    roomWorkflows?: import('@nestos/app-contracts/services').RoomWorkflowOperatorPort;
    sessionRecovery: NativeSessionRecovery;
    serviceControl?:import('@nestos/app-contracts/services').RuntimeServiceControl;
    events: UserEventService;
    diagnostics: DiagnosticJournal;
    /** Host-only callback/token capability; it is never part of the frontend services graph. */
    toolConnections?: import('@nestos/app-contracts/services').ToolConnectionAccess;
    editorSwapStore?: import('@nestos/app-contracts/services').EditorSwapStore;
    /** Trusted host preparation and dispatch; this service is not an RPC contract. */
    independentCalls?: import('@nestos/llm-session').IndependentCallService;
    flowInstallations: import('@nestos/app-contracts/services').FlowInstallations;
    toolPackages: import('@nestos/app-contracts/services').ToolPackages;
    digitalTwin?: DigitalTwinService;
    /** Host-only Dream lifecycle; application transport does not expose this capability yet. */
    dream?: DreamHost;
    superadmin?: SuperadminService;
    kanban?: import('@nestos/kanban/contracts').KanbanClient;
    kanbanHarnessDefaults?:ReturnType<typeof kanbanHarnessDefaults>['api'];
    dreamHarnessDefaults?:ReturnType<typeof dreamHarnessDefaults>['api'];
    vfs: import('@nestos/vfs-core').IVFSManager;
    llmDriver: LLMDeviceDriver;
    agentService: VFSAgentService;
    managedAgents: ManagedAgentDirectory;
    configuration: ModelConfigurationCommands;
    sessionRepository: SessionRepository;
    sessionLifecycle: import('@nestos/app-contracts/services').SessionLifecycleService;
    flowEngine: FlowEngine;
    sessionFiles: SessionFilesService;
    directoryMounts: DirectoryMountService;
    projects: ProjectService;
    executionConnections: HarnessConnectionService;
    projectSync?: ProjectSyncService;
    kernel: HeadlessKernelRuntime;
    sessionManager: import('@nestos/llm-session').SessionManager;
    commandBus: import('@nestos/llm-session').CommandBus;
    runCatalog: RunCatalog;
    createView(): Promise<import('./conversation-system').OwnedConversationView>;
    openConversation(sessionId: string): Promise<import('./conversation-contexts').ConversationLease>;
    conversationObservation?: Pick<ConversationContexts, 'subscribe' | 'activeSnapshot'>;
    startBackground?(): void;
    prepareSession?(sessionId: string): Promise<boolean>;
    quiesce(): Promise<void>;
    dispose(): Promise<void>;
}

export interface ApplicationRuntimeOptions {
    kanbanReadContext?: NonNullable<Parameters<typeof createPersonalKanban>[6]>['listReadContext'];
    workflowExternal?:import('../rooms/workflow-external').WorkflowExternalPort;
    workflowRepository?: import('../rooms/workflow-repository').WorkflowRepositoryFactory;
    sessionArchiveFiles?: import('@nestos/app-contracts/services').SessionArchiveFiles;
    /** Trusted build identity of the running host, independent of a next-start release pointer. */
    runningVersion?: string;
    serviceControl?:import('@nestos/app-contracts/services').RuntimeServiceControl;
    /** Trusted host configuration keyed by decision module id. */
    kanbanModulePermissions?: Readonly<Record<string,unknown>>;
    kanbanApprovalModules?: readonly KanbanApprovalModule[];
    kanbanSkillContributions?: readonly import('@nestos/kanban/contracts').KanbanSkillContribution[];
    kanbanSkillProviders?: readonly import('@nestos/kanban/contracts').KanbanSkillProvider[];
    kanbanSkillPermissions?(input:import('../presets/kanban-native-workspace').NativeWorkInput,projectId:string,
        source?:{serverId:string;projectId:string}):Promise<readonly string[]>;
    /** Optional host integrations own bindings and execution, never the portable board library. */
    configureKanban?(context: {fs: import('@nestos/vfs-core').IFileSystem; service: import('@nestos/kanban').KanbanModuleHandle;
        kernel: import('@nestos/durable-kernel').Kernel; calls?: import('@nestos/llm-session').IndependentCallService;
        sessions: SessionRepository; prepareSession(id: string): Promise<boolean>}): Promise<Array<{scan(): Promise<void>; quiesce(): Promise<void>}>>;
    toolConnections?: import('@nestos/app-contracts/services').ToolConnectionAccess;
    /** The host resolves only trusted, locally available tool packages. */
    toolDependencies?: import('@nestos/app-contracts/services').ToolDependencyResolver;
    /** Interactive hosts activate background tasks after their first workspace is ready. */
    startupMode?: ApplicationStartupMode;
    dreamHotLoadTokenLimit?: number;
    sync?: { provider: ProjectSyncProvider; coordinator: Coordinator };
    directAgentPolicy?: import('@nestos/llm-session/contracts').DirectAgentPolicy;
    contextEngineOptions?: CreateKernelRuntimeOptions['contextEngineOptions'];
    agentResolution?: import('@nestos/llm-session').AgentResolutionPolicy;
    backend: IStorageBackend;
    /** Host-owned shared configuration and per-user accounting storage. */
    configurationReadonly?: boolean;
    accountId?: string;
    moduleAuthorization?: (action: import('@nestos/app-contracts/user-permissions').UserModuleAction, resourceId?: string) => void;
    personalModels?: import('@nestos/kernel-adapters/llm/core').PersonalModelStorage;
    globalModelAccess?: import('@nestos/kernel-adapters/llm/core').GlobalModelAccess;
    cellsConfigurationReadonly?: boolean;
    managedCellsAccess?: import('../projects/managed-cells-access').ManagedCellsAccess;
    costStorageRoot?: string;
    sharedLlmConfiguration?: boolean;
    additionalMounts?: Array<{ path: string; backend: IStorageBackend; options?: MountOptions }>;
    directorySourceProvider?: DirectorySourceProvider;
    remoteSourceProvider?: RemoteFileSourceProvider;
    projectExecutionProvider?: ProjectExecutionProvider;
    /** Host startup cwd, mounted into newly created Sessions only. */
    defaultSessionDirectory?: string;
    configureSessionFiles?(files: SessionFilesService): void | Promise<void>;
    kernelPlatform?: ApplicationKernelPlatform;
    llmLogger?: ILLMLogger;
    mcp?: import('@nestos/kernel-adapters/llm/core').MCPConnectionOptions;
    codexTransport?: CodexAppServerTransport;
    providerAuthorization?: import('@nestos/kernel-adapters/llm/core').ProviderAuthorizationHost;
    ownerKind?: SessionOwnerKind;
    digitalTwinAutoStart?: boolean;
    /** Server-owned workspace binding with a membership/authority check on each access. */
    digitalTwinWorkspace?: TwinWorkspaceBinding;
    /** Additional server-authorized workspace handles; organization fs may be shared across user runtimes. */
    digitalTwinWorkspaces?: TwinWorkspaceBinding[];
    /**
     * Stable token identifying this host window/tab for Session write leases. A reload of the
     * same window reuses it and may take over the leases its predecessor still holds, while a
     * second window keeps its own token (default: a fresh random token per runtime).
     */
    sessionOwnerToken?: string;
    /** Explicit cross-host clock-error budget for Session leases (default 0). */
    sessionLeaseSkewMs?: number;
    superadminHost?: SuperadminHostPort;
    onProgress?(message: string): void;
}

/** Host-owned system startup. Contains no DOM, routing or editor initialization. */
export async function createApplicationRuntime(options: ApplicationRuntimeOptions): Promise<ApplicationRuntime> {
    const diagnostics = new DiagnosticJournal();
    const policy = applicationStartupPolicy(options.startupMode);
    const startup = new StartupCoordinator({trace: traceBoot, report: (stage, error) => {
        diagnostics.record({module: 'application', operation: 'application.startup', stage, result: 'failure', level: 'warn',
            ...diagnosticFailure(error instanceof AggregateError ? error.errors[0] : error)});
    }});
    const cleanupFns: CleanupStep[] = [];
    const sourceCleanupFns: Array<() => void | Promise<void>> = [];
    let remoteConnections: ProjectRemoteMountService | undefined;
    const injectedMCP = options.mcp;
    options = { ...options,mcp:{ ...injectedMCP,
        diagnostic: event => {
            diagnostics.record({...event, module: 'mcp', operation: 'mcp.connection', level: event.result === 'failure' ? 'error' : 'info'});
            injectedMCP?.diagnostic?.(event);
        },
        extensions:[...(injectedMCP?.extensions ?? [])],
        resolveCredential:injectedMCP?.resolveCredential ?? options.remoteSourceProvider?.resolveCredential?.bind(options.remoteSourceProvider),
        beforeSave:async (server,previous) => { await injectedMCP?.beforeSave?.(server,previous);  },
        beforeDelete:async id => { await injectedMCP?.beforeDelete?.(id);  },
        configurationChanged:async () => { await injectedMCP?.configurationChanged?.();  },
    } };
    const logStep = (label: string) => { console.log(`[Boot] ${label}`); options.onProgress?.(label); };
    try {
        // ── 1-2. VFS + LLM device driver ───────────────────────────────────────────
        const { vfs, systemFS, llmDriver, logIO, closeCodexTransport } = await createInfrastructure({ ...options, authorizeModelUse: () => options.moduleAuthorization?.('models.use'), llmInitialization: policy.llm, deviceInitialization: policy.devices, preloadDirectories: [] });
        // The VFS owns every other resource, so it is disposed last.
        sourceCleanupFns.push(() => vfs.dispose());
        await diagnostics.attach(systemFS);
        sourceCleanupFns.push(() => diagnostics.dispose());
        await ensureKanbanConfiguration(systemFS,options.configurationReadonly);
        if (closeCodexTransport) cleanupFns.push(closeCodexTransport);
        if (policy.mcp === 'before-ready') await traceBoot('mcp.startup', () => llmDriver.waitForMCPStartup());

        // ── 3. Core services ───────────────────────────────────────────────────────

        logStep(t('boot.coreServices'));
        const [agentFiles, flowFiles, homeFiles, promptHistoryFiles] = await traceBoot('core.openFileSystems', () => Promise.all([
            vfs.openFileSystem(workspaceRoot('agents')), vfs.openFileSystem(workspaceRoot('flows')), vfs.openFileSystem('/home/admin'),
            vfs.openFileSystem('/home/admin/.config/nestos/prompt-history'),
        ]));
        await traceBoot('notes.migrate', () => migrateNotes(homeFiles));
        const notesFiles = await vfs.openFileSystem(workspaceRoot('notes'));
        cleanupFns.push(trackNotesCloze(notesFiles));
        await traceBoot('notes.seedStudyFiles', () => seedStudyFiles(notesFiles));
        const managedAgents = await traceBoot('agents.directory', () => initializeManagedAgentDirectory(agentFiles, systemFS,
            options.accountId ?? 'admin', options.configurationReadonly));
        const agentService = new VFSAgentService(agentFiles, llmDriver, { translate: t, logger: createModuleLogger('llm-conversation'), traceBoot }, managedAgents);
        cleanupFns.push(() => agentService.dispose());
        const projectSync = options.sync ? new ProjectSyncService(options.sync.provider, options.sync.coordinator) : undefined;
        if (projectSync) cleanupFns.push(() => projectSync.dispose());
        const configuration = new ModelConfigurationCommands(agentService);
        cleanupFns.push(() => configuration.dispose());
        const sessionRepository     = new SessionRepository(systemFS, async id => {
            if (await projects.initializeSession(id, isSuperadminSessionFolder)) return;
            if (!options.defaultSessionDirectory) return;
            if (directoryMounts.getHome()) await directoryMounts.mountHome(id);
            else await directoryMounts.setWorkspace(id, options.defaultSessionDirectory);
        }, createModuleLogger('session-storage'), superadminInitialTitle, isCollectionExecutionSession);
        cleanupFns.push(cleanupStep('sessionRepository.dispose', () => sessionRepository.dispose()));
        const repositoryReady = startup.task('sessionRepository.init (parallel)', () => sessionRepository.init())();
        const flowEngine     = new FlowEngine(flowFiles);
        await traceBoot('flowEngine.init', () => flowEngine.init());

        // Durable Kernel with application-owned capability injection.
        const ts = performance.now();
        const systemMounts = createSessionAttachmentMounts(sessionRepository);
        cleanupFns.push(() => systemMounts.dispose());
        const sessionFiles: SessionFilesService = new SessionFilesService(systemFS, id => systemMounts.forSession(id),
            // Saved host directories open on first use: mounting a Session must not pay for
            // every bookmark at startup.
            sourceId => directoryMounts.resolveSource(sourceId));
        await traceBoot('sessionFiles.initialize', () => sessionFiles.initialize());
        sessionFiles.registerSource('admin-home', homeFiles);
        await options.configureSessionFiles?.(sessionFiles);
        if (options.directorySourceProvider) cleanupFns.push(() => options.directorySourceProvider!.dispose());
        cleanupFns.push(cleanupStep('sessionFiles.dispose', () => sessionFiles.dispose()));
        let mountChanged: (id: string) => Promise<void> = async () => {};
        let mountGuard: (id: string) => Promise<void> = async () => {};
        const directoryMounts: DirectoryMountService = new DirectoryMountService(systemFS, sessionFiles, options.directorySourceProvider,
            id => mountGuard(id), id => mountChanged(id),
            async (id): Promise<string | undefined> => {
                const {folder} = await sessionRepository.getManifest(id);
                return isSuperadminSessionFolder(folder) ? undefined : (await projects.forFolder(folder))?.project.directory;
            });
        cleanupFns.push(() => directoryMounts.dispose());
        const directoryReady = startup.task('directoryMounts.init (parallel)', () => directoryMounts.init())();
        const projects = new ProjectService(systemFS, sessionRepository, directoryMounts, sessionFiles,
            id => prepareDraftExecution(id));
        projects.listReadContext=options.kanbanReadContext;
        sessionRepository.setNavigationContext(options.kanbanReadContext);
        const sessionRecovery = new NativeSessionRecovery(() => remoteConnections);
        cleanupFns.push(cleanupStep('sessionRecovery.close', () => sessionRecovery.close()));
        const prepareDraftExecution = createSessionExecutionPreparer({
            openSession: (...args) => kernel.kernel.openSession(...args),
            createSession: (...args) => kernel.kernel.createSession(...args),
        });
        cleanupFns.push(cleanupStep('projects.dispose', () => projects.dispose()));
        let remoteGuard = async (id: string) => mountGuard(id);
        if (options.remoteSourceProvider) {
            const affected = async (projectId: string) => {
                const result: string[] = [];
                const [sessions, folders] = await Promise.all([sessionRepository.listSummaries(), sessionRepository.listFolders()]);
                for (const session of sessions) {
                    if ((await projects.forFolder(session.folder, folders))?.project.id === projectId) result.push(session.id);
                }
                return result;
            };
            const remote = new ProjectRemoteMountService(systemFS, options.remoteSourceProvider,
                async projectId => { for (const id of await affected(projectId)) await remoteGuard(id); },
                async projectId => { for (const id of await affected(projectId)) { await sessionFiles.invalidate(id); await mountChanged(id); } }, diagnostics, options.cellsConfigurationReadonly, options.managedCellsAccess);
            remote.estimateUsage = createUsageCostEstimator(() => agentService.getPricingConfig());
            sourceCleanupFns.push(() => remote.dispose());
            await remote.init(); remoteConnections = remote; projects.remoteMounts = remote;
            remote.existingProjectIds = () => projects.storedProjectIds();
            remote.projectSummaries = () => projects.storedProjectSummaries();



            projects.execution = new ProjectExecutionService(remote,
                options.projectExecutionProvider ?? createRemoteExecutionProvider(sessionFiles, options.remoteSourceProvider));
        }

        projects.navigationFromIndex = policy.navigation === 'index';
        const initializeProjects = startup.task('projects.initialize', async () => {
            await Promise.all([repositoryReady, directoryReady]);
            await traceBoot('projects.remoteReferences', async () => remoteConnections?.reconcileReferences());
            await traceBoot('projects.sources', () => projects.initializeSources(!options.configurationReadonly));
            await traceBoot('projects.init', () => projects.ensureStartup(options.defaultSessionDirectory));
            await traceBoot('projects.root', () => projects.ensureManagementProject());
        });
        if (policy.projects === 'before-ready') await initializeProjects();
        const executionConnections = new HarnessConnectionService(systemFS, options.remoteSourceProvider ? {
            list: id => remoteConnections?.list(id) ?? [],
            resolveConnection: async id => { await initializeProjects(); return remoteConnections!.resolveConnection(id); },
            projectHarness: async (id, settings) => { await initializeProjects(); return remoteConnections!.projectHarness(id, settings); },
        } : undefined);
        projects.harnessDraftConnection = async (id, target) => {
            await initializeProjects();
            if (!projects.remoteMounts) throw new Error('REMOTE_PROJECT_UNAVAILABLE');
            return prepareHarnessDraftConnection(executionConnections, projects.remoteMounts, id, target);
        };
        agentService.configureHarnessConnections(id => executionConnections.freeze(id), async () =>
            (await executionConnections.list()).flatMap(record => record.connection ? [record.connection] : []), {
            get: id => executionConnections.get(id), save: (connection, revision) => executionConnections.save(connection, revision),
            remove: (id, revision) => executionConnections.remove(id, revision),
            targets: async () => { await initializeProjects(); return executionConnections.targets(await projects.list()); },
        });
        const approvalModules=remoteConnections&&options.remoteSourceProvider
            ?[softwareApprovalModule(options.kanbanModulePermissions?.['software-development']),...options.kanbanApprovalModules??[]]:[];
        const publishedModuleVersions=new Map(approvalModules.map(module=>[module.id,module.version]));
        let harnessKernel: HeadlessKernelRuntime | undefined;
        let ensureExecutionWrite = async (_id: string): Promise<void> => { throw new FSError('ECONFLICT', 'Session ownership is not ready'); };
        let mayCollectContext = (_id: string): boolean => false;
        let digitalTwin: DigitalTwinService | undefined;
        let dreamHost: DreamHost | undefined;
        let readDreamHarnessDefault: ((stage: import('@nestos/app-contracts/settings').DreamHarnessStage) => Promise<import('@nestos/app-contracts/settings').DreamHarnessSelection | undefined>) | undefined;
        let dreamSchedules: DreamScheduleManager | undefined;
        let dreamOutbox: DreamOutbox | undefined;
        let dreamRecompute: DreamRecompute | undefined;
        let handoffs:ReturnType<typeof sessionHandoffs>;
        let superadmin: SuperadminService | undefined;
        let runtimeServicesRef: import('@nestos/app-contracts/services').LocalApplicationServices | undefined;
        let notifyMailDownload: ((operationId: string) => Promise<void>) | undefined;
        const twinServices: DigitalTwinService[] = [];
        const executionTwin = async (sessionId: string) => {
            const dream = await dreamHost?.forSession(sessionId);
            return dream ?? resolveTwinExecution(twinServices, sessionId);
        };
        const sessionWithoutFiles = (id: string) => isRoomExecutionSession(id) || isTwinAnalysisSession(id);
        const release = sessionReleaseTools(options.serviceControl?.sessionRelease, async (id,verify) => {
            const {folder,parentSessionId} = await sessionRepository.getManifest(id);
            if (parentSessionId || isSuperadminSessionFolder(folder) || sessionWithoutFiles(id)) return;
            const scope = await projects.forFolder(folder);
            if (scope) return (verify ? resolveServiceProject : serviceProjectCandidate)(projects.remoteMounts, scope.project.id);
        }, async (sessionId,id) => {
            options.moduleAuthorization?.('tools.use',id);
            if (id === 'nestos_deploy') await ensureExecutionWrite(sessionId);
        });
        const kernel: HeadlessKernelRuntime = await traceBoot('createKernelRuntime', () => createKernelRuntime({
            authorizeProgram: options.moduleAuthorization ? kind => {
                if (kind.startsWith('flow.')) options.moduleAuthorization?.('flows.execute');
                if (kind.startsWith('room.')) options.moduleAuthorization?.('swarms.use');
                if (kind === 'llm.agent' || kind === 'llm.plan') options.moduleAuthorization?.('agents.execute');
            } : undefined,
            additionalEffectTools: [
                ...release.tools,
                ...handoffTools(()=>handoffs,sessionRepository),
                ...deliveryTools(() => kernel.kernel, sessionRepository),
                ...dreamSearchTools(() => kernel.kernel, () => dreamHost),
                ...createSuperadminTools(() => superadmin),
                ...createSessionBlackboardTools(() => kernel.kernel, () => sessionRepository),
            ],
            harnessExecution: createHarnessExecutionProvider(executionConnections, {
                readTaskAsset: createTaskAssetReader(() => harnessKernel!.kernel, systemFS),
                readRetainedConnection:(sessionId,binding)=>readRetainedHarnessConnection(harnessKernel!.kernel,sessionId,binding),
                stateForCleanup: createHarnessCleanupState(() => harnessKernel!.kernel, id => ensureExecutionWrite(id)),
                readContextForCleanup: createHarnessCleanupContextReader(() => harnessKernel!.kernel, id => ensureExecutionWrite(id)),
                settleContextForCleanup: createHarnessContextCleanup(() => harnessKernel!.kernel, id => ensureExecutionWrite(id)),
            }),
            systemFS,
            authorizeTaskCall: async (plan, owner, phase) => {
                await (await executionTwin(owner.sessionId))?.authorizeScannerCall(plan, owner, phase);
                await createSessionTaskCallAuthority({
                    assertOwned: id => ensureExecutionWrite(id),
                    isDeleting: id => sessionRepository.isSessionDeletionPending(id),
                    isMoving: async id => !await projects.sessionMoves.ready(id),
                })(plan, owner, phase);
            },
            contextEngineOptions: options.contextEngineOptions,
            contextGc: { canCollectSession: id => mayCollectContext(id) },
            llmDriver,
            authorizeTool: async (request, context) => {
                await superadmin?.authorizeToolRequest(request.toolId, context.sessionId);
                options.moduleAuthorization?.('tools.use', request.toolId);
                await dreamHost?.authorizeScannerTool(context.sessionId);
                return (await executionTwin(context.sessionId))?.authorizeTool(request, context);
            },
            authorizeLlm: async (request, context) => {
                if (isRoomExecutionSession(context.sessionId)) return;
                await superadmin?.authorizeModelMessages(context.sessionId, request.request.messages, context.taskId);
                return (await executionTwin(context.sessionId))?.authorizeLlm(request, context);
            },
            authorizeMedia: async (request, context) => (await executionTwin(context.sessionId))?.authorizeMedia(request, context),
            storageResolver: new SessionDirectoryStorageResolver(systemFS),
            maxConcurrent: 20,
            sessionWithoutFiles,
            fileContextForSession: async id => {
                const collection = await (await executionTwin(id))?.collectionFiles(id, mailCollection(vfs, notifyMailDownload));
                if (collection) return collection;
                const project = await projects.forFolder((await sessionRepository.getManifest(id)).folder);
                const started = performance.now(), projectId = project?.project.id;
                const execution = projectId && await projects.execution?.acquire(projectId, id).catch(error => {
                    // Skill reads use the Session scope even when the node cannot attach a shell.
                    if (!(error instanceof RemoteExecutionIsolationUnavailable)) throw error;
                    diagnostics.record({module: 'application', operation: 'session.execution', operationId: randomUUID(),
                        stage: 'process.capabilities', result: 'failure', level: 'warn', code: error.remoteCode,
                        reason: 'file-access-only', projectId, sessionId: id, durationMs: Math.round(performance.now() - started)});
                    return undefined;
                });
                if (execution) return execution;
                const remote = project && (projects.fileSource(project).kind === 'remote' || projects.remoteMounts?.list(project.project.id).length);
                const variables = project && !remote && options.kernelPlatform?.createSessionProcesses ? (await projects.localExecutionSettings(project.project.id)).variables : undefined;
                const context = await acquireSessionProcessContext(sessionFiles, id, remote ? undefined : options.kernelPlatform?.createSessionProcesses,
                    () => directoryMounts.processMounts(id));
                return variables ? withProjectEnvironment(context,variables) : context;
            },
            configureSession: (id, scope) => sessionWithoutFiles(id) ? undefined : options.kernelPlatform?.configureSession?.(id, scope),
            additionalTools: options.kernelPlatform?.additionalTools,
            scopeForEffect: options.kernelPlatform?.scopeForEffect,
            fileContextForScope: options.kernelPlatform?.fileContextForScope || options.projectExecutionProvider || options.remoteSourceProvider?.process ? async (id, scopeId) => {
                const project = await projects.forFolder((await sessionRepository.getManifest(id)).folder);
                const execution = project && await projects.execution?.acquire(project.project.id, id, scopeId);
                if (execution) return execution;
                if (project && (projects.fileSource(project).kind === 'remote' || projects.remoteMounts?.list(project.project.id).length))
                    throw new FSError('ECAPABILITY', 'Remote server does not provide command execution');
                if (!options.kernelPlatform?.fileContextForScope) throw new FSError('ECAPABILITY', 'Workspace scope provider is unavailable');
                const variables = project ? (await projects.localExecutionSettings(project.project.id)).variables : undefined;
                const context = await options.kernelPlatform.fileContextForScope(id, scopeId);
                return variables ? withProjectEnvironment(context,variables) : context;
            } : undefined,
            skillSource: options.kernelPlatform?.skillSource,
            skillSourceForSession: remoteConnections ? files => {
                const local=options.kernelPlatform?.skillSourceForSession?.(files)??options.kernelPlatform?.skillSource;
                return sessionChannelSkillSource(files,local,{kernel:()=>harnessKernel?.kernel,
                    manifest:id=>sessionRepository.getManifest(id),project:folder=>projects.forFolder(folder),remote:remoteConnections!,
                    publishedModuleVersion:id=>publishedModuleVersions.get(id)});
            } : options.kernelPlatform?.skillSourceForSession,
            skillToolHandlerFactory: options.kernelPlatform?.skillToolHandlerFactory,
            beforeRecover: async runtime => {
                harnessKernel = runtime;
                if (!options.configurationReadonly) await traceBoot('kernel.activitySummary', () => runtime.kernel.migrateActivityIndex());
                if (!options.configurationReadonly) await runtime.kernel.use({
                    id: 'managed-agent-lifecycle', version: '1', install() {},
                    onSessionClosed: id => managedAgents.endSession(id),
                });
                await directoryReady;
                mountChanged = id => runtime.disposeSession(id);
                mountGuard = async id => {
                    let exists = false;
                    for await (const session of runtime.kernel.listSessions()) if (session.id === id) { exists = true; break; }
                    if (exists && (await runtime.kernel.listSessionTasks(id)).some(task => !['succeeded', 'failed', 'cancelled'].includes(task.status))) {
                        throw new SessionUnfinishedTasksError(id);
                    }
                };

                await options.kernelPlatform?.configure?.(runtime, { sessionFiles, directoryMounts });
            },
            // Recover Sessions only after this host acquires their lease.
            recover: false,
        }));
        const kernelCore = kernel.kernel;
        agentService.configurePublicationDependencies(createAgentPublicationDependencies(new FlowDefinitionStore(flowEngine, kernel.dagPlugins), kernel.dagPlugins));
        agentService.configureFlowAvailability(createAgentFlowAvailability(flowEngine, new FlowDefinitionStore(flowEngine, kernel.dagPlugins), kernel.dagPlugins));
        agentService.configureAgentPreparation(createAgentCompositionPreparation(new FlowDefinitionStore(flowEngine, kernel.dagPlugins), agentService, flowEngine));
        const skillsReady = traceBoot(policy.skills === 'before-ready' ? 'syncSkillsToKernel' : 'syncSkillsToKernel (background)', () => syncSkillsToKernel(llmDriver, kernel));
        void skillsReady.catch(error => console.warn('[Boot] Skill initialization failed', error));

        digitalTwin = createNativeDigitalTwin(options.digitalTwinWorkspace?.fs ?? systemFS, sessionRepository, kernelCore, agentService, options.ownerKind ?? 'tauri', projects, options.digitalTwinWorkspace);
        twinServices.push(digitalTwin);
        const twinIds = new Set([options.digitalTwinWorkspace?.twinId ?? 'personal']);
        for (const workspace of options.digitalTwinWorkspaces ?? []) {
            if (twinIds.has(workspace.twinId)) throw new Error('TWIN_WORKSPACE_DUPLICATE');
            twinIds.add(workspace.twinId);
            twinServices.push(createNativeDigitalTwin(workspace.fs ?? systemFS, sessionRepository, kernelCore, agentService,
                options.ownerKind ?? 'tauri', projects, workspace));
        }
        bindTwinWorkspaces(twinServices);
        const leaseStore = new SessionLeaseStore(systemFS, {
            ...(options.sessionLeaseSkewMs ? { skewMs: options.sessionLeaseSkewMs } : {}),
        });
        const ownerToken = options.sessionOwnerToken ?? randomUUID();
        const ownerId = `${options.ownerKind ?? "tauri"}-${ownerToken}`;
        await repositoryReady;
        const deletionIntents = await sessionRepository.pendingSessionDeletions();
        const movingSessions = await sessionRepository.pendingStorageSessionIds();
        const excluded = await traceBoot('resumeSessionDeletions',
            () => resumeSessionDeletions(sessionRepository, kernelCore, leaseStore, { id: ownerId, kind: options.ownerKind ?? 'tauri' }, deletionIntents));
        for (const id of movingSessions) excluded.add(id);
        // Boot recovery runs one callback per Session; accumulate them so the log attributes
        // the untraced part of createKernel to a concrete callback instead of leaving a gap.
        const observed: Record<string, number> = {};
        const recovery = await traceBoot('recoverSessionsWithLeases', () => recoverSessionsWithLeases(kernelCore, leaseStore,
            { id: ownerId, kind: options.ownerKind ?? 'tauri' }, 10_000, async (id, ensureLeases) => {
                await initializeProjects();
                await skillsReady;
                if (isRoomExecutionSession(id)) return;
                if (!isTwinAnalysisSession(id) && !id.startsWith('dream-schedule-')) {
                    await measureCallbacks(observed, 'adoptSession', () => projects.adoptSession(id, folder => sessionRepository.reconcileFolder(id, folder, ensureLeases), isSuperadminSessionFolder));
                    await measureCallbacks(observed, 'platformBeforeRecovery', async () => options.kernelPlatform?.beforeSessionRecovery?.(id));
                }
                await measureCallbacks(observed, 'contextGcObserve', async () => { await kernel.contextGc?.observeSession(id); });
            }, excluded, 'deferred')).catch(async error => {
                kernelCore.dispose();
                const errors: unknown[] = [error];
                for (const close of [() => kernelCore.waitIdle(), () => kernel.dispose()]) {
                    try { await close(); } catch (cleanup) { errors.push(cleanup); }
                }
                if (errors.length > 1) throw new AggregateError(errors, 'Application recovery and kernel cleanup failed');
                throw error;
            });
        sessionRepository.setStructuralWriteGuard(async (ids, purpose) => {
            for (const id of ids) {
                const pendingDeletion = purpose === 'deletion' && excluded.has(id) && !movingSessions.has(id)
                    && await sessionRepository.isSessionDeletionPending(id);
                if (!await recovery.acquireMetadataLease(id, pendingDeletion)) throw new FSError('EBUSY', 'Session is owned by another host');
            }
        });
        const sessionLifecycleService = new SessionLifecycleService({repository: sessionRepository, kernel: kernelCore});
        const sessionDeletions = new SessionDeletionWorker(sessionRepository, sessionLifecycleService, {
            operationId: randomUUID, authorize: assertProjectSessionFolder, logger: createModuleLogger('session-deletion'),
            record: event => diagnostics.record({module: 'application', ...event}),
        });
        const requestDeletion = (id: string) => sessionDeletions.request(id);
        const sessionLifecycle = Object.assign(sessionLifecycleService, {requestSessionDeletion: requestDeletion,
            requestSessionDeletions: (ids: readonly string[]) => sessionDeletions.requestBatch(ids)});
        const requireSwarms = () => options.moduleAuthorization?.('swarms.use');
        const authorizeWorkflowRead=async(id:string)=>{
            requireSwarms();
            await projects.get(id);
            if (id==='root' && !(options.superadminHost?.allows('superadmin.view') ?? !options.configurationReadonly))
                throw new FSError('EACCES','Project requires manager view permission');
        };
        const requireWorkflowWrite=(id:string) => {
            requireSwarms();
            options.moduleAuthorization?.('flows.execute',id);
            if (id==='root' && !(options.superadminHost?.allows('superadmin.operate') ?? !options.configurationReadonly))
                throw new FSError('EACCES','Project operation requires manager permission');
            if (projects.remoteMounts?.list(id).some(mount=>mount.at==='/' && mount.access==='ro'))
                throw new FSError('EACCES','Project is read-only');
        };
        const authorizeWorkflow=async (id:string) => {
            await authorizeWorkflowRead(id);
            requireWorkflowWrite(id);
        };
        const changedRoom=(scope:{projectId:string;operationId:string;roomId?:string},index=true,key='room')=>{
            const resourceId=roomPath(scope.projectId,index?undefined:scope.roomId);
            void events.journal.append(scope.operationId+'-'+key, {type:'room.changed',resourceId,operationId:scope.operationId})
                .catch(error=>createModuleLogger('room').warn('room.event',{operationId:scope.operationId,stage:'invalidate',result:'failed',code:(error as {code?:string}).code ?? 'ROOM_EVENT_FAILED'}));
        };
        const roomSpeech=options.workflowRepository && new RoomSpeech((scope,key)=>changedRoom(scope,false,key));
        const roomExecution = new RoomExecution(kernelCore,{vfs,agentService,projects},recovery,
            options.workflowRepository && workflowTurnGuard(options.workflowRepository,authorizeWorkflow,async id=>(await agentService.getConnection(id))?.providerId ?? id),options.workflowRepository,roomSpeech);
        const roomChainExecution = new RoomChainExecution(kernelCore, kernel.dagPlugins, {vfs, agentService, projects}, roomExecution, recovery);
        const workflowExecution=options.workflowRepository && new WorkflowExecution(kernelCore,{vfs,agentService,projects},
            roomExecution,recovery,options.workflowRepository,authorizeWorkflow,options.workflowExternal);
        const roomWorkflows=workflowExecution && new WorkflowOperator({agentService,projects,vfs},options.workflowRepository!,
            workflowExecution,authorizeWorkflow,options.superadminHost?.actorId ?? 'local',authorizeWorkflowRead,
            new WorkflowSessionMaterials(sessionRepository,async id=>{if (!superadmin) throw new FSError('EACCES','Management unavailable');return superadmin.openSession(id);}),options.workflowExternal,changedRoom);
        remoteGuard = async id => {
            if (!await recovery.acquireMetadataLease(id)) throw new Error(`Session is owned by another host: ${id}`);
            await mountGuard(id);
        };
        ensureExecutionWrite = id => renewSessionWriteLease(id, recovery.leases, lease => leaseStore.renew(lease));
        mayCollectContext = id => (recovery.leases.get(id)?.leaseUntil ?? 0) > Date.now();
        cleanupFns.push(cleanupStep('kernel.dispose', () => kernel.dispose()));
        cleanupFns.push(cleanupStep('recovery.release-and-kernel.dispose', async () => {
            const errors: unknown[] = [];
            try {await recovery.release();} catch (error) {errors.push(error);}
            kernelCore.dispose();
            try {await kernelCore.waitIdle();} catch (error) {errors.push(error);}
            if (errors.length) throw new AggregateError(errors, 'Session recovery and Kernel shutdown failed');
        }));
        cleanupFns.push(cleanupStep('sessionDeletions.close', () => sessionDeletions.close()));
        cleanupFns.push(() => skillsReady.catch(() => {}));
        cleanupFns.push(async () => {await Promise.all(twinServices.map(twin => twin.dispose()));});
        if (policy.skills === 'before-ready') await skillsReady;
        await traceBoot('projects.resumeSessionMoves', () => projects.sessionMoves.recoverPending(id => recovery.acquireMetadataLease(id)));
        if (Object.keys(observed).length) console.log(`[Boot]   ↳ beforeRecover totals: ${formatTimings(observed)}`);
        console.log(`[Boot]   ↳ createKernel: +${(performance.now() - ts).toFixed(0)}ms`);

        // Inject VFS context so file tools work with the virtual filesystem in browser.
        // When node:fs is unavailable, tools fall back to ctx.vfs (ToolVFSContext).
        // File contexts are installed independently in each Session scope before recovery.

        // Keep skills in sync when the user adds / edits / deletes skills in Settings.
        // The initial sync happens before Kernel recovery so restored Skill identities resolve.
        cleanupFns.push(
            llmDriver.onChange(() => {
                // A dropped sync leaves Skills stale in the Kernel; surface it instead of
                // letting the next Agent run silently miss a Skill change.
                syncSkillsToKernel(llmDriver, kernel).catch(error => console.warn('[Skills] sync failed', error));
            })
        );

        logIO('core services');

        logStep(t('boot.llmEngine'));
        // Writes are only allowed while this host holds the Session's single-writer lease; the
        // gate acquires a lease on demand so a freshly created Session is writable immediately.
        const instructionQueueSessions = createInstructionQueueSessions(systemFS);
        const prepareChildExecution = createSessionExecutionPreparer(kernel.kernel, id => recovery.acquireMetadataLease(id));
        const executionActivity = new SessionExecutionActivity();
        cleanupFns.push(() => executionActivity.dispose());
        let flowInstallations: FlowInstallationService | undefined;
        const conversationOptions = {
                releaseAvailable: release.available,
                canUseTool: id => {
                    try { options.moduleAuthorization?.('tools.use', id); return true; }
                    catch { return false; }
                },
                projects,
                managedAgents,
                executionConnections,
                prepareSessionExecution: prepareChildExecution,
                ensureFlowDependencies: async (id: string) => {await flowInstallations?.ensure(id);}, executionActivity, instructionQueueSessions, vfs, systemFS, promptHistoryFiles, directAgentPolicy: options.directAgentPolicy, agentResolution: {
                    ...options.agentResolution,
                    admitAgent: async (id, sessionId) => {
                        options.moduleAuthorization?.('agents.execute', id);
                        await options.agentResolution?.admitAgent?.(id, sessionId);
                    },
                    admitFlow: async (id, sessionId) => {
                        options.moduleAuthorization?.('flows.execute', id);
                        await options.agentResolution?.admitFlow?.(id, sessionId);
                    },
                }, agentService, sessionRepository, flowEngine, kernel,
                digitalTwin,
                retrieveDreamMemory: (sessionId, limit, tokenBudget) => dreamHost?.retrieveSessionMemory(sessionId, limit, tokenBudget) ?? Promise.resolve([]),
                scheduleAgentInitialization: run => startup.schedule(policy.agents, 'agents.initialize', run),
                scheduleInvocationRecovery: run => startup.schedule(policy.invocations, 'invocations.recover', async () => { await initializeProjects(); await run(); }),
                ensureWritable: async sessionId => {
                    const allowed = !await sessionRepository.isSessionDeletionPending(sessionId)
                        && await recovery.acquireLater(sessionId) && await projects.sessionMoves.ready(sessionId);
                    return allowed;
                },
                flowWorkspaceManager: options.kernelPlatform?.flowWorkspaceManager,
                superadmin: () => superadmin } satisfies import('./conversation-system').ConversationSystemOptions;
        const { sessionManager, commandBus, independentCalls, dispose: disposeConversations } = await traceBoot('initializeConversationSystem',
            () => createConversationSystem(conversationOptions));
        const roomChainService = new RoomChains({vfs, agentService, projects, commandBus}, roomChainExecution, requireSwarms);
        for (const twin of twinServices) twin.setSourceConnections(options.toolConnections);
        if (independentCalls) for (const twin of twinServices) {
            twin.setCollector(new PublishedScannerCollector({kernel: kernelCore, packages: options.toolDependencies, repository: sessionRepository, ready: () => ({calls: independentCalls}),
                tools: {kernel: kernelCore, repository: sessionRepository, tools: kernel.toolCatalog, prepareSession: prepareChildExecution}}));
            twin.setScannerExecution(new PublishedScannerExecutor({kernel: kernelCore, repository: sessionRepository,
            ready: () => ({commands: commandBus, calls: independentCalls}), exchanges: job => twin.scannerExchangeCount(job), bind: (job, sessionId) => twin.bindScanner(job, sessionId)}));
        }
        if (independentCalls && remoteConnections) {
            const dreamRemote = remoteConnections;
            const dreamProvider = options.remoteSourceProvider;
            const ownerLog = createModuleLogger('dream-owner');
            const authorizeDreamOwner = async (id: string) => {
                options.moduleAuthorization?.('dream.execute');
                const started = Date.now();
                try {
                    await initializeProjects(); const project = await projects.get(id);
                    if (projects.fileSource(project).kind === 'local') {
                        if (projects.workspaceAccess(project) === 'rw') return;
                        throw new Error('DREAM_OWNER_AUTHORIZATION_FAILED');
                    }
                    // Ownership grants access to the host's private Dream data. Remote source reads still verify their live grants.
                    const root = dreamRemote.list(id).find(mount => mount.at === '/');
                    if (root?.connectionId && root.serverId && root.serverProjectId) return;
                    throw new Error('DREAM_OWNER_REMOTE_UNBOUND');
                } catch (error) {
                    const code = error instanceof Error && error.message === 'DREAM_OWNER_REMOTE_UNBOUND'
                        ? error.message : 'DREAM_OWNER_AUTHORIZATION_FAILED';
                    ownerLog.warn('dream.owner.authorize', {operationId: randomUUID(), stage: 'project-binding', result: 'failure',
                        code, durationMs: Date.now() - started});
                    throw new Error(code);
                }
            };
            dreamHost = new DreamHost({fs: systemFS, repository: sessionRepository, kernel: kernelCore, models: agentService, projects,
                remote: dreamRemote, commands: commandBus, calls: independentCalls, hostKind: options.ownerKind ?? 'tauri', hotLoadTokenLimit: options.dreamHotLoadTokenLimit,
                authorizeOwner: authorizeDreamOwner,
                ...(dreamProvider ? {
                    readCommits: (source, cursor, context) => readDreamGitHistory(dreamRemote, dreamProvider, source, {
                        chronological: true, includeBody: true, cursor, ...context,
                    }),
                    listGitRepositories: (projectId, connectionId) => listDreamGitRepositories(dreamRemote, dreamProvider, projectId, connectionId),
                } : {}),
                readHarnessDefault: stage => readDreamHarnessDefault?.(stage) ?? Promise.resolve(undefined)});
            kernelCore.registerProgram(dreamScheduleProgram); kernelCore.registerProgram(dreamRoundProgram);
            kernelCore.registerEffect(dreamScheduleEffect(dreamHost, dreamHost.configs.markSchedule.bind(dreamHost.configs),
                (request, context) => authorizeScheduledRound(request, context, {fs: systemFS, kernel: kernelCore, authorizeOwner: authorizeDreamOwner})));
            dreamSchedules = new DreamScheduleManager({fs: systemFS, kernel: kernelCore, repository: sessionRepository,
                authorizeOwner: authorizeDreamOwner, prepare: prepareChildExecution, recover: id => recovery.acquireLater(id)});
            dreamHost.bindSchedules(dreamSchedules);
            dreamOutbox = new DreamOutbox(systemFS, new DreamDownstream(systemFS, (owner, dream, scopes) => dreamHost!.authorizeDownstream(owner, dream, scopes)));
            dreamRecompute = new DreamRecompute(systemFS, dreamHost);
            cleanupFns.push(cleanupStep('dream.dispose', () => dreamHost!.dispose()));
            cleanupFns.push(cleanupStep('dream-schedules.quiesce', () => dreamSchedules!.quiesce()));
            cleanupFns.push(cleanupStep('dream-outbox.quiesce', () => dreamOutbox!.quiesce()));
            cleanupFns.push(cleanupStep('dream-recompute.quiesce', () => dreamRecompute!.quiesce()));
        }
        flowInstallations = new FlowInstallationService(commandBus, new FlowToolPackages(kernel.toolCatalog, options.toolDependencies, options.toolConnections,
            templates => commandBus.execute<number>(FlowLibraryCommand.Restore, {templates})));
        const installations = flowInstallations;
        cleanupFns.push(() => installations.close());
        const conversationViews = new ConversationViews();
        cleanupFns.push(cleanupStep('conversationViews.close', () => conversationViews.close()));
        const createConversationView = async () => {
            const context = await createConversationSystem({ ...conversationOptions,
                independentCalls, scheduleAgentInitialization: initialize => initialize(), scheduleInvocationRecovery: () => {} });
            try { return conversationViews.own(context, await attachProjectDraftRecovery(projects.drafts, context.sessionManager, false)); }
            catch (error) { await context.dispose(); throw error; }
        };
        const conversationContexts = new ConversationContexts(() => startup.task('host.conversation', createConversationView)(),
            id => recovery.acquireMetadataLease(id), { canRelease: id => conversationIdle(kernel.kernel, id) });
        cleanupFns.push(cleanupStep('conversations.dispose', disposeConversations));
        cleanupFns.push(cleanupStep('conversationContexts.close', () => conversationContexts.close()));
        await startup.schedule(policy.remoteConversations, 'remote.instructions.recover', async () => {
            await initializeProjects();
            await traceBoot('remote.instructions.recover', async () => remoteConnections?.recoverConversations());
        });
        await startup.schedule(policy.invocations, 'instructions.recover', async () => {
            await initializeProjects();
            cleanupFns.push(await traceBoot('flowSchedulers.recover', () => recoverFlowSchedulers(kernel.kernel, commandBus, id => recovery.acquireLater(id))));
            if (workflowExecution) await traceBoot('workflow.wakes.recover',()=>workflowExecution.recover());
            await traceBoot('instructionQueues.recover', () => recoverInstructionQueues(instructionQueueSessions, kernel.kernel, conversationContexts));
        });

        const acquireSessionLease = (sessionId: string): Promise<boolean> => recovery.acquireLater(sessionId);
        const unsubscribeSessionLease = sessionManager.onGlobalEvent(event => {
            if (event.type === 'session_registered') void acquireSessionLease(event.payload.sessionId)
                .catch(error => console.warn(`[Shell] Session ${event.payload.sessionId} recovery failed; writes remain blocked`, error));
        });
        cleanupFns.push(unsubscribeSessionLease);
        const draftRecovery = await attachProjectDraftRecovery(projects.drafts, sessionManager, false, {periodic: true,
            report: event => diagnostics.record({...event, module: 'application', operation: 'projects.drafts.recover', level: event.result === 'failure' ? 'warn' : 'info'})});
        cleanupFns.push(draftRecovery);
        await startup.schedule(policy.drafts, 'projects.drafts.recover', async () => { await initializeProjects(); await draftRecovery.recover(); });

        // Seed the default essay-review workflow so users have a runnable example.
        await traceBoot('seedDefaultFlows', () => seedDefaultFlows(new FlowDefinitionStore(flowEngine, kernel.dagPlugins), id => installations.ensure(id)));

        const runCatalog = new RunCatalog(sessionRepository, kernel.kernel);
        const events = await UserEventService.open(systemFS);
        notifyMailDownload = async operationId => {
            await events.journal.append('mail-download:' + operationId, {type: 'mail.archive.changed', operationId})
                .catch(error => diagnostics.record({module: 'application', operationId, operation: 'mail.download',
                    stage: 'notify', result: 'failure', level: 'warn', code: error instanceof FSError ? error.code : 'MAIL_DOWNLOAD_NOTIFY_FAILED'}));
        };
        const archivedNativeDeletion = remoteConnections && createArchivedNativeDeletion(systemFS, projects,
            (id, event) => events.journal.append(id, event));
        cleanupFns.push(async () => {await archivedNativeDeletion?.close();});
        projects.setFileChangeSink(async fact => {await events.journal.append('project-file-browser:' + fact.operationId, fact);});
        superadmin = new SuperadminService({
            mailConnections: options.toolConnections,
            googleToolEnabled: options.toolDependencies ? id => kernel.toolCatalog.getToolMeta(id)?.enabled === true : undefined,
            swarm: roomWorkflows && new SuperadminSwarmActions({agentService, projects, vfs}, roomWorkflows, requireWorkflowWrite, options.superadminHost?.actorId ?? 'admin'),
            sessionArchiveFiles: options.sessionArchiveFiles,
            systemFS,
            notesFiles,
            projects,
            sessionRepository,
            agentService,
            kernel: kernelCore,
            flows: new FlowDefinitionStore(flowEngine, kernel.dagPlugins),
            events,
            hostPort: options.superadminHost ?? {
                actorId: 'admin',
                isAdmin: true,
                multiUser: false,
                health: async () => ({
                    ready: true,
                    mode: options.ownerKind ?? 'standalone',
                    version: options.runningVersion,
                    uptimeMs: Math.round(performance.now()),
                }),
                authorizationRevision: () => 0,
                allows: () => !options.configurationReadonly,
            },
            moduleAuthorization: options.moduleAuthorization,
            requestSessionDeletions: (ids, authorize) => sessionDeletions.requestBatch(ids, authorize),
            prepareSession: prepareChildExecution,
            acquireLease: id => recovery.acquireLater(id),
            restoreSessionScope: async id => {
                const {folder} = await sessionRepository.getManifest(id);
                if (!isSuperadminSessionFolder(folder) || folder === SUPERADMIN_SESSIONS_FOLDER) return;
                if (!await recovery.acquireMetadataLease(id)) throw new FSError('EBUSY', 'Superadmin session is leased by another host');
                const workspace = (await sessionFiles.inspect(id))?.mounts.find(mount => mount.at === '/workspace');
                if (workspace) await directoryMounts.remove(id, workspace.mountId);
                await sessionRepository.updateManifest(id, {folder: SUPERADMIN_SESSIONS_FOLDER, parentSessionId: null});
                await sessionRepository.relocateProjectStorage(id);
            },
            inspectExecution: async id => {
                const [state, lease] = await Promise.all([kernelCore.sessionStat(id), leaseStore.inspect(id)]);
                return {executionPhase: state.phase, executionAcknowledged: state.acknowledged,
                    writeLeaseUntil: lease?.leaseUntil ?? null, writeLeaseActive: Boolean(lease && lease.leaseUntil > Date.now())};
            },
            localServices: () => {
                if (!runtimeServicesRef) throw new FSError('ECAPABILITY', 'Local application services are not ready');
                return runtimeServicesRef;
            },
        });
        sessionRepository.setDeletionFinalizer((tx, id) => superadmin!.store.finalizeSessionDeletion(tx, id));
        projects.canViewManagementProject = () => superadmin!.authorizer.capabilities().canView;
        projects.canOperateManagementProject = () => superadmin!.authorizer.capabilities().canOperate;
        kernelCore.registerProgram(superadminScheduleProgram);
        kernelCore.registerEffect(createSuperadminTriggerEffect(() => superadmin?.scheduler));
        let wakeKanban = () => {};
        const developmentOperations = new OperationLifetime();
        cleanupFns.push(cleanupStep('developmentOperations.close', () => developmentOperations.close()));
        const harnessPolicy=remoteConnections?kanbanHarnessSettings(remoteConnections):undefined;
        const harnessDefaults=harnessPolicy?kanbanHarnessDefaults(systemFS,harnessPolicy):undefined;
        const dreamHarness=dreamHarnessDefaults(systemFS,harnessPolicy);
        readDreamHarnessDefault = stage => dreamHarness.read(stage);
        const developmentBindings = remoteConnections && options.remoteSourceProvider ? {fs: systemFS, agents: agentService, managedAgents, readHarnessDefault:harnessDefaults?.preferred,
            connections: executionConnections, remote: remoteConnections, provider: options.remoteSourceProvider, projects} : undefined;
        const decisionModules=approvalModules.map(({decide,...module})=>module);
        const observeApprovals=developmentBindings?observeDevelopmentPermissions(developmentBindings.remote,approvalModules,commandBus.execute.bind(commandBus)):undefined;
        const prepareDevelopment = developmentBindings ? developmentPreparation({...developmentBindings,skillContributions:options.kanbanSkillContributions,skillProviders:[kanbanWorkSkillProvider,...options.kanbanSkillProviders??[]],skillPermissions:options.kanbanSkillPermissions}) : undefined;
        const prepareDirectory=developmentBindings?prepareKanbanProjectDirectory(developmentBindings):undefined;
        const prepareKanbanWork:typeof prepareDevelopment=prepareDevelopment&&prepareDirectory?input=>(
            isProjectDirectoryPreparation(input.preparation)?prepareDirectory:prepareDevelopment)(input):undefined;
        const analyzeDevelopment = developmentBindings && prepareKanbanWork ? nativeWorkPlanning(developmentBindings,prepareKanbanWork,()=>wakeKanban(),validateSoftwarePlanning) : undefined;
        if(analyzeDevelopment)cleanupFns.push(()=>analyzeDevelopment.dispose());
        const verifyDevelopment = developmentBindings ? developmentDelivery(systemFS, developmentBindings.remote, developmentBindings.provider,options.runningVersion) : undefined;
        const continueDevelopment = developmentBindings && independentCalls ? developmentContinuation({...developmentBindings,
            journal: new KanbanAutomationJournal(systemFS, kanbanJournalOptions), calls: independentCalls, kernel: kernelCore}) : undefined;
        const callExecution=independentCalls?createIndependentCallExecutionReader({calls:independentCalls,kernel:kernelCore,log:event=>createModuleLogger('session').info('Execution reconciliation',event)}):undefined;
        const resolveOriginalSession=(input:import('@nestos/llm-session/contracts').IndependentCallInput)=>originalSession({calls:independentCalls!,kernel:kernelCore},input);
        const lifecycleJournal = new KanbanAutomationJournal(systemFS, kanbanJournalOptions);
        const archiveKanbanSession = remoteConnections ? nativeSessionArchive(kernelCore, projects, remoteConnections, lifecycleJournal,
            options.sessionArchiveFiles ? {projects, files: options.sessionArchiveFiles} : undefined) : undefined;
        const lifecycle = independentCalls ? developmentLifecycle({remote:developmentBindings?.remote,journal: lifecycleJournal, events, calls: independentCalls, execution:callExecution!,
            archiveSession: archiveKanbanSession,
            authorize: async (boardId, itemId): Promise<boolean|'cancelled'> => {
                const board = await kanban.read(boardId), item = board.items.find(item => item.id === itemId);
                return item?.status === 'cancelled' || item?.control?.action === 'cancel' ? 'cancelled' : board.automation?.enabled === true;
            },
            stop: async (id, operationId) => await controlCall({calls:independentCalls,callCancel:(command,request)=>commandBus.execute(command,request)},
                lifecycleJournal,id,operationId,'cancel') === 'cancelled',
            prepareSession: async id => {
                await initializeProjects(); await sessionRepository.ensureSession(id, t('kanban.automationTitle'));
                await prepareChildExecution(id);
                if (!await recovery.acquireLater(id)) throw Object.assign(new Error('Lifecycle Session is owned'), {code: 'AUTOMATION_SESSION_OWNED'});
                return id;
            }}) : undefined;
        const fileSubmission = sessionSubmission({contexts: conversationContexts, repository: sessionRepository, kernel: kernelCore,
            ensureWritable: conversationOptions.ensureWritable,recoverHistory:recoverSubmissionHistory(sessionRepository,
                fields=>createModuleLogger('session-submission').info('Submission history recovered',fields))});
        let recoveryClient:import('@nestos/kanban/contracts').KanbanClient|undefined;
        const developmentMessages = developmentObserver({learningService: (): import('@nestos/kanban/contracts').KanbanService => kanban, exchange: developmentBindings && independentCalls ? developmentWorkExchange({...developmentBindings,
            serviceControl:options.serviceControl,
            journal: new KanbanAutomationJournal(systemFS, kanbanJournalOptions), kernel: kernelCore, calls: independentCalls, submission: fileSubmission,
            recovery:async(board,item)=>{if(!recoveryClient?.taskRecovery)throw Object.assign(new Error('Recovery service is starting'),{code:'RECOVERY_SERVICE_STARTING'});return recoveryClient.taskRecovery(board,item);}}) : undefined, kernel: kernelCore, fs: systemFS, events, projects, remote: remoteConnections, lifecycle,
            replyTask:async(board,request)=>{if(!recoveryClient?.replyTask)throw Object.assign(new Error('Task reply unavailable'),{code:'WORKSPACE_REPLY_UNAVAILABLE'});await recoveryClient.replyTask(board,request);},
            recoverMissingResult:async(board,itemId,operationId)=>{
                const state=await recoveryClient?.taskRecovery?.(board,itemId);
                if(state?.code!=='WORKSPACE_RESULT_MISSING'||!recoveryClient?.openTaskRecovery)return false;
                return (await recoveryClient.openTaskRecovery(board,{itemId,operationId,expectedRevision:state.revision})).state==='accepted';
            },
            handoffReports:developmentBindings?(board,item,id,service)=>handoffDevelopmentReports({...developmentBindings,journal:new KanbanAutomationJournal(systemFS,kanbanJournalOptions)},service,board,item,id):undefined,
            verifyDelivery: verifyDevelopment ? id => developmentOperations.run(() => verifyDevelopment(id)) : undefined,
            wake: () => wakeKanban()});
        cleanupFns.push(() => developmentMessages.dispose());
        const executionResource=remoteConnections?kanbanSessionResource(projects,nativeSessionResource(kernelCore,projects,remoteConnections)):undefined;
        const deferKanbanInitialScan = policy.workers === 'after-ready';
        let batchVerification:ReturnType<typeof developmentBatchVerification>|undefined;
        let batchVerificationClient:()=>import('@nestos/kanban/contracts').KanbanClient;
        const kanban:import('@nestos/kanban').KanbanModuleHandle = await createPersonalKanban(systemFS, events, diagnostics, sessionRepository,createSessionActivityReader(kernelCore), independentCalls ? {
            swarmWorkflows:roomWorkflows,
            batchVerification:client=>{batchVerificationClient=client;return batchVerification;},
            prepareTarget:developmentBindings?kanbanHarnessTarget(developmentBindings):undefined,
            boardSettings:harnessPolicy&&harnessDefaults?{...harnessPolicy,catalog:harnessDefaults.forBoard}:undefined,
            verifyNativeRestartIdle:remoteConnections?nativeRestartIdle(projects):undefined,
            sessionObservation:developmentBindings?developmentMessages.sessionObservation:undefined,
            taskRecovery:developmentBindings?context=>createTaskRecovery({...developmentBindings,...context,executionResource:executionResource!,
                reportHandoff:{inspect:record=>developmentOperations.run(()=>inspectDevelopmentReports(developmentBindings,record)),run:async(board,item,id,existingOnly)=>{
                    if(verifyDevelopment)await developmentOperations.run(()=>verifyDevelopment(id));
                    await handoffDevelopmentReports({...developmentBindings,journal:context.journal},context.service,board,item,id,existingOnly);
                },wake:()=>wakeKanban()},
                recheck:developmentTaskRecheck(developmentBindings.remote,developmentBindings.provider,decisionModules[0]),
                describe:async item=>{if(!item.externalRefs?.some(ref=>ref.system==='nestos-remote-project'))return;const managed=managedServiceDeployment(options.serviceControl,async selected=>{const id=selected.externalRefs!.find(ref=>ref.system==='nestos-remote-project')!.id;return serviceDeploymentView(await projects.openWorkspace((await projects.get(id)).path),remoteConnections,id);},async()=>{});return managed?.describe?.(item);}}):undefined,
            decisionConversations:developmentBindings?context=>decisionConversations({...developmentBindings,...context,executionResource,modules:decisionModules,
                requestPlugins:conversation=>serviceDiagnosticsPlugins(options.serviceControl,developmentBindings.remote,conversation.binding.projectId)}):undefined,
            itemOperations: developmentBindings ? context => {
                const review={...developmentBindings,...context,integrationWorkspace:{...developmentBindings,ensureSession:async(id:string,title:string)=>{await sessionRepository.ensureSession(id,title);await prepareChildExecution(id);}},cancelSubmission:submissionControl({contexts:conversationContexts,repository:sessionRepository,kernel:kernelCore,ensureWritable:conversationOptions.ensureWritable}),calls:independentCalls,kernel:kernelCore,runningVersion:options.runningVersion,serviceControl:options.serviceControl,submission:fileSubmission,wake:()=>wakeKanban()};
                const scopes=managementOperationScopes({...review,basePlan:developmentDeliveryPlan(context.journal,context.service)});
                const report=itemOperationReporter(context);
                if(options.serviceControl)batchVerification=developmentBatchVerification({...review,control:options.serviceControl,events,client:()=>batchVerificationClient(),
                    projectNames:async ids=>{
                        const visible=new Set(ids);
                        return new Map((await projects.storedProjectSummaries()).filter(project=>visible.has(project.id)).map(project=>[project.id,project.name]));
                    }});
                const published=publishedOperation({calls:independentCalls,kernel:kernelCore,ensureSession:(id,title)=>sessionRepository.ensureSession(id,title),
                    prepareSession:async id=>{await initializeProjects();await prepareChildExecution(id);return recovery.acquireLater(id);}});
                const archiveTemporary=archiveKanbanSession&&archiveTemporaryReviewSession({journal:context.journal,inspect:published.inspect,
                    archive:(sessionId,operationId)=>archiveKanbanSession(sessionId,operationId,true),log:context.log});
                return createItemOperations({...context,scopes,wake:review.wake,supportsScopedRead:true,cleanupReview:input=>requestManagementCleanup({...developmentBindings,...context,client:()=>kanban,executionResource},input).then(()=>{}),cancelOperation:async(job,id)=>{const request=job.input!.request;const result=await controlCall({calls:independentCalls,callControl:(command,input)=>commandBus.execute(command,input),callCancel:(command,input)=>commandBus.execute(command,input)},context.journal,request.expectedSessionId!,id,'cancel',request.submission!.id);return result==='cancelled'?'cancelled':result==='unknown'?'unknown':'accepted';},deliveryPlan:scopes.deliveryPlan,
                adapter:developmentReviewAdapter(review),
                published,
                submission: fileSubmission,
                catalog: () => commandBus.execute('session.targets.list'),
                sessionResource: remoteConnections ? id => nativeSessionResource(kernelCore, projects, developmentBindings!.remote)(id, 'main') : undefined,
                report:async job=>{await report(job);await scopes.report(job);await batchVerification?.observeOperation(job);await archiveTemporary?.(job);},
            });} : undefined,
            archiveSession: archiveKanbanSession,
            relatedSessions: lifecycle ? (boardId, itemId) => lifecycle.sessions(boardId, itemId) : undefined,
            sessionExecutionResources: id => developmentSessionResources(new KanbanAutomationJournal(systemFS, kanbanJournalOptions), id),
            collaboration:developmentBindings?{submission:fileSubmission,prepare:input=>developmentOperations.run(()=>developmentSessionOperation({...developmentBindings,journal:lifecycleJournal})(input))}:undefined,
            continuation: continueDevelopment ? {completedResult:developmentBindings&&verifyDevelopment?developmentCompletedResult({...developmentBindings,journal:lifecycleJournal,verifyDelivery:verifyDevelopment}):undefined,submission: sessionSubmission({contexts: conversationContexts, repository: sessionRepository, kernel: kernelCore,
                ensureWritable: conversationOptions.ensureWritable}),
                prepare: input => developmentOperations.run(() => continueDevelopment(input))} : undefined,
            workResources: developmentBindings ? context => {
                const resources = developmentWorkResources({...developmentBindings, ...context, calls: independentCalls, kernel: kernelCore});
                return {archiveItemResources:resources.archiveItemResources,boardWorkResources:resources.boardWorkResources,workResources: (boardId, itemId, query) => developmentOperations.run(() => resources.workResources(boardId, itemId, query)),
                    cleanupWorkResource: (boardId, request) => developmentOperations.run(() => resources.cleanupWorkResource(boardId, request)),
                    releaseReportPackages: () => developmentOperations.run(() => resources.releaseReportPackages())};
            } : undefined,
            enqueueTaskReply:async request=>{
                const lease=await conversationContexts.open(request.expectedSessionId!);
                try {await lease.commandBus.execute('session.submit',request);} finally {await lease.dispose();}
            },
            registerInstructionGate: gate=>executionActivity.registerInstructionGate(gate),
            executionResource,
            sessionChannel: remoteConnections?.sessionChannel.bind(remoteConnections),
            projects, requiresItemResource:requiresDevelopmentProject,
            validatePreparation: (reference, settings, board) => {
                if(isProjectDirectoryPreparation(reference)){
                    if(board.scope.kind!=='collection'||board.scope.namespace!=='recurring-run'||Object.keys(settings??{}).length)
                        throw Object.assign(new Error('Invalid project directory preparation'), {code:'WORK_PREPARATION_UNSUPPORTED'});
                    return;
                }
                if (reference.system !== 'nestos-work-preparation' || reference.id !== 'git-worktree' || reference.revision !== '1')
                    throw Object.assign(new Error('Unsupported preparation'), {code: 'WORK_PREPARATION_UNSUPPORTED'});
                validateDevelopmentOptions(settings);
            },
            onAnalysis: lifecycle ? input => developmentOperations.run(async () => {
                if (input.outcome === 'succeeded') await verifyDevelopment?.(input.id);
                await lifecycle.enqueue(input.boardId, {id: input.id, itemId: input.item.id, itemRevision: input.item.revision,
                planId: input.id, planRevision: 1, principal: {kind: 'service', id: 'kanban-planner'}, definitionDigest: input.target.digest,
                attempt: 1, fence: input.id, preparedAt: 0, outcome: 'prepared', inputs: {}}, input.item,
                {outcome: input.outcome, code: input.code}, 'decision', input.target);
            }) : undefined,
            prepareAnalysis: analyzeDevelopment ? input => developmentOperations.run(() => analyzeDevelopment.prepare(input)) : undefined,
            controlConversation: analyzeDevelopment ? input => developmentOperations.run(() => analyzeDevelopment.control(input)) : undefined,
            readAnalysisOutput: analyzeDevelopment ? id => developmentOperations.run(() => analyzeDevelopment.read(id)) : undefined,
            decisionModules:developmentBindings?decisionModules:undefined,
            observeApprovals:observeApprovals?input=>developmentOperations.run(()=>observeApprovals(input)):undefined,
            observeWork: input => developmentOperations.run(() => developmentMessages.observe(input)),
            verifyWork: verifyDevelopment ? id => developmentOperations.run(() => verifyDevelopment(id)) : undefined,
            preparations: remoteConnections ? developmentCatalog() : [],
            prepareWork: prepareKanbanWork ? input => developmentOperations.run(() => prepareKanbanWork(input)) : undefined,
            callControl: (command, request) => commandBus.execute(command, request),
            callCancel: (command, request) => commandBus.execute(command, request),
            submissionControl: submissionControl({contexts:conversationContexts, repository:sessionRepository, kernel:kernelCore, ensureWritable:conversationOptions.ensureWritable}),
            calls: independentCalls,execution:callExecution!,originalSession:resolveOriginalSession,executionReader:()=>createSessionExecutionReader({repository:sessionRepository,kernel:kernelCore,resources:id=>developmentSessionResources(lifecycleJournal,id)}), sessions: sessionRepository,
            ensureReady: initializeProjects,
            prepareSession: async id => {await prepareChildExecution(id); return recovery.acquireLater(id);},
            catalog: () => commandBus.execute('session.targets.list'),
        } : undefined, {listReadContext:options.kanbanReadContext,deferInitialScan: deferKanbanInitialScan,onCommitted:async id=>invalidateLinkedBoards(kernelCore,id)}).catch(async error => {
            try {await reportKanbanHealth(events,error);} catch { /* Preserve the initialization failure. */ }
            throw error;
        });
        recoveryClient=kanban;
        const handoffJournal=new KanbanAutomationJournal(systemFS,kanbanJournalOptions);
        handoffs=sessionHandoffs({client:kanban,repository:protectManagementRepository(sessionRepository,superadmin),
            actor:options.superadminHost?.actorId??'local',store:handoffStore(kernelCore),projects,workflows:roomWorkflows,
            journal:handoffJournal,authorizeWorkflow,templates:async projectId=>{
                if(!roomWorkflows)return [];
                try{await authorizeWorkflow(projectId);}catch{return [];}
                return swarmTemplates(vfs);
            },writable:async id=>{
                if(!await recovery.acquireLater(id))throw new FSError('ECONFLICT','SESSION_WRITE_HELD');
                await ensureExecutionWrite(id);
            },authorize:async(id,tool)=>{
                options.moduleAuthorization?.('tools.use',tool);
                if(await superadmin?.isSuperadminSession(id)&&tool==='kanban_propose_handoff'&&!(await superadmin.capabilities()).canOperate)
                    throw new FSError('EACCES','HANDOFF_UNAUTHORIZED');
            }});
        cleanupFns.push(cleanupStep('handoff.drain',()=>handoffJournal.drain()));
        dreamHost?.bindKanban(kanban, new KanbanAutomationJournal(systemFS, kanbanJournalOptions));
        cleanupFns.push(cleanupStep('kanban.dispose', () => kanban.dispose()));
        const kanbanIntegrations = await options.configureKanban?.({fs:systemFS,service:kanban,kernel:kernelCore,calls:independentCalls,
            sessions:sessionRepository,prepareSession:id=>recovery.acquireLater(id)}) ?? [];
        const stopKanbanIntegrations = kanbanIntegrations.map(integration => {
            let closing: Promise<void> | undefined;
            return () => closing ??= Promise.resolve().then(() => integration.quiesce());
        });
        cleanupFns.push(...stopKanbanIntegrations);
        let kanbanMonitor: ReturnType<typeof startKanbanMonitor> | undefined;
        const eventSources = await attachRuntimeEvents(events, {kernel, sessionRepository, digitalTwin}, notesFiles, systemFS);
        cleanupFns.push(() => eventSources.dispose());
        cleanupFns.push(async () => {await kanbanMonitor?.dispose();});
        let quiescing: Promise<void> | undefined, disposal: Promise<void> | undefined, kernelQuiescent=false;
        const roomArchiveFiles = options.sessionArchiveFiles;
        const roomArchives = roomArchiveFiles ? roomArchiveWorker(async () => {
            const rooms = new RoomStore(systemFS,options.workflowRepository);
            await expireRooms(rooms, (await projects.list()).map(project => project.project.id), roomArchiveFiles, Date.now(), kernelCore);
        }) : undefined;
        const cleanupOperationId = randomUUID();
        const stop = <T>(stage: string, run: () => T | Promise<T>) => cleanupStage(cleanupOperationId, stage, run);
        const quiesce = () => quiescing ??= (async () => {
            // Stop upstream scheduling first; accepted submissions retain their dependency services.
            recovery.stopBackground();
            kernelCore.beginObservationDrain();
            const requests = [
                stop('sessionDeletions.close', () => sessionDeletions.close()),
                stop('archivedNativeDeletion.close', () => archivedNativeDeletion?.close()),
                stop('draftRecovery.close', draftRecovery),
                stop('sessionRecovery.close', () => sessionRecovery.close()),
                stop('startup.close', () => startup.close()),
                stop('kanban.quiesce', () => kanban.quiesce()),
                stop('developmentMessages.quiesce', () => developmentMessages.quiesce()),
                stop('developmentOperations.close', () => developmentOperations.close()),
                stop('kanbanMonitor.dispose', async () => {await kanbanMonitor?.dispose();}),
                stop('superadmin.quiesce', async () => {await superadmin?.quiesce();}),
                stop('mail.archive.quiesce', () => stopMailArchiveCleanup(vfs)),
                stop('room.archive.quiesce', async () => {await roomArchives?.stop();}),
                ...(dreamHost ? [stop('dream.quiesce', async () => {await dreamSchedules?.quiesce(); await dreamOutbox?.quiesce(); await dreamRecompute?.quiesce(); await dreamHost!.quiesce();})] : []),
                ...twinServices.map((twin, index) => stop(`scanner-${index + 1}.quiesce`, () => twin.quiesce())),
                ...stopKanbanIntegrations.map((close, index) => stop(`integration-${index + 1}.quiesce`, close)),
            ];
            const admitted = Promise.allSettled(requests);
            const consumers = (async () => {
                await stop('kernel.await-producers', () => admitted);
                await stop('kernel.quiesce', async () => {while (!(await kernelCore.quiesce({timeoutMs: 5000,detachObservations:true})).localIdle) { /* Wait for the current atomic step. */ }kernelQuiescent=true;});
            })();
            const leases = (async () => {
                await stop('recovery.await-kernel', () => consumers);
                await stop('recovery.quiesce', () => recovery.quiesce());
            })();
            const results = [...await admitted, ...await Promise.allSettled([consumers, leases])];
            const failures = results.flatMap(row => row.status === 'rejected' ? [row.reason] : []);
            if (failures.length) throw new AggregateError(failures, 'Application quiescence failed');
        })();
        const dispose = () => disposal ??= (async () => {
            const errors: unknown[] = [];
            try {await quiesce();}catch(error){if(!kernelQuiescent)throw error;errors.push(error);}
            try {await stop('executionActivity.dispose', () => executionActivity.dispose());} catch(error) {errors.push(error);}
            for (const [index, close] of [...cleanupFns].reverse().concat([...sourceCleanupFns].reverse()).entries()) {
                try { await stop((close as CleanupStep).cleanupStage ?? `resource-${index + 1}`, close); } catch (error) { errors.push(error); }
            }
            if (errors.length) throw new AggregateError(errors, 'Application runtime cleanup failed');
        })();
        if (options.kanbanReadContext && policy.workers === 'after-ready')
            await startup.schedule('after-ready', 'navigation.warm', async () => {
                await initializeProjects();
                if (startup.active) await warmWorkbenchNavigation(projects,sessionRepository);
            });
        await startup.schedule(policy.workers, 'runtime.workers', async () => {
            await initializeProjects();
            if (!startup.active) return;
            const hasDreamSchedules = await dreamSchedules?.hasSchedules() ?? false;
            const hasDreamOutbox = await dreamOutbox?.hasPendingIndex() ?? false;
            kanbanMonitor = startKanbanMonitor({service: {scan:async(signal?: AbortSignal)=>{
                const work = Promise.allSettled([kanban.scan(), developmentMessages.scan(), ...(dreamSchedules ? [dreamSchedules.scan()] : []), ...(dreamOutbox ? [dreamOutbox.scan()] : []), ...(dreamRecompute ? [dreamRecompute.scan()] : []), ...kanbanIntegrations.map(integration => integration.scan())]);
                if (!signal) {
                    const failures = (await work).filter(result => result.status === 'rejected');
                    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'KANBAN_SCAN_FAILED');
                    return;
                }
                if (signal.aborted) return;
                let onAbort: (() => void) | undefined;
                const results = await Promise.race([work, new Promise<undefined>(resolve => { onAbort = () => resolve(undefined); signal.addEventListener('abort', onAbort, {once: true}); })])
                    .finally(() => { if (onAbort) signal.removeEventListener('abort', onAbort); });
                if (!results || signal.aborted) return;
                const failures = results.filter(result => result.status === 'rejected');
                if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'KANBAN_SCAN_FAILED');
            }}, initialScan: deferKanbanInitialScan || kanbanIntegrations.length > 0 || !!developmentBindings || hasDreamSchedules || hasDreamOutbox || !!dreamRecompute, subscribeTick: tick => {
                const timer = setInterval(tick, 30_000); return () => clearInterval(timer);
            }, subscribeChanges: tick => {
                wakeKanban = tick;
                const stopSeq = systemFS.on('seq:committed', event => {if(event.payload.paths.some(path => path === '/var/lib/kanban/boards.seq' || path === DREAM_SCHEDULE_INDEX || path === DREAM_OUTBOX_INDEX)) tick();});
                const stopRemote = remoteConnections?.onChange(change => {
                    if (change?.kind === 'status' || !dreamRecompute) return;
                    void dreamRecompute.noteChange().then(tick).catch(() => diagnostics.record({module: 'application', operation: 'dream.recompute.trigger', stage: 'persist',
                        result: 'failure', level: 'warn', code: 'DREAM_RECOMPUTE_TRIGGER_FAILED'}));
                });
                return () => {wakeKanban = () => {}; stopSeq(); stopRemote?.();};
            },
            onSuccess: () => reportKanbanHealth(events), onError: async error => {diagnostics.record({module: 'application', operation: 'kanban.monitor', stage: 'scan', result: 'failure', level: 'warn', code: kanbanFailureCode(error)}); await reportKanbanHealth(events,error);}});
            roomArchives?.start();
            archivedNativeDeletion?.start();
            recovery.startBackground();
            await superadmin?.start().catch(() => {});
            if (options.digitalTwinAutoStart !== false) for (const twin of twinServices) {
                const view = await twin.workspaceView().catch(() => null); if (view && !view.readOnly) twin.start();
            }
        });
        const startBackground = () => startup.activate();
        if (policy.workers !== 'after-ready') startBackground();
        diagnostics.record({module: 'application', operation: 'application.runtime', stage: 'ready', result: 'success', level: 'info'});
        const runtime: ApplicationRuntime = { sessionHandoffs:handoffs, archivedNativeDeletion, sessionArchiveFiles: options.sessionArchiveFiles, roomExecution, roomChainService, roomWorkflows, authorizeWorkflowWrite:authorizeWorkflow, sessionRecovery, events, diagnostics, serviceControl:options.serviceControl,vfs, llmDriver, agentService, managedAgents, configuration, sessionRepository, sessionLifecycle, flowEngine, sessionFiles, directoryMounts, projects, executionConnections, toolConnections: options.toolConnections,
            flowInstallations: installations, toolPackages: installations.toolPackages, kernel, sessionManager, commandBus, independentCalls, runCatalog, quiesce, dispose, startBackground, prepareSession: async id => {
                await initializeProjects(); return !await sessionRepository.isSessionDeletionPending(id) && recovery.acquireLater(id);
            },
            projectSync, digitalTwin, dream: dreamHost, superadmin, kanban, kanbanHarnessDefaults:harnessDefaults?.api, dreamHarnessDefaults:dreamHarness.api, createView: createConversationView, openConversation: id => conversationContexts.open(id), conversationObservation: conversationContexts };
        if (options.workflowRepository) {
            const rooms=new RoomService(bindLocalApplicationServices(runtime),{repository:options.workflowRepository,authorize:authorizeWorkflow,
                authorizeRead:authorizeWorkflowRead,actor:options.superadminHost?.actorId ?? 'local',changed:changedRoom},roomSpeech,requireSwarms);
            runtime.roomBackend={listRooms:rooms.listRooms.bind(rooms),roomTargets:rooms.roomTargets.bind(rooms),roomMentions:rooms.roomMentions.bind(rooms),
                previewRoomReferences:rooms.previewRoomReferences.bind(rooms),readRoom:rooms.readRoom.bind(rooms),changeRoom:rooms.changeRoom.bind(rooms)};
        }
        runtimeServicesRef = {
            roomBackend: runtime.roomBackend,
            events, diagnostics, serviceControl: options.serviceControl, vfs, llmDriver, agentService, configuration,
            sessionRepository, flowEngine, sessionFiles, directoryMounts, projects, projectSync, digitalTwin, kanban,
            kernel, sessionManager, commandBus, superadmin,
            acquireConversation: id => runtime.openConversation(id),
            prepareSession: async id => {
                const conversation = await runtime.openConversation(id);
                try { return await runtime.prepareSession?.(id) ?? true; } finally { await conversation.dispose(); }
            },
        };
        for (const {id, operationId} of deletionIntents) if (operationId) sessionDeletions.resume({id, operationId});
        return runtime;
    } catch (error) {
        await startup.close();
        for (const close of [...cleanupFns].reverse().concat([...sourceCleanupFns].reverse())) {
            try { await close(); } catch (cleanupError) { console.error('[Boot] Cleanup failed', cleanupError); }
        }
        throw error;
    }
}

/** Time one per-Session recovery callback and add it to the boot breakdown. */
async function measureCallbacks(timings: Record<string, number>, key: string, run: () => Promise<unknown>): Promise<void> {
    const started = performance.now();
    try { await run(); }
    finally { timings[key] = (timings[key] ?? 0) + (performance.now() - started); }
}

function formatTimings(timings: Record<string, number>): string {
    return Object.entries(timings).map(([key, ms]) => `${key}=${ms.toFixed(0)}ms`).join(' ');
}

/** Host construction services. UI consumes ApplicationClient instead. */
import type { IFileSystem, IVFSManager } from '@nestos/vfs-core';
import type { ILLMService } from '@nestos/driver-llm/contracts';
import type { IConnectionService, IAgentManagementService, SessionCapabilityRegistry } from '@nestos/kernel-adapters/contracts';
import type { ISessionRepository, ICommandBus, SessionManagementPort } from '@nestos/llm-session/contracts';
import type { SnapshotPort } from '../settings';
import type { IToolService } from '@nestos/tools/contracts';
import type { KernelInspectionPort } from '@nestos/durable-kernel/contracts';
import type { DigitalTwinService } from './digital-twin';
import type { ModelConfigurationCommands } from './configuration';
import type { ProjectService } from './projects';
import type { SessionFilesService, DirectoryMountService } from './files';
import type { ProjectSyncService } from './sync';

export interface LocalApplicationServices {
    sessionHandoffs?:import('./handoff').HandoffPort;
    managedAgentVisibility?: {
        includes(id: string): boolean;
        includesPath(absolutePath: string): boolean;
        refresh(): Promise<void>;
    };
    roomWorkflows?: import('./room-chains').RoomWorkflowOperatorPort;
    roomBackend?: Pick<import('./application-client').ApplicationBackend,
        'roomTargets'|'roomMentions'|'previewRoomReferences'|'readRoom'|'changeRoom'> & {
            listRooms?(projectId:string,selection?:'unmanaged'):Promise<import('./rooms').RoomSummary[]>;
        };
    sessionArchiveFiles?: import('./session-archive').SessionArchiveFiles;
    archivedNativeDeletion?: {
        request: NonNullable<import('./application-client').ApplicationBackend['requestArchivedNativeDeletion']>;
        pending(projectId: string): Promise<ReadonlySet<string>>;
    };
    recordProjectFileChange?(projectId: string, path: string, action: 'renamed' | 'deleted', nextPath?: string): Promise<void>;
    roomExecution?: {admit(scope: import('./rooms').RoomScope): Promise<void>};
    roomChainService?: {
        read(request: import('./room-chains').RoomChainRead): Promise<import('./room-chains').RoomChainReadResult>;
        change(request: import('./room-chains').RoomChainChange): Promise<import('./room-chains').RoomChainSummary>;
    };
    events?: import('./events').ApplicationEvents;
    superadmin?: import('../superadmin').SuperadminPort;
    diagnostics?: import('./diagnostics').ApplicationDiagnostics & {record?(event: Omit<import('./diagnostics').DiagnosticEvent, 'id' | 'timestamp'>): void};
    serviceControl?: import('./service-control').RuntimeServiceControl;
    editorSwapStore?: import('./editor-swap').EditorSwapStore;
    flowInstallations?: import('./flow-installation').FlowInstallations;
    toolPackages?: import('./flow-installation').ToolPackages;
    digitalTwin?: DigitalTwinService;
    dream?: import('./dream').DreamService;
    kanban?: import('@nestos/kanban/contracts').KanbanClient;
    kanbanHarnessDefaults?: Required<Pick<import('./application-client').ApplicationBackend,'readKanbanHarnessDefaults'|'readKanbanHarnessModels'|'saveKanbanHarnessDefaults'>>;
    dreamHarnessDefaults?: Required<Pick<import('./application-client').ApplicationBackend,'readDreamHarnessDefaults'|'readDreamHarnessModels'|'saveDreamHarnessDefaults'>>;
    vfs: IVFSManager;
    llmDriver: IConnectionService & { init(): Promise<void> };
    agentService: ApplicationAgentPort;
    configuration: ModelConfigurationCommands;
    sessionRepository: ISessionRepository;
    sessionLifecycle?: import('./session').SessionLifecycleService;
    flowEngine: { engine: IFileSystem };
    sessionFiles: SessionFilesService;
    directoryMounts: DirectoryMountService;
    projects: ProjectService;
    projectSync?: ProjectSyncService;
    kernel: {
        kernel: ApplicationKernelPort & KernelInspectionPort;
        llmService: ILLMService;
        toolCatalog: Pick<IToolService, 'getToolDefinitions' | 'getToolMeta' | 'listTools'>;
        sessions: SessionCapabilityRegistry;
    };
    sessionManager: SessionManagementPort;
    commandBus: ICommandBus;
    startBackground?(): void;
    prepareSession?(sessionId: string): Promise<boolean>;
    acquireConversation?(sessionId: string): Promise<{ commandBus: ICommandBus; dispose(): Promise<void> }>;
}

export type ApplicationKernelPort = import('@nestos/durable-kernel/contracts').KernelViewPort;

export interface LocalBackendOptions {
    snapshots?(vfs: IVFSManager): SnapshotPort;
}

export interface ApplicationAgentPort extends IAgentManagementService {
    getAgentResourceId(id: string): string | undefined;
}

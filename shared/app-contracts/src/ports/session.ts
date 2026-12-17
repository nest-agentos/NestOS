/** Shared application capabilities; implementations belong to backend/app-core. */
import type * as VfsContracts from '@nestos/vfs-core';
import type { IFileSystem, OperationOptions, FSNode } from '@nestos/vfs-core';
import type { ISessionRepository, ConversationManifest, ChatSessionSettings, PlanCommandRequest, ExecCommandRequest } from '@nestos/llm-session/contracts';
import type * as KernelContracts from '@nestos/durable-kernel/contracts';
import type { TaskRecord, EventEnvelope } from '@nestos/durable-kernel/contracts';
import type { ProjectTarget, ProjectService, ProjectSearch } from './projects';
import type { SessionFilesService } from './files';
import type { ApplicationKernelPort } from './local';

import type {SessionDeletionAcceptance, SessionDeletionReceipt} from '@nestos/llm-session/contracts';
export type {SessionDeletionAcceptance, SessionDeletionReceipt} from '@nestos/llm-session/contracts';

export interface SessionLifecycleService {
    closeSession(sessionId: string): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
    requestSessionDeletion?(sessionId: string): Promise<SessionDeletionReceipt>;
    requestSessionDeletions?(sessionIds: readonly string[]): Promise<SessionDeletionAcceptance[]>;
    deleteFolder(path: string, recursive?: boolean): Promise<void>;
}

export declare function taskKeyEvent(event: EventEnvelope): {
    sequence: number;
    occurredAt: number;
    type: string;
    payload: unknown;
} | undefined;

export declare function taskSummary(task: TaskRecord): {
    id: string;
    sessionId: string;
    parentTaskId: string | undefined;
    program: KernelContracts.ProgramRef;
    status: KernelContracts.TaskStatus;
    version: number;
    createdAt: number;
    updatedAt: number;
    input: unknown;
    output: unknown;
    error: KernelContracts.SerializableError | undefined;
    control: {
        readonly requested: "cancel" | "run" | "pause" | "interrupt";
        readonly acknowledged: boolean;
    };
    activeOperations: number;
};

export declare function exportSessionBundle(repository: ISessionRepository, sessionId: string): Promise<SessionExport>;

export interface SessionExport {
    name: string;
    content: string;
    mimeType: string;
}

export interface WorkbenchArchiveImporter {
    import(content: string, target: ProjectTarget): Promise<ProjectTarget[]>;
}

export interface WorkbenchArchiveExporter {
    export(targets: readonly ProjectTarget[]): Promise<WorkbenchArchive>;
}

export interface WorkbenchArchive {
    format: 'itookit.workbench';
    version: 1;
    items: WorkbenchArchiveItem[];
}

export type WorkbenchArchiveItem = {
    kind: 'project';
    name: string;
    files: FileArchiveEntry[];
    children: WorkbenchArchiveItem[];
} | {
    kind: 'group';
    name: string;
    children: WorkbenchArchiveItem[];
} | {
    kind: 'session';
    data: SessionBundle;
    attachments?: FileArchiveEntry[];
    children: WorkbenchArchiveItem[];
} | {
    kind: 'files';
    entries: FileArchiveEntry[];
};

export interface FileArchiveEntry {
    path: string;
    type: 'file' | 'directory' | 'seqfile';
    base64?: string;
    metadata?: Record<string, unknown>;
    tags?: string[];
    icon?: string;
    mimeType?: string;
    assets?: FileArchiveEntry[];
    records?: Array<{
        key: string;
        value: string;
    }>;
}

export interface SessionBundle {
    format: typeof SESSION_BUNDLE_FORMAT;
    version: typeof SESSION_BUNDLE_VERSION;
    manifest: SessionBundleManifest;
    settings: ChatSessionSettings;
    documents: Record<string, string>;
    attachments: SessionAttachmentBundle[];
}

export interface SessionAttachmentBundle {
    name: string;
    base64: string;
}

export interface SessionBundleManifest {
    title: string;
    summary?: string;
    origin?: ConversationManifest['origin'];
    createdWithAgentId?: string;
    folder?: string | null;
    uiState?: ConversationManifest['uiState'];
    flow?: ConversationManifest['flow'];
    rootRoundId: ConversationManifest['rootRoundId'];
    branches: ConversationManifest['branches'];
    branchMeta: ConversationManifest['branchMeta'];
    currentBranch: string;
    currentHead: ConversationManifest['currentHead'];
    children: ConversationManifest['children'];
}

export declare const SESSION_BUNDLE_VERSION = 2;

export declare const SESSION_BUNDLE_FORMAT = "itookit.session";

export interface SessionLifecycleOptions {
    /**
     * Bound for the whole close step: both the `closeSession` call (which waits for in-flight
     * Effects to confirm their stop) and the wait for the ApplicationKernelPort to reach `closed`; default 30s.
     */
    closeTimeoutMs?: number;
    closePollMs?: number;
}

export interface SessionLifecycleDependencies {
    repository: ISessionRepository;
    kernel: ApplicationKernelPort;
}

export interface SessionBrowserPort extends VfsContracts.FileSystemSourceOwner {
    transferItems: (mode: "copy" | "move", ids: string[], destination: string) => Promise<void>;
    /** Resolves titles for restored native-session tabs without opening the conversations. */
    readRemoteSessionTitles?(paths: readonly string[], options?: VfsContracts.OperationOptions & {operationId?: string}): Promise<RemoteSessionTitle[]>;
    /** Current directory and project navigation prepared beside storage in one read. */
    readDirectory?(path: string, options?: {projectId?: string | null; refresh?: boolean;includeAncestors?:boolean; includePaths?: readonly string[]}): Promise<SessionDirectoryView>;
    readFileDirectory: (path: string, options?: FileDirectoryOptions) => Promise<{
        node: FSNode;
        nodes: FSNode[];
    }>;
    /** Explicit refresh includes activity; structural notifications may retain unaffected summaries. */
    invalidateNavigation: (options?: {activity?: boolean}) => Promise<void>;
    /** Per-view conversation filter; files and favorites retain their normal projection. */
    setSessionFilter?(agentId?: string): Promise<void>;
}

export interface RemoteSessionTitle {path: string; title: string}

export interface SessionDirectoryView {
    directoryFailures?: Array<{path: string; code: string}>;
    node: FSNode;
    nodes: FSNode[];
    project: import('./projects').ProjectFolder | null;
    rooms?: {items: import('./rooms').RoomSummary[]; errorCode?: string};
    navigation?: import('./projects').ProjectNavigationView;
    directories: SessionDirectorySeed[];
}
export interface SessionDirectorySeed extends Omit<import('./navigation').NavigationDirectory, 'nodes'> {
    path: string;
    nodes?: FSNode[];
    /** Reuse displayed rows instead of transporting the same metadata twice. */
    entryIndices?: number[];
}

export declare function createSessionBrowser(deps: SessionBrowserDependencies): Promise<SessionBrowserPort>;

export interface FileDirectoryOptions extends OperationOptions {
    fs?: IFileSystem;
    node?: FSNode;
    /** Latest-first sidebar window; omitted for a complete directory view. */
    limit?: number;
}

export interface SessionBrowserDependencies {
    displayedFilesPolicy?: 'gitignore' | 'all';
    repository: ISessionRepository;
    projects?: ProjectService;
    files: SessionFilesService;
    kernel: ApplicationKernelPort;
    /** Defaults to a service over `repository` and `kernel`. */
    lifecycle?: SessionLifecycleService;
    /** Optional host presentation policy. Raw project/Session file APIs are unaffected. */
    filterDisplayedFiles?(fs: IFileSystem, nodes: FSNode[], signal?: AbortSignal): Promise<FSNode[]>;
}
/** One workspace query supplies the services and the first directory projection. */
export interface WorkbenchView {
    scopeProject?: import('./projects').ProjectFolder;
    initialData?: SessionEditorInitialData;
    initialSession?: SessionOpenView;
    browser: SessionBrowserPort;
    lifecycle: SessionLifecycleService;
    search?: ProjectSearch;
    navigation?: import('./projects').ProjectNavigationView;
    directory?: { revision: number; node: FSNode | null; nodes: FSNode[] };
    chat?: WorkbenchChatControls;
    connections?: ConnectionObservation;
}

export interface WorkbenchChatControls {
    privilegedCommands: PrivilegedCommandService;
    sessionSkills: import('@nestos/tools/contracts').SessionSkillControls;
    configuration?: import('@nestos/kernel-adapters/contracts').ChatConfigurationView;
}

/** An interest lease owns probes, never Session execution. */
export interface ConnectionObservation {
    update(projectIds: string[], revision: number): Promise<void>;
    dispose(): Promise<void>;
}

export type SessionExecutionTask = Pick<import('@nestos/durable-kernel/contracts').TaskRecord,
    'id' | 'rootTaskId' | 'sessionId' | 'status' | 'interactions'> & {epoch: number; interruption?: string};

/** Only expose a diagnostic code. Effect inputs and provider messages stay on the host. */
export function executionInterruption(task: Pick<TaskRecord, 'effects'>): string | undefined {
    const effect = Object.values(task.effects ?? {}).find(item => item.status === 'indeterminate');
    if (!effect) return undefined;
    const code = effect.error?.code;
    return code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'QUEUE_EXECUTION_INDETERMINATE';
}
export type ReadSessionExecution = (sessionId: string) => Promise<SessionExecutionTask[]>;

export interface SessionModelConnections {
    connections: Awaited<ReturnType<import('@nestos/kernel-adapters/contracts').IAgentConfigService['getConnections']>>;
    defaultConnectionId?: string;
}

export const SESSION_ATTACHMENT_KEY = 'ui.privileged.active-task';

/** Optional host-prepared metadata, consumed only when opening this Session. */
export interface SessionPresentationState {
    taskAttachment?: import('@nestos/durable-kernel/contracts').TaskAttachmentRecovery;
    flowInvocations?: import('@nestos/llm-session/contracts').FlowInvocationRecord[];
    skills?: Awaited<ReturnType<import('@nestos/tools/contracts').SessionSkillControls['list']>>;
    targets?: import('@nestos/llm-session/contracts').RootTargetCatalog;
    independentCalls?: import('@nestos/llm-session/contracts').IndependentCallView[];
    instructionQueue?: import('@nestos/llm-session/contracts').SessionInstructionQueue;
    presentationCursor?: number;
    executionTasks?: SessionExecutionTask[];
    modelConnections?: SessionModelConnections;
    committedSubmissionIds?: string[];
}

/** Prepared once by the backend; the editor owns the returned file lease. */
export interface SessionEditorInitialData extends SessionPresentationState {
    sessionId: string;
    snapshot: import('@nestos/llm-session/contracts').SessionSnapshot;
    title: string;
    manifest: ConversationManifest;
    settings: ChatSessionSettings;
}

export interface SessionOpenView {
    close?(next: ManagementSessionOpenRequest): Promise<OpenedManagementSession>;
    activate(branch?: string, presentation?: {taskAttachmentKey?: string}): Promise<SessionEditorInitialData>;
    manifest: ConversationManifest;
    project: import('./projects').ProjectFolder | null | undefined;
    workspaceReadOnly: boolean;
    managementCapabilities?: {readonly canView: boolean; readonly canOperate: boolean; readonly isAdmin: boolean};
    context: VfsContracts.FileSystemContext;
    dispose(): Promise<void>;
}

export interface ManagementSessionOpenRequest {
    sessionId: string;
    operationId: string;
}

export interface OpenedManagementSession {
    view: SessionOpenView;
    initial: SessionEditorInitialData;
    confirmations?: import('../superadmin').PendingConfirmationRecord[];
}

export type SessionOrganizationStore = Pick<ISessionRepository, 'list' | 'listSummaries' | 'listFolders' | 'pendingSessionDeletions' | 'getManifest' | 'updateManifest' | 'createSession'>;

export interface PrivilegedCommandService {
    plan(request: PlanCommandRequest): Promise<string>;
    exec(request: ExecCommandRequest): Promise<string>;
    tools?(sessionId: string): Promise<import('@nestos/llm-session/contracts').ToolCommandOption[]>;
    tool?(request: import('@nestos/llm-session/contracts').ToolCommandRequest): Promise<string>;
}

export interface NestosInitialFiles {
    list(): Promise<InitialFileEntry[]>;
    restore(ids: string[]): Promise<InitialFileResult[]>;
    prepareDependencies(ids: string[]): Promise<import('./flow-installation').FlowInstallationReport[]>;
}

export interface InitialFileResult {
    id: string;
    status: 'restored' | 'preserved' | 'failed';
    error?: string;
    dependencies?: import('./flow-installation').FlowInstallationReport;
}

export interface InitialFileEntry {
    overwrite?: boolean;
    id: string;
    group: 'notes' | 'flows' | 'kanban' | 'swarmBenchmark' | 'icDemo' | 'discussionGroups';
    name: string;
    path: string;
    exists: boolean;
}

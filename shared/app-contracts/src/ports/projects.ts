/** Shared application capabilities; implementations belong to backend/app-core. */
import type * as ToolContracts from '@nestos/tools/contracts';
import type * as VfsContracts from '@nestos/vfs-core';
import type { IFileSystem, FileSystemSourceOwner, OperationOptions } from '@nestos/vfs-core';
import type * as HarnessContracts from '@nestos/cells-driver';
import type { HarnessObservation, HarnessStatusRow, HarnessProfile, HarnessConversationPort, HarnessConversationSnapshot } from '@nestos/cells-driver';
import type { HarnessClient } from '@nestos/cells-driver/harness';
import type { ISessionRepository, SessionFolder, SessionSummary, ConversationManifest } from '@nestos/llm-session/contracts';
import type * as FlowContracts from '@nestos/llm-flow/contracts';
import type { SessionSubmission } from '@nestos/llm-flow/contracts';
import type { CellsConnectionDiagnostic } from '../index';

export type ProjectConversationSnapshot = HarnessConversationSnapshot & {
    metrics?: HarnessConversationSnapshot['metrics'] & {quotaValues?: Array<{id: string; totalUsd: number; remainingUsd: number; observedPercent: number}>;};
    usageEstimate?: import('@nestos/kernel-adapters/contracts').UsageCostEstimate};
export interface ConversationComposerDraft {revision: string; data: string; acceptedOperationIds: readonly string[]}
export interface ProjectConversationPort extends HarnessConversationPort {
    readComposerDraft?(): Promise<ConversationComposerDraft>;
    saveComposerDraft?(data: string, expectedRevision: string, operationId: string): Promise<ConversationComposerDraft>;
    putComposerAsset?(content: ArrayBuffer): Promise<string>;
    readComposerAsset?(id: string): Promise<ArrayBuffer>;
    /** Stable host identity retained when a project draft becomes a native conversation. */
    readonly conversationId?: string;
    snapshot(): ProjectConversationSnapshot;
    read(options?: Parameters<HarnessConversationPort['read']>[0]): Promise<ProjectConversationSnapshot>;
    refresh(): Promise<ProjectConversationSnapshot>;
    send(text: string, attachments?: HarnessContracts.HarnessAttachment[], selection?: HarnessContracts.HarnessModelSelection, submissionId?: string): Promise<ProjectConversationSnapshot>;
    command?(...args: Parameters<NonNullable<HarnessConversationPort['command']>>): Promise<ProjectConversationSnapshot>;
    loadEarlier(): Promise<ProjectConversationSnapshot>;
    interrupt(...args: Parameters<HarnessConversationPort['interrupt']>): Promise<ProjectConversationSnapshot>;
    reconcileControl?(...args: Parameters<NonNullable<HarnessConversationPort['reconcileControl']>>): Promise<ProjectConversationSnapshot>;
    reconcile(submissionId?: string): Promise<ProjectConversationSnapshot>;
    respond(id: string | number, response: Record<string, unknown>): Promise<ProjectConversationSnapshot>;
    fork(name?: string): Promise<ProjectConversationSnapshot>;
    forkAt?(...args: Parameters<NonNullable<HarnessConversationPort['forkAt']>>): Promise<ProjectConversationSnapshot>;
    rename?(name: string): Promise<ProjectConversationSnapshot>;
    archive?(archived: boolean): Promise<ProjectConversationSnapshot>;
    delete?(): Promise<ProjectConversationSnapshot>;
    subscribe(listener: () => void): () => void;
}

export interface RemoteHarnessAgent {
    id: string;
    name: string;
    description: string;
    source: string;
    icon: string;
    connectionId: string;
    profile: HarnessProfile;
}

export type ProjectTarget = {
    kind: 'project';
    projectId: string;
} | {
    kind: 'group';
    folder: string | null;
} | {
    kind: 'session';
    sessionId: string;
} | {
    kind: 'file';
    projectId: string;
    path: string;
};

export interface ProjectSessions {
    navigation(options?: {
        includeSessions?: boolean;
    }): Promise<ProjectNavigationSnapshot>;
    family(id: string): Promise<{
        root: string;
        members: SessionSummary[];
    }>;
    moveCandidates(id: string): Promise<SessionSummary[]>;
    rename(id: string, title: string): Promise<void>;
    archive?(id: string, archived: boolean): Promise<void>;
    reparent(id: string, parentSessionId: string | null): Promise<void>;
    create(title: string, folder: string | null): Promise<string>;
    createChild(parentSessionId: string): Promise<string>;
    get(id: string): Promise<ConversationManifest>;
}

export interface ProjectNavigationSnapshot {
    sessions: readonly SessionSummary[];
    folders: readonly SessionFolder[];
    roots: ReadonlyMap<string, string>;
    pending: readonly {
        id: string;
    }[];
}

/** A prepared navigation read model; paths are opaque loading targets for the UI. */
export interface ProjectNavigationView {
    defaultProjectId?: string;
    path: string;
    projects: ProjectFolder[];
    project?: ProjectFolder;
    sessionId?: string;
    pendingDeletions: number;
    failedDeletions?: number;
    offlineProjectIds: string[];
    loadPaths: string[];
}

export interface ProjectNavigationRequest { path: string; projectId?: string | null }

export interface ProjectService {
    navigation(request: ProjectNavigationRequest): Promise<ProjectNavigationView>;
    navigationFavorites(): Promise<ProjectNavigationFavorites[]>;
    execution?: ProjectExecutionService;
    readonly remoteMounts: ProjectRemoteMountPort | undefined;
    readonly sessions: ProjectSessions;
    readonly drafts: ProjectDraftService;
    readonly favorites: ProjectFavorites;
    readonly sessionMoves: ProjectSessionMoves;
    readonly canSelectDirectory: boolean;
    chooseDirectory(): Promise<string | null>;
    list(folders?: readonly SessionFolder[]): Promise<ProjectFolder[]>;
    navigationFromIndex: boolean;
    listNavigation(folders: readonly SessionFolder[]): ProjectFolder[];
    navigationFolders(folders?: readonly SessionFolder[]): Promise<SessionFolder[]>;
    initializeSources(): Promise<void>;
    subscribeChanges(listener: () => void): () => void;
    renameProject(from: string, to: string): Promise<void>;
    removeProjectSource(project: ProjectFolder): Promise<void>;
    storedProjectIds(): Promise<string[]>;
    get(id: string): Promise<ProjectFolder>;
    forFolder(path: string | null | undefined, folders?: readonly SessionFolder[]): Promise<ProjectFolder | undefined>;
    current(): Promise<ProjectFolder | undefined>;
    localExecutionSettings(id: string): Promise<{revision:number;variables:Record<string,string>}>;
    setLocalExecution(id: string, revision: number, variables: Record<string,string>): Promise<void>;
    getDefaultProject(): Promise<ProjectFolder | undefined>;
    setDefaultProject(id: string): Promise<void>;
    create(name: string, parent?: string | null, directory?: string, projectId?: string): Promise<ProjectFolder>;
    createRemote(name: string, parent: string | null, connectionId: string, path: string, access?: 'ro' | 'rw', options?: OperationOptions & {
        createDirectory?: boolean; projectId?: string;
    }): Promise<ProjectFolder>;
    discardImportedProject(project: ProjectFolder): Promise<void>;
    ensureDirectory(directory: string, label?: string): Promise<ProjectFolder>;
    personal(): Promise<ProjectFolder>;
    ensureStartup(directory?: string): Promise<void>;
    initializeSession(id: string): Promise<boolean>;
    adoptSession(id: string, reconcileFolder?: (folder: string) => Promise<void>): Promise<void>;
    sessionFolder(project: ProjectFolder): Promise<string>;
    openFiles(folder: string): Promise<VfsContracts.FileSystemSourceOwner>;
    fileSource(project: ProjectFolder): ProjectFileSource;
    workspaceAccess(project: ProjectFolder, requested?: 'ro' | 'rw'): 'ro' | 'rw';
    assertIndependent(project: ProjectFolder, mounts?: ProjectRemoteMount[], knownCatalog?: readonly ProjectFolder[]): Promise<void>;
    workspaceReadOnly(folder: string): Promise<boolean>;
    /** Resolve and prepare one authorized file under a single project read scope. */
    openSystemPath(projectId: string, path: string, operationId: string): Promise<{project: ProjectFolder; path: string; workspace: Awaited<ReturnType<ProjectService['openWorkspace']>>}>;
    /** Optionally prepare file metadata beside storage, without reading its content. */
    openWorkspace(folder: string, options?: {initialPath?: string; catalog?: readonly ProjectFolder[]}): Promise<{
        fs: VfsContracts.FileSystemView;
        initialFile?: {node: VfsContracts.FSNode | null; readonly: boolean};
        dispose(): Promise<void>;
    }>;
    assertMove(from: string | null, to: string | null, projectRoot?: boolean): Promise<void>;
}

export type ProjectFolder = SessionFolder & {
    protected?: boolean;
    displayName?: string;
} & {
    project: NonNullable<SessionFolder['project']>;
};

export interface ProjectRemoteMount extends RemoteFileConnection {
    managed?: 'active' | 'revoked';
    selfManaged?: boolean;
    managedIdentity?: string;
    harnessProfileIds?: string[];
    capabilities?: import('@nestos/cells-driver').RemoteProjectCapabilities;
    serverProjectId?: string;
    serverProjectRevision?: number;
    serverId?: string;
    mountId: string;
    at: string;
    root: string;
    access: 'ro' | 'rw';
    connectionId?: string;
}

export interface RemoteFileConnection {
    protocol?: 'cells' | 'webdav';
    anonymous?: boolean;
    authorization?: import('@nestos/cells-driver').RemoteAuthorization;
    endpoint: string;
    alias: string;
    credentialRef: string;
    username?: string;
}

export type ProjectFileSource = {
    kind: 'local';
    directory: string;
} | {
    kind: 'remote';
    reference: string;
};

export interface ProjectSessionMoves {
    move(id: string, folder: string): Promise<void>;
    ready(id: string): Promise<boolean>;
}

export interface ProjectFavorites {
    snapshot(): Readonly<Record<string, readonly ProjectFavorite[]>>;
    subscribe(listener: () => void): () => void;
    list(projectId: string): Promise<ProjectFavorite[]>;
    /** Read stored shortcuts without reconciling Session titles or membership. */
    readShortcuts(projectId: string): Promise<ProjectFavorite[]>;
    hasSession(sessionId: string): boolean;
    has(projectId: string, target: ProjectFavoriteTarget): boolean;
    toggle(projectId: string, target: ProjectFavoriteTarget, title: string): Promise<void>;
    remove(projectId: string, id: string): Promise<void>;
    include(projectId: string, favorites: readonly ProjectFavorite[]): Promise<void>;
    deleteFiles(projectId: string, paths: readonly string[]): Promise<void>;
    moveFiles(projectId: string, moves: readonly FavoriteMove[]): Promise<void>;
    deleteNativeSessions(projectId: string, target: Extract<ProjectFavoriteTarget, {
        kind: 'remote-session';
    }>, ids: readonly string[]): Promise<void>;
    updateNativeSession(projectId: string, target: Extract<ProjectFavoriteTarget, {
        kind: 'remote-session';
    }>, title: string, archived: boolean): Promise<void>;
}

export type ProjectFavoriteTarget = {
    kind: 'file';
    path: string;
    nodeType: 'file' | 'directory';
} | {
    kind: 'session';
    sessionId: string;
} | {
    kind: 'remote-session';
    connectionId: string;
    serverId: string;
    serverProjectId: string;
    profileId: string;
    sessionId: string;
    archived?: boolean;
};

export interface FavoriteMove {
    oldPath: string;
    newPath: string;
}

export interface ProjectFavorite {
    id: string;
    title: string;
    target: ProjectFavoriteTarget;
}

export type ProjectNavigationFavorites = {projectId: string; projectName: string; folder: string} &
    ({favorites: ProjectFavorite[]} | {error: 'read-failed'});

export interface ProjectDraftService {
    open(projectId: string, folder: string): Promise<ProjectDraftComposer>;
    ensure(projectId: string): Promise<void>;
    onPromoted(listener: (event: ProjectDraftPromotion) => void): () => void;
    submissionForSession(projectId: string, sessionId: string): Promise<SessionSubmission | undefined>;
    submitted(event: {
        sessionId: string;
        roundId: string;
        submission?: SessionSubmission;
    }): Promise<void>;
    recover(sessionId?: string, roundId?: string): Promise<void>;
    reconcile(projectId: string, sessionId?: string, roundId?: string): Promise<void>;
}

export interface ProjectDraftPromotion {
    type: 'project.draftPromoted';
    projectId: string;
    draftId: string;
    sessionId: string;
    submissionId: string;
    nextDraftId: string;
    state: 'promoted';
    remote?: {connectionId: string; serverProjectId: string; principalId?: string; profileId: string; nativeSessionId: string; turnId: string};
}

export interface ProjectDraftComposer {
    readonly acceptsDraftOnPrepare?: boolean;
    readonly locked?: boolean;
    readonly id?: string;
    /** Reconcile durable submission evidence and replace this cursor only after its promotion. */
    refresh?(): Promise<ProjectDraftComposer | undefined>;
    readonly attachments: {
        put(content: ArrayBuffer): Promise<string>;
        read(id: string): Promise<ArrayBuffer>;
    };
    readonly initialData: string;
    save(data: string): Promise<void>;
    /** Return the replacement UUID so clients can update immutable RPC field snapshots. */
    clear(): Promise<string | void>;
    move?(projectId: string): Promise<void>;
    prepare(request?: {title?: string; data?: string; harness?: {profileId: string; expectedProject?: {nodeConnectionId: string; serverProjectId: string}; selection?: {modelId: string; reasoningEffort?: string}}}): Promise<{
        sessionId: string;
        resumeOnly: boolean;
        submission?: FlowContracts.SessionSubmission;
    }>;
}

export interface ProjectRemoteMountChange {kind:'configuration'|'status';projectId?:string}
export interface ManagedProjectAttachment {
    projectId: string;
    state: 'active' | 'detached' | 'revoked';
    access: 'ro' | 'rw';
    bindingId: string;
    detachedAt?: number;
    harnessProfileIds: string[];
}

export interface ProjectRemoteMountService {
    readonly cellsConfigurationReadonly?: boolean;
    assertCellsConfiguration?(operation: string): void;
    verifyCellsIdentity?(id: string, serverId: string): Promise<{principalId: string; authorizationRevision: string}>;
    managedConnection?(id: string, serverId: string, principalId: string, authorizationRevision: string): RemoteFileSystemConfig;
    managedCredential?(reference: string): Promise<string>;
    managedProjectHarnesses?(connectionId: string, serverId: string, projectId: string): Promise<import('../user-permissions').CellsHarnessOptions>;
    listManagedProjects?(connectionId: string, serverId: string): Promise<HarnessContracts.RemoteProject[]>;
    readManagedProject?(connectionId: string, serverId: string, serverProjectId: string): Promise<{
        connection: RemoteFileSystemConfig; project: HarnessContracts.RemoteProject;
    }>;
    managedAttachment?(serverId: string, serverProjectId: string): ManagedProjectAttachment | undefined;
    projectVisible?(projectId: string): boolean;
    bindManagedProject?(projectId: string, mounts: ProjectRemoteMount[], expected?: ManagedProjectAttachment | null): Promise<void>;
    revokeManagedProject?(projectId: string): Promise<void>;
    discardManagedProject?(projectId: string): Promise<void>;
    forgetLocalProject?(projectId: string): Promise<void>;
    projectDraft?(projectId: string, input: Parameters<NonNullable<import('@nestos/cells-driver').ProjectClient['draft']>>[1]): ReturnType<NonNullable<import('@nestos/cells-driver').ProjectClient['draft']>>;
    nodeOverview(id: string, options?: OperationOptions): Promise<CellsNodeOverview>;
    confirmAuthorizationRefresh(id: string, proposalId: string, options?: OperationOptions): Promise<void>;
    mountedProjectIds(): string[];
    readonly sessionStatus: RemoteSessionStatus;
    existingProjectIds?: () => Promise<readonly string[]>;
    rootValidator?: (projectId: string, mount: ProjectRemoteMount) => Promise<void>;
    readonly diagnostics: Map<string, string[]>;
    readonly loadWarnings: string[];
    init(): Promise<void>;
    executionCapabilities(connectionId: string, options?: OperationOptions): Promise<ExecutionCapabilities>;
    list(projectId: string): ProjectRemoteMount[];
    readConversationRecovery?(projectId: string,
        target: Omit<NonNullable<ProjectDraftPromotion['remote']>, 'nativeSessionId' | 'turnId'>,
        conversationId: string): Promise<{sessionId?: string; submittedTurnId?: string; pending: boolean}>;
    connections(): RemoteFileSystemConfig[];
    connectionName(id: string): string | undefined;
    connectionDiagnostic(id: string): CellsConnectionDiagnostic;
    harness(connectionId: string): HarnessClient | Promise<HarnessClient>;
    connection(id: string): RemoteFileSystemConfig;
    resolveConnection(id: string, options?: OperationOptions): Promise<RemoteFileSystemConfig>;
    checkConnection(id: string, options?: OperationOptions): Promise<void>;
    checkDraft(input: RemoteFileSystemInput, password: string, id?: string, options?: OperationOptions): Promise<void>;
    browseDirectories(id: string, path: string, cursor?: string, options?: OperationOptions): Promise<{
        paths: string[];
        nextCursor: string | null;
    }>;
    saveConnection(input: RemoteFileSystemInput, password: string, id?: string, options?: {requireTested?:boolean}): Promise<string>;
    setConnectionEnabled?(id: string, enabled: boolean, options?: OperationOptions): Promise<void>;
    removeConnection(id: string): Promise<void>;
    sessionChannel(projectId: string, operation: 'open' | 'messages' | 'close' | 'requests' | 'respond' | 'current' | 'acknowledge', input: Record<string, unknown>): Promise<unknown>;
    reconcileReferences(): Promise<void>;
    forgetProject(projectId: string): Promise<void>;
    findRemoteProject(connectionId: string, path: string): string | undefined | Promise<string | undefined>;
    bindProject(projectId: string, connectionId: string, path: string, access: 'ro' | 'rw', options?: OperationOptions & {
        createDirectory?: boolean;
        projectName?: string;
    }): Promise<void>;
    projectHarness(projectId: string, options?: OperationOptions & {requireRegistered?: boolean}): Promise<HarnessClient>;
    hourlyProjects?(): Promise<Array<{id: string; name: string}>>;
    projectHourlyUsage?(projectId: string, fromMs: number, untilMs: number): Promise<Array<{
        profileId: string; code?: string; observedAt?: number; incomplete?: number; truncated?: boolean;
        quotaSample?: HarnessContracts.HourlyUsage['quotaSample']; quotaOnly?: boolean;
        rows: Array<HarnessContracts.HourlyUsageRow & {costUsd: number | null}>;
    }>>;
    projectDraftProfiles?(projectId: string, options?: OperationOptions): Promise<Pick<HarnessProfile, 'id' | 'kind' | 'capabilities'>[]>;
    projectModels(projectId: string, profileId: string, options?: OperationOptions): Promise<HarnessContracts.HarnessModelCatalog>;
    refreshProjectBinding(projectId: string, options?: OperationOptions): Promise<void>;
    executionSettings(projectId: string, options?: OperationOptions): Promise<HarnessContracts.ProjectExecutionSettings & {project: HarnessContracts.RemoteProject}>;
    setHarnessApprovals(projectId: string, settings: HarnessContracts.HarnessApprovalSettings, options?: OperationOptions): Promise<HarnessContracts.HarnessApprovalSettings>;
    setExecution(projectId: string, expected: HarnessContracts.RemoteProject, execution: HarnessContracts.ProjectEnvironment, options?: OperationOptions): Promise<void>;
    projectRemountOptions(projectId:string,options?:OperationOptions):Promise<{alias:string;path:string;roots:Array<{alias:string;access:'ro'|'rw'}>}>;
    rebindProject(projectId:string,directory:{alias:string;path:string;access:'ro'|'rw'},options?:OperationOptions):Promise<void>;
    remountProject(projectId: string, access: 'ro' | 'rw', options?: OperationOptions): Promise<void>;
    resolvePath(projectId: string, path: string, options?: OperationOptions, operationId?: string): Promise<{path: string; specificity: number; kind: 'physical' | 'workspace' | 'project'}>;
    searchFiles(projectId: string, query: HarnessContracts.FileSearchQuery, options?: OperationOptions): Promise<HarnessContracts.FileSearchResult>;
    projectConversation(projectId: string, profileId: string, sessionId?: string, options?: OperationOptions, readOnly?: boolean, draftId?: string, draftTitle?: string): Promise<ProjectConversationPort>;
    projectOffline(projectId: string): boolean;
    degraded(projectId: string): boolean;
    status(mountId: string): RemoteConnectionStatus;
    connectionStatus(id: string): RemoteConnectionStatus;
    inspectProjectAccess(projectId: string, options?: OperationOptions): Promise<void>;
    projectStatus(projectId: string): Promise<import('./diagnostics').RemoteProjectStatus>;
    assertUnmountable(projectId: string): Promise<void>;
    onChange(listener: (change?:ProjectRemoteMountChange) => void): () => void;
    checkConnections(projectId: string, options?: OperationOptions): Promise<void>;
    add(projectId: string, input: Omit<ProjectRemoteMount, 'mountId' | 'credentialRef' | 'access'> & {
        access?: 'ro' | 'rw';
    }, secret: string, base: IFileSystem, options?: OperationOptions): Promise<void>;
    remove(projectId: string, mountId: string): Promise<void>;
    reconnect(projectId: string, mountId: string, secret: string, options?: OperationOptions): Promise<void>;
    compose(projectId: string, input: FileSystemSourceOwner | (() => Promise<FileSystemSourceOwner>)): Promise<FileSystemSourceOwner>;
}

export type RemoteConnectionStatus = 'unknown' | 'checking' | 'online' | 'offline';

export type CellsAuthorizationRefresh =
    | {state: 'available'; proposalId: string; serverId: string; principalId: string; previousRevision: string;
        nextRevision: string; detectedAt: number; expiresAt: number; affectedProjectIds: string[]}
    | {state: 'blocked'; reason: 'server-changed' | 'principal-changed' | 'identity-unverified'}
    | {state: 'unavailable'; code: string}
    | {state: 'unchanged'};

export interface CellsNodeOverview {
    connectionId: string;
    sampledAt: number;
    authorizationRefresh?: CellsAuthorizationRefresh;
    mounts: Array<{
        projectId: string; projectName: string; mountId: string;
        alias: string; root: string; at: string; access: 'ro' | 'rw';
        status: RemoteConnectionStatus;
        projectStatus: import('./diagnostics').RemoteProjectStatus['status'];
        problem?: import('./diagnostics').RemoteProjectStatus['problem'];
        checkedAt?: number;
        canRemount: boolean;
        unmount: 'project' | 'directory' | null;
    }>;
    statistics: {state: 'available'; value: import('@nestos/cells-driver').CellsNodeStatus}
        | {state: 'unsupported' | 'unavailable'; code?: string};
}

export type RemoteFileSystemInput = Pick<RemoteFileSystemConfig, 'name' | 'endpoint' | 'username' | 'anonymous' | 'protocol'>;

export interface RemoteFileSystemConfig {
    protocol?: 'cells' | 'webdav';
    enabled?: boolean;
    anonymous?: boolean;
    authorization?: import('@nestos/cells-driver').RemoteAuthorization;
    id: string;
    name: string;
    endpoint: string;
    username?: string;
    credentialRef: string;
    serverId?: string;
    projects?: boolean;
}

export interface ExecutionCapabilities {
    serverId: string | null;
    processEpoch?: string;
    pathModel?: 'none' | 'host-mapped' | 'virtual-root';
    process: {
        exec: boolean;
    };
    terminal: {
        pty: boolean;
    };
    executionModel: 'none' | 'trusted-cooperative-host' | 'sandbox';
    workspaceConsistency: 'none' | 'cooperative' | 'isolated';
    readOnlyEnforcement: 'none' | 'best-effort' | 'kernel-enforced';
}

export interface RemoteSessionStatus {
    records?(projectId:string):readonly HarnessStatusRow[];
    get(projectId: string, profileId: string, sessionId: string): HarnessObservation | undefined;
    record(projectId: string, profileId: string, sessionId: string): HarnessStatusRow | undefined;
    fileVersion(projectId: string): string | undefined;
    subscribe(projectId: string, listener: () => void): () => void;
    read?(projectId: string): Promise<void>;
    refresh(projectId: string): Promise<void>;
}

export interface ProjectExecutionService {
    acquire(projectId: string, sessionId: string, scopeId?: string): Promise<{
        vfs: ToolContracts.ToolVFSContext;
        cwd: string;
        release(): Promise<void>;
        nativeShell?: ToolContracts.INativeShell;
        ttyDriver?: ToolContracts.ITTYDriver;
    } | undefined>;
}

export interface ProjectSearchQuery {
    /** Space-separated literal keywords use case-insensitive AND within each result unit. */
    query: string;
    scope: 'file-name' | 'file-path' | 'file-content' | 'session-title' | 'session-content' | 'session-prompt';
    /** Project-relative directory, including descendants; omitted means the whole project. */
    directory?: string;
    archived?: boolean;
    profileId?: string;
    /** Creation source filter for sessions only; files remain visible. */
    agentId?: string;
}

export interface ProjectSearchMatch {
    projectId: string;
    folder: string;
    kind: 'file' | 'session' | 'remote-session';
    summary: string;
    title: string;
    bindingIdentity?: string;
    path?: string;
    line?: number;
    profileId?: string;
    sessionId?: string;
    turnId?: string;
    itemId?: string;
    updatedAt?: number | null;
    archived?: boolean;
    resourcePath?: string;
    branch?: string;
}

export interface ProjectSearch {
    search(folder: string, query: ProjectSearchQuery, options?: OperationOptions): Promise<ProjectSearchResult>;
}

export interface ProjectSearchResult {
    matches: ProjectSearchMatch[];
    truncated: boolean;
    nextCursor: null;
    unavailableSources?: string[];
}

export type NativeSessionCommand = {
    kind: 'rename';
    name: string;
} | {
    kind: 'archive' | 'unarchive';
} | {
    kind: 'delete';
    preserveSessionId?: string;
};

export interface NativeSessionBatchTarget {
    id: string;
    folder: string;
    profileId: string;
    sessionId: string;
}

export interface NativeSessionBatchResult {
    id: string;
    outcome: 'committed' | 'not-committed' | 'unknown';
    code?: string;
    deletedSessionIds?: string[];
    requestId?: string;
}

export declare function listRemoteHarnessAgents(remote?: ProjectRemoteMountPort): Promise<RemoteHarnessAgent[]>;

export declare function remoteSessionSources(projects: ProjectService, owner: ProjectFolder, registered: readonly ProjectFolder[]): ProjectFolder[];

export declare function manageRemoteSession(projects: ProjectService, folder: string, profile: string, session: string, command: NativeSessionCommand, options?: OperationOptions): Promise<HarnessConversationSnapshot>;

export declare function resolveProjectFavorite(projects: Pick<ProjectService, 'forFolder' | 'favorites' | 'remoteMounts'>, repository: Pick<ISessionRepository, 'getManifest'>, folder: string, id: string): Promise<ResolvedProjectFavorite>;

export interface ResolvedProjectFavorite {
    path: string;
    kind: 'file' | 'directory' | 'session';
}

export declare function exportRemoteSession(projects: ProjectService, folder: string, profileId: string, sessionId: string, options?: OperationOptions): Promise<{
    name: string;
    content: string;
    mimeType: string;
}>;

/** UI capabilities exclude credential injection, host change hooks and source composition. */
export type ProjectRemoteMountPort = Omit<ProjectRemoteMountService, 'projectDraft' | 'assertCellsConfiguration' | 'verifyCellsIdentity' | 'managedConnection' | 'managedCredential' | 'managedProjectHarnesses' | 'readManagedProject' | 'listManagedProjects'
    | 'managedAttachment' | 'projectVisible' | 'bindManagedProject' | 'revokeManagedProject' | 'discardManagedProject' | 'forgetLocalProject' | 'mountedProjectIds' | 'beforeMCPChange' | 'beforeMCPDelete' | 'setMCPCredential' | 'compose'>;

/** Business recovery uses stable session identities, never browser capability handles. */
export interface NativeSessionRecoveryTarget {projectId: string; profileId: string; sessionId: string}
export interface NativeSessionRecoveryRequest extends NativeSessionRecoveryTarget {
    operationId: string; instructionId: string; expectedRevision: number;
}
export type NativeSessionRecoveryState = Pick<ProjectConversationSnapshot, 'sessionId' | 'instructionQueue' | 'observation'
    | 'canQueue' | 'canSend' | 'canInterrupt' | 'canRespond' | 'active' | 'pending' | 'disconnected' | 'gap'
    | 'writerLock' | 'executionRecovery' | 'submission' | 'submittedTurnId'>;
export interface NativeSessionRecoveryResult {
    operationId: string; outcome: 'recovered' | 'no-longer-blocked'; duplicate: boolean; state: NativeSessionRecoveryState;
}
export interface NativeSessionRecoveryPort {
    inspect(target: NativeSessionRecoveryTarget): Promise<NativeSessionRecoveryState>;
    recover(request: NativeSessionRecoveryRequest): Promise<NativeSessionRecoveryResult>;
}

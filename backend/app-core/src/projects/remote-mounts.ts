import {readProjectHours} from './project-hours';
import type {ManagedCellsAccess} from './managed-cells-access';
import {CellsProjectDraftStore} from './drafts/cells-store';
import {CellsAuthorizationRefreshes} from './cells-authorization-refresh';
import {remoteClientState} from './remote-client-state';
import {CellsDraftChecks} from './cells-draft-checks';
import {inspectAuthorization} from './authorization-inspection';
import {fileBindingIdentity, sameFileAuthorization} from './file-binding-identity';
import {verifyDreamAuthorization, type DreamReadCapability} from './dream-authorization';
import {DiagnosticJournal} from '../diagnostics/journal';
import {diagnosticFailure} from '../diagnostics/failure';
import type {DiagnosticEvent, RemoteProjectStatus,ProjectRemoteMountChange, ManagedProjectAttachment} from '@nestos/app-contracts/services';
import {ConversationRegistry} from './conversation-registry';
import {ConversationComposerStore, withConversationComposer} from './conversation-composer-store';
import type { ProjectConversationPort } from '@nestos/app-contracts/services';
import { observeConversation } from './conversation-view';
import {remoteConversationKey} from './drafts/remote-submission';
import {bindConversationIdentity, readConversationIdentity} from './drafts/remote-identity';
import { RemoteConversationStore } from './remote-conversation-store';
import type {RemoteConversationRecoveryTarget} from './remote-conversation-recovery';
import {RemoteConversationRecoveryLoop} from './remote-conversation-retry';
import {draftHarness, draftConversation, remoteConversationJournal} from './remote-draft-conversation';
import {remoteFirstInput} from './remote-first-input';
import { RemoteSessionStatus } from '../session/remote-session-status';
import { RemoteConnectionUnavailableError, reportRemoteFailure, remoteLog, type CellsConnectionDiagnostic } from './remote-diagnostics';
import type { ExecutionCapabilities, ProjectExecutionContext } from './execution/contracts';
import { RemoteMountStore, type RemoteMountCatalog as Catalog } from './remote-mount-store';
import { randomUUID, sha256HexSync } from '@nestos/common';
import { checkOperation, createFileSystemView, FSError, normalizeVirtualPath, operationScope,
    type FileSystemSourceOwner, type FileSystemMount, type IFileSystem, type OperationOptions } from '@nestos/vfs-core';
import { createUnavailableDirectory } from '../vfs/unavailable-directory';
import { canReaddressConnection, normalizeConnection, remoteCredentialIdentity, remoteProjectPath, type RemoteFileSystemConfig, type RemoteFileSystemInput } from './remote-connections';
import type { HarnessClient } from '@nestos/cells-driver/harness';
import type { ProjectClient, RemoteProject, HarnessConversationPort, HarnessProfile, HarnessConversationJournal } from '@nestos/cells-driver';

export interface RemoteFileConnection { protocol?: 'cells' | 'webdav'; endpoint: string; alias: string; credentialRef: string; username?: string; anonymous?: boolean; authorization?: import('@nestos/cells-driver').RemoteAuthorization; }

/** One directory grant as the execution node must expose it to a process. */
export interface RemoteProcessMount { alias: string; path: string; at: string; access: 'ro' | 'rw' }
/** Process request for one already-authorized workspace namespace (`serverId` + `epoch`). */
export interface RemoteProcessRequest {
    serverId: string;
    epoch: string;
    cwd: string;
    mounts: readonly RemoteProcessMount[];
}
export interface RemoteProcessHandle { nativeShell: NonNullable<ProjectExecutionContext['nativeShell']>; release(): Promise<void> }

export interface RemoteFileSourceProvider {
    nodeStatus?(connection: Omit<RemoteFileConnection, 'alias'>, options?: OperationOptions): Promise<import('@nestos/cells-driver').CellsNodeStatus>;
    observeHarness?(client: HarnessClient, writable?: boolean, options?: {watchFiles?: boolean}): import('@nestos/cells-driver').HarnessStatusPort;
    conversation?(client: HarnessClient, profile: HarnessProfile, workspaceId: string, sessionId?: string, writable?: boolean, journal?: HarnessConversationJournal): HarnessConversationPort;
    resolveCredential?(reference: string): string | Promise<string>;
    discoverDraft?(connection: Omit<RemoteFileConnection, 'alias'>,password:string,options?:OperationOptions):Promise<import('@nestos/cells-driver').CellsDescriptor>;
    discover?(connection: Omit<RemoteFileConnection, 'alias'>, options?: OperationOptions): Promise<import('@nestos/cells-driver').CellsDescriptor>;
    projects?(connection: Omit<RemoteFileConnection, 'alias'>): ProjectClient;
    projectProcess?(connection: Omit<RemoteFileConnection, 'alias'>, project: RemoteProject, request: RemoteProcessRequest): Promise<RemoteProcessHandle>;
    harness?(connection: Omit<RemoteFileConnection, 'alias'>): HarnessClient;
    /** Optional process capability of the same node that serves files. */
    process?(connection: Omit<RemoteFileConnection, 'alias'>, request: RemoteProcessRequest): Promise<RemoteProcessHandle>;

    capabilities?(connection: Omit<RemoteFileConnection, 'alias'>, options?: OperationOptions): Promise<ExecutionCapabilities>;
    clearCredential?(reference: string): void;
    setCredential(reference: string, secret: string): void | (() => void);
    open(connection: RemoteFileConnection & {recoverProjectRevision?: (revision: number, options: OperationOptions) => Promise<number>},
        options?: OperationOptions): Promise<FileSystemSourceOwner>;
    check?(connection: Omit<RemoteFileConnection, 'alias'>, options?: OperationOptions): Promise<void>;
    browse?(connection: Omit<RemoteFileConnection, 'alias'>, path: string, cursor?: string, options?: OperationOptions): Promise<{ paths: string[]; nextCursor: string | null }>;
    checkDraft?(connection: Omit<RemoteFileConnection, 'alias'>, password: string, options?: OperationOptions): Promise<void>;
    dispose(): Promise<void>;
}
export interface ProjectRemoteMount extends RemoteFileConnection {
    managed?: 'active' | 'revoked';
    selfManaged?: boolean;
    managedIdentity?: string;
    harnessProfileIds?: string[];
    capabilities?: import('@nestos/cells-driver').RemoteProjectCapabilities;
    serverProjectId?: string; serverProjectRevision?: number; fileBindingIdentity?: string; serverId?: string; mountId: string; at: string; root: string; access: 'ro' | 'rw'; connectionId?: string;
}
export type RemoteConnectionStatus = 'unknown' | 'checking' | 'online' | 'offline';
type ChannelOperation='open'|'messages'|'close'|'requests'|'respond'|'current'|'acknowledge';
const channelOperations:ChannelOperation[]=['open','messages','close','requests','respond','current','acknowledge'];

/** Project-owned grants; credentials stay in the injected host provider. */
export class ProjectRemoteMountService {
    private readonly draftChecks=new CellsDraftChecks();
    private readonly authorizationRefreshes=new CellsAuthorizationRefreshes();
    private readonly conversations = new ConversationRegistry();
    private conversationRecovery?: RemoteConversationRecoveryLoop;
    estimateUsage?: (usage: import('@nestos/cells-driver').HarnessUsage) => import('@nestos/kernel-adapters/contracts').UsageCostEstimate;
    readonly sessionStatus = new RemoteSessionStatus(id => {
        const grants = this.list(id), root = grants.find(m => m.at === '/');
        return !this.closed && root?.connectionId && root.serverProjectId ? JSON.stringify(grants) : undefined;
    }, async (id, options) => {
        if (!this.provider.observeHarness) throw new FSError('ECAPABILITY', 'Harness observation unavailable');
        const client = await this.projectHarness(id, options), root = this.list(id).find(m => m.at === '/')!;
        return this.provider.observeHarness(this.guardHarness(client, id, JSON.stringify(this.list(id)), root.connectionId!), root.access === 'rw', {watchFiles: true});
    });
    existingProjectIds?: () => Promise<readonly string[]>;
    projectSummaries?: () => Promise<Array<{id: string; name: string; remote?: boolean}>>;
    rootValidator?: (projectId: string, mount: ProjectRemoteMount) => Promise<void>;
    private catalog: Catalog = { version: 1, revision: 0, projects: {} };
    private savedIndex?: {catalog: Catalog; ids: Map<string, RemoteFileSystemConfig>; endpoints: Map<string, RemoteFileSystemConfig>};
    private readonly views = new Map<string, Set<FileSystemSourceOwner>>();
    private readonly sources = new Map<string, Promise<FileSystemSourceOwner>>();
    private readonly missing = new Map<string, Promise<FileSystemSourceOwner>>();
    private tail: Promise<unknown> = Promise.resolve();
    private closed = false;
    private readonly catalogStore: RemoteMountStore;
    private readonly states = new Map<string, RemoteConnectionStatus>();
    private readonly projectIssues = new Map<string, Map<string, DiagnosticEvent>>();
    private readonly guardedClients = new WeakSet<HarnessClient>();
    private readonly authorizationInspections = new Map<string, {fingerprint: string; fileBindingIdentity?: string;
        value: import('@nestos/app-contracts/services').RemoteAuthorizationInspection}>();
    private readonly observations = new Map<string, {checkedAt: number; lastSuccessAt?: number; failure?: DiagnosticEvent}>();
    private readonly connectionStates = new Map<string, RemoteConnectionStatus>();
    private readonly listeners = new Set<(change?:ProjectRemoteMountChange) => void>();
    private readonly probes = new Map<string, Promise<void>>();
    readonly diagnostics = new Map<string, string[]>();
    /** Entries dropped while loading the catalog, so a single bad record cannot block startup. */
    readonly loadWarnings: string[] = [];
    constructor(private readonly store: IFileSystem, private readonly provider: RemoteFileSourceProvider,
        private readonly beforeChange: (projectId: string) => Promise<void>,
        private readonly afterChange: (projectId: string) => Promise<void>, readonly eventLog = new DiagnosticJournal(),
        readonly cellsConfigurationReadonly = false, private readonly managedCellsAccess?: ManagedCellsAccess) { this.catalogStore = new RemoteMountStore(store); }
    assertCellsConfiguration(operation: string): void {
        if (!this.cellsConfigurationReadonly) return;
        remoteLog.warn('cells.configuration.denied', {operationId: randomUUID(), operation, stage: 'authorize',
            result: 'failure', code: 'EACCES', durationMs: 0});
        throw new FSError('EACCES', 'Cells configuration requires a NestOS administrator');
    }
    async init(): Promise<void> {
        this.loadWarnings.length = 0;
        const saved = await this.catalogStore.load();
        if (!saved) return;
        if (!saved || saved.version !== 1 || (!Number.isSafeInteger(saved.revision) || saved.revision < 0) || !saved.projects || typeof saved.projects !== 'object') throw new FSError('EINVAL', 'Invalid remote mount catalog');
        // Validate per record: a single damaged entry must not stop the whole application from
        // starting, and the surviving grants stay usable.
        const connections = (Array.isArray(saved.connections) ? saved.connections : []).filter(connection => {
            try {
                normalizeConnection(connection);
                if (!/^[a-zA-Z0-9_-]{1,128}$/.test(connection.id) || !connection.credentialRef) throw new FSError('EINVAL', 'Invalid connection reference');
                return true;
            } catch { this.loadWarnings.push(`INVALID_CONNECTION:${(connection as { id?: string })?.id ?? 'unknown'}`); return false; }
        });
        const known = new Set(connections.map(connection => connection.id));
        const projects: Record<string, ProjectRemoteMount[]> = {};
        for (const [projectId, mounts] of Object.entries(saved.projects)) {
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId) || !Array.isArray(mounts)) { this.loadWarnings.push(`INVALID_PROJECT:${projectId}`); continue; }
            const valid = mounts.filter(mount => {
                try {
                    validateMount(mount);
                    return mount.protocol !== 'webdav' && connections.find(c => c.id === mount.connectionId)?.protocol !== 'webdav';
                } catch { this.loadWarnings.push(`INVALID_MOUNT:${projectId}`); return false; }
            });
            if (valid.length) projects[projectId] = valid;
        }
        this.catalog = { ...saved, projects, connections };
        for (const [projectId, mounts] of Object.entries(projects)) {
            for (const mount of mounts) {
                if (this.isUnmanagedCells(mount)) {
                    this.loadWarnings.push(`CELLS_ADMIN_ASSIGNMENT_REQUIRED:${projectId}:${mount.mountId}`);
                    this.setStatus(mount.mountId, 'offline');
                    continue;
                }
                if (!mount.connectionId || known.has(mount.connectionId)) {
                    if (mount.connectionId && connections.find(c => c.id === mount.connectionId)?.enabled === false) {
                        this.setStatus(mount.mountId, 'offline');
                    }
                    continue;
                }
                this.loadWarnings.push(`MISSING_CONNECTION:${projectId}:${mount.connectionId}`);
                this.setStatus(mount.mountId, 'offline');
                const failure = this.recordFailure(new RemoteConnectionUnavailableError(this.connectionDiagnostic(mount.connectionId), [projectId]),
                    {operation: 'project.binding.load', stage: 'connection-lookup', projectId, connectionId: mount.connectionId,
                        mountId: mount.mountId, operationId: randomUUID(), durationMs: 0});
                this.observations.set(mount.mountId, {checkedAt: Date.now(), failure});
            }
        }
        for (const connection of connections) {
            if (connection.enabled === false) this.connectionStates.set(connection.id, 'offline');
            if (this.isUnmanagedCells(connection)) continue;
            const password = this.catalogStore.password(connection.id);
            if (password) this.provider.setCredential(connection.credentialRef, password);
        }
    }
    private isUnmanagedCells(grant: {protocol?: 'cells' | 'webdav'; managed?: ProjectRemoteMount['managed']}): boolean {
        return this.cellsConfigurationReadonly && grant.protocol !== 'webdav' && !grant.managed;
    }
    private denyUnmanagedCells(operation: string, references: {projectId?: string; mountId?: string; connectionId?: string}): never {
        const code = 'CELLS_ADMIN_ASSIGNMENT_REQUIRED';
        remoteLog.warn('cells.access.denied', {...references, operationId: randomUUID(), operation, stage: 'authorize',
            result: 'failure', code, durationMs: 0});
        throw Object.assign(new FSError('EACCES', 'Ask an administrator to assign this Cells project'), {remoteCode: code});
    }
    async sessionChannel(projectId:string,operation:ChannelOperation,input:Record<string,unknown>):Promise<unknown> {
        const started=Date.now(),operationId=typeof input?.scopeId==='string'&&/^[\w-]{1,128}$/.test(input.scopeId)?input.scopeId:randomUUID();
        const stage=channelOperations.includes(operation)?operation:'validate';
        try {
            if(stage==='validate')throw new FSError('EINVAL','Unknown session channel operation');
            const value=await this.invokeSessionChannel(projectId,operation,input);
            remoteLog.debug('channel.operation',{operation:'session.channel',stage,operationId,projectId,result:'success',durationMs:Date.now()-started});
            return value;
        }catch(error){this.recordFailure(error,{operation:'session.channel',stage,operationId,projectId,durationMs:Date.now()-started});throw error;}
    }
    private async invokeSessionChannel(projectId:string,operation:ChannelOperation,input:Record<string,unknown>):Promise<unknown> {
        const root = this.list(projectId).find(mount => mount.at === '/');
        if (!root?.connectionId || !root.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Session channel requires a registered Cells project');
        if(!['messages','requests','current'].includes(operation)&&root.access!=='rw')throw new FSError('EROFS','Session channel binding is read-only');
        const fingerprint=JSON.stringify(this.list(projectId));
        const connection = await this.resolveConnection(root.connectionId), client = this.provider.projects(connection);
        try {
            const project = await client.read(root.serverProjectId);
            this.checkHarnessAccess(projectId,fingerprint,root.connectionId);
            if (!client.channel || project.revision !== root.serverProjectRevision) throw new FSError('ECAPABILITY', 'Session channel binding unavailable');
            return await client.channel(project, operation, {...input,
                ...(['open', 'current'].includes(operation) || operation==='messages'&&(input.skillsMetadata===true||typeof input.skillResourceUri==='string') ? {cwd: String(input.cwd).replace(/^\/workspace\//, ''),
                    endpoint: connection.endpoint.replace(/\/$/, '') + '/v1/channel/mcp'} : {})});
        } finally {await client.close();}
    }
    async executionCapabilities(connectionId: string, options?: OperationOptions): Promise<ExecutionCapabilities> {
        if (!this.provider.capabilities) throw new FSError('ECAPABILITY', 'Remote capability discovery is unavailable');
        return this.provider.capabilities(await this.resolveConnection(connectionId, options), options);
    }
    mountedProjectIds(): string[] { return Object.keys(this.catalog.projects); }
    projectVisible(projectId: string): boolean {
        const mount = this.catalog.projects[projectId]?.find(item => item.at === '/');
        return !mount || this.mountServerAllowed(mount);
    }
    /** The catalog is replaced on every change. Managed grants still require live visibility checks. */
    private savedConnections() {
        if (this.savedIndex?.catalog === this.catalog) return this.savedIndex;
        const ids = new Map<string, RemoteFileSystemConfig>(), endpoints = new Map<string, RemoteFileSystemConfig>();
        for (const connection of this.catalog.connections ?? []) {
            if (!ids.has(connection.id)) ids.set(connection.id, connection);
            if (!endpoints.has(connection.endpoint)) endpoints.set(connection.endpoint, connection);
        }
        return this.savedIndex = {catalog:this.catalog, ids, endpoints};
    }
    private mountServerAllowed(mount: ProjectRemoteMount): boolean {
        if (mount.protocol === 'webdav' || !this.managedCellsAccess?.allowsServer) return true;
        const saved = this.savedConnections();
        const connection = mount.connectionId ? saved.ids.get(mount.connectionId) : saved.endpoints.get(mount.endpoint);
        return this.serverAllowed(mount.serverId) && this.serverAllowed(connection?.serverId);
    }
    private serverAllowed(serverId?: string): boolean {
        return !serverId || this.managedCellsAccess?.allowsServer?.(serverId) !== false;
    }
    private denyAssignedVmm(operation: string, references: {projectId?: string; connectionId?: string; mountId?: string}, started: number): never {
        const code = 'CELLS_VMM_OWNER_REQUIRED';
        remoteLog.warn('cells.access.denied', {...references, operation, operationId: randomUUID(), stage: 'authorize',
            result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        throw Object.assign(new FSError('EACCES', 'Project access requires the account assigned to this Cells node'), {remoteCode: code});
    }
    managedAttachment(serverId: string, serverProjectId: string): ManagedProjectAttachment | undefined {
        for (const [id, mounts] of Object.entries(this.catalog.projects)) {
            const root = mounts.find(mount => mount.at === '/' && mount.managed
                && mount.serverId === serverId && mount.serverProjectId === serverProjectId);
            if (root) return managedPolicy(id, root, root.managed!);
        }
        const remembered = this.catalog.detached?.[attachmentKey(serverId, serverProjectId)];
        return remembered && structuredClone(remembered);
    }
    list(projectId: string): ProjectRemoteMount[] {
        if (!this.projectVisible(projectId)) return [];
        const mounts = this.catalog.projects[projectId] ?? [];
        const managedRoot = mounts.find(mount => mount.at === '/' && mount.managed === 'active' && mount.harnessProfileIds?.length);
        return structuredClone(mounts.map(mount => {
            if (mount.managed && managedRoot) return {...mount, connectionId: managedRoot.managedIdentity};
            const connection = mount.connectionId && (this.savedConnections().ids.get(mount.connectionId)
                ?? this.connections().find(item => item.id === mount.connectionId));
            if (connection) return { ...mount, ...(connection.protocol==='webdav'?{anonymous:connection.anonymous,authorization:undefined}:{}),
                protocol:connection.protocol, endpoint:connection.endpoint, username:connection.username, credentialRef:connection.credentialRef,serverId:connection.serverId };
            return mount.connectionId ? { ...mount, endpoint:'',credentialRef:'' } : mount;
        }));
    }
    connections(): RemoteFileSystemConfig[] {
        const saved = this.catalog.connections ?? [];
        const managed = new Map<string, RemoteFileSystemConfig>();
        for (const [id,mounts] of Object.entries(this.catalog.projects)) {
            if (!this.projectVisible(id)) continue;
            const root = mounts.find(mount => mount.at === '/' && mount.managed === 'active' && mount.harnessProfileIds?.length);
            if (root?.managedIdentity) managed.set(root.managedIdentity, {
                id:root.managedIdentity, name:root.serverId!, serverId:root.serverId, endpoint:root.endpoint,
                credentialRef:'', authorization:root.authorization, projects:true,
            });
        }
        return structuredClone([...saved, ...managed.values()]);
    }
    async nodeOverview(id: string, options?: OperationOptions): Promise<import('@nestos/app-contracts/services').CellsNodeOverview> {
        const started = performance.now(), operationId = randomUUID(), connection = this.connection(id);
        checkOperation(options);
        const projects = await this.projectSummaries?.() ?? [];
        const mounts = (await Promise.all(projects.map(project => this.overviewMounts(id,project)))).flat();
        let statistics: import('@nestos/app-contracts/services').CellsNodeOverview['statistics'] = {state:'unsupported'};
        if (connection.enabled === false) {
            statistics = {state:'unavailable', code:'CELLS_CONNECTION_DISABLED'};
        } else if (connection.protocol !== 'webdav' && this.provider.nodeStatus) {
            try { statistics = {state:'available',value:await this.provider.nodeStatus(connection, options)}; }
            catch (error) {
                checkOperation(options);
                await this.detectAuthorizationChange(error,connection,options);
                const code = diagnosticFailure(error).code;
                statistics = {state:code === 'ECAPABILITY' ? 'unsupported' : 'unavailable',code};
                remoteLog.warn('cells.overview.statistics.failed',{operationId,operation:'cells.overview',stage:'statistics',result:'failure',code});
            }
        }
        checkOperation(options);
        remoteLog.info('cells.overview.read',{operationId,operation:'cells.overview',stage:'aggregate',result:'success',mountCount:mounts.length,
            statistics:statistics.state,durationMs:Math.round(performance.now()-started)});
        return {connectionId:id,sampledAt:Date.now(),mounts,statistics,authorizationRefresh:this.authorizationRefreshes.read(connection)};
    }
    private async overviewMounts(id:string,project:{id:string;name:string;remote?:boolean}) {
        const definitions=this.list(project.id).filter(mount=>mount.connectionId===id);
        if(!definitions.length)return [];
        const status=await this.projectStatus(project.id);
        return definitions.map(mount=>({projectId:project.id,projectName:project.name,mountId:mount.mountId,
            alias:mount.alias,root:mount.root,at:mount.at,access:mount.access,status:this.status(mount.mountId),
            projectStatus:status.status,problem:status.problem,checkedAt:status.checkedAt,
            canRemount:mount.at==='/'&&!!mount.serverProjectId,
            unmount:project.remote&&mount.at==='/'?'project' as const
                :mount.at!=='/'&&!mount.serverProjectId?'directory' as const:null}));
    }
    connectionName(id: string): string | undefined {
        return this.savedConnections().ids.get(id)?.name ?? this.connections().find(connection => connection.id === id)?.name;
    }
    connectionDiagnostic(id: string): CellsConnectionDiagnostic {
        const configured = this.connections().map(connection => ({id: connection.id, name: connection.name, reason: 'ready' as const}));
        const connection = configured.find(connection => connection.id === id);
        return {connectionId: id, connectionName: connection?.name, reason: connection ? 'ready' : 'cells-not-found',
            revision: this.catalog.revision, configured};
    }
    harness(connectionId: string): HarnessClient {
        if (!this.provider.harness) throw new FSError('ECAPABILITY', 'Harness access is unavailable');
        return this.provider.harness(this.workspaceConnection(connectionId));
    }
    connection(id: string): RemoteFileSystemConfig {
        const connection = this.connections().find(item => item.id === id);
        if (!connection) {
            const error = new RemoteConnectionUnavailableError(this.connectionDiagnostic(id), this.connectionProjects(id));
            this.recordFailure(error, {stage: 'connection-lookup', connectionId: id});
            throw error;
        }
        if (this.isUnmanagedCells(connection) && connection.credentialRef) this.denyUnmanagedCells('cells.connection.open', {connectionId: id});
        return connection;
    }
    async resolveConnection(id: string, options?: OperationOptions): Promise<RemoteFileSystemConfig> {
        try { checkOperation(options); return this.workspaceConnection(id); }
        catch (error) {
            if (!options?.signal?.aborted) this.recordFailure(error, {stage: 'cells-connection-lookup', connectionId: id});
            throw error;
        }
    }
    private assertConnectionEnabled(connection: RemoteFileSystemConfig, operation: string): void {
        if (connection.enabled !== false) return;
        const code = 'CELLS_CONNECTION_DISABLED';
        remoteLog.warn('cells.connection.disabled', {operationId: randomUUID(), operation, connectionId: connection.id,
            stage: 'authorize', result: 'failure', code, durationMs: 0});
        throw Object.assign(new FSError('EACCES', 'Cells connection is disabled'), {code, remoteCode: code});
    }
    private workspaceConnection(id: string): RemoteFileSystemConfig {
        const started = performance.now(), connection = this.connection(id);
        this.assertConnectionEnabled(connection, 'cells.connection.workspace');
        if (connection.protocol !== 'webdav' && !this.serverAllowed(connection.serverId))
            this.denyAssignedVmm('cells.connection.workspace', {connectionId: id}, started);
        return connection;
    }
    async verifyCellsIdentity(id: string, serverId: string): Promise<{principalId: string; authorizationRevision: string}> {
        this.assertCellsConfiguration('cells.identity.verify');
        const saved = this.connection(id);
        this.assertConnectionEnabled(saved, 'cells.identity.verify');
        if (saved.protocol === 'webdav' || saved.anonymous || saved.serverId !== serverId || !saved.authorization)
            throw new FSError('EACCES', 'A verified Cells connection for this server is required');
        const actual = await this.discoverAuthorization(saved, {timeoutMs: 5000});
        if (!canReaddressConnection(saved, {...saved, serverId: actual.serverId ?? undefined, authorization: actual.authorization}))
            throw new FSError('EACCES', 'Cells server identity or authorization changed');
        return {principalId: saved.authorization.principalId, authorizationRevision: saved.authorization.revision};
    }
    managedConnection(id: string, serverId: string, principalId: string, authorizationRevision: string) {
        const connection = this.connection(id);
        this.assertConnectionEnabled(connection, 'cells.connection.managed');
        if (connection.serverId !== serverId || connection.authorization?.principalId !== principalId
            || connection.authorization.revision !== authorizationRevision || connection.authorization.anonymous || connection.protocol === 'webdav')
            throw new FSError('EACCES', 'Cells mapping no longer matches the registered connection');
        return connection;
    }
    async managedCredential(ref: string): Promise<string> {
        if (!this.provider.resolveCredential) throw new FSError('ECAPABILITY', 'Cells credential provider unavailable');
        return this.provider.resolveCredential(ref);
    }
    async listManagedProjects(connectionId: string, serverId: string) {
        const connection = await this.verifiedManagedConnection(connectionId, serverId);
        const client = this.provider.projects!(connection);
        try {
            const projects = await client.list({timeoutMs: 5000});
            return projects.filter(project => project.capabilities?.fileRead && sameFileAuthorization(connection.authorization, project.authorization));
        } finally {await client.close();}
    }
    async managedProjectHarnesses(connectionId: string, serverId: string, projectId: string) {
        const connection = await this.verifiedManagedConnection(connectionId, serverId);
        const client = this.provider.projects!(connection);
        let harness: HarnessClient | undefined;
        try {
            const [roots, project] = await Promise.all([client.roots({timeoutMs:5000}), client.read(projectId, {timeoutMs:5000})]);
            if (roots.backend !== 'bubblewrap' || !roots.execution) return {profiles: [], reason: 'sandboxRequired'};
            if (!project.capabilities?.sessionControl || project.access !== 'rw'
                || !sameFileAuthorization(connection.authorization, project.authorization))
                return {profiles: [], reason: 'sessionGrantRequired'};
            harness = client.harness(project);
            const {profiles} = await harness.profiles({timeoutMs:5000});
            return {profiles: profiles.filter(profile => profile.projectRuntime && profile.capabilities.create
                && profile.capabilities.history && profile.capabilities.interrupt).map(({id,kind}) => ({id,kind}))};
        } finally {try {await harness?.close();} finally {await client.close();}}
    }
    async readManagedProject(connectionId: string, serverId: string, serverProjectId: string) {
        const connection = await this.verifiedManagedConnection(connectionId, serverId);
        const client = this.provider.projects!(connection);
        try {
            const project = await client.read(serverProjectId, {timeoutMs: 5000});
            if (project.id !== serverProjectId || !project.capabilities?.fileRead || !sameFileAuthorization(connection.authorization, project.authorization))
                throw new FSError('EACCES', 'The mapped Cells account cannot access this project');
            return {connection, project};
        } finally {await client.close();}
    }
    private async verifiedManagedConnection(connectionId: string, serverId: string) {
        const identity = await this.verifyCellsIdentity(connectionId, serverId);
        const connection = this.managedConnection(connectionId, serverId, identity.principalId, identity.authorizationRevision);
        if (!connection.projects || !this.provider.projects) throw new FSError('ECAPABILITY', 'Registered Cells projects are unavailable');
        return connection;
    }
    async checkConnection(id: string, options?: OperationOptions): Promise<void> {
        let connection: RemoteFileSystemConfig;
        try { checkOperation(options); connection = this.connection(id); this.assertConnectionEnabled(connection, 'cells.connection.check'); }
        catch (error) { if (options?.signal?.aborted) return; this.setConnectionStatus(id, 'offline'); throw error; }
        const projects = this.connectionProjects(id), previous = this.connectionStatus(id);
        this.setConnectionStatus(id, 'checking');
        let handshakeFailed = false;
        try {
            if (this.provider.check) await this.provider.check(connection, options);
            else if (!projects.length) throw new FSError('ECAPABILITY', 'Connection checks unavailable');
        } catch (error) {
            handshakeFailed = !options?.signal?.aborted;
            if (handshakeFailed) {this.recordFailure(error, {stage: 'connection-check', connectionId: id});await this.detectAuthorizationChange(error,connection,options);}
        }
        if (options?.signal?.aborted) { this.setConnectionStatus(id, previous); return; }
        // Probe the mounts either way: a failed handshake must not pin a reachable connection to
        // offline, and the mounts' own probes are what the workbench availability state derives from.
        if (projects.length) await Promise.all(projects.map(projectId => this.checkConnections(projectId, options)));
        if (options?.signal?.aborted) { this.setConnectionStatus(id, previous); return; }
        const current = this.connections().find(item => item.id === id) ?? connection;
        const offline = projects.some(projectId => this.projectOffline(projectId)
            && (handshakeFailed || !this.isProjectBindingOutdatedOnly(projectId, current)))
            || (handshakeFailed && !projects.length);
        this.setConnectionStatus(id, offline ? 'offline' : 'online');
    }
    private isMountAuthorizationOutdated(mount: ProjectRemoteMount, connection = mount.connectionId ? this.connections().find(item => item.id === mount.connectionId) : undefined): boolean {
        return Boolean(mount.authorization && connection && (connection.authorization?.principalId !== mount.authorization.principalId
            || connection.authorization?.revision !== mount.authorization.revision));
    }
    private isProjectBindingOutdatedOnly(projectId: string, connection: RemoteFileSystemConfig): boolean {
        const offlineMounts = this.list(projectId).filter(mount => mount.connectionId === connection.id && this.status(mount.mountId) === 'offline');
        return offlineMounts.length > 0 && offlineMounts.every(mount => this.isMountAuthorizationOutdated(mount, connection));
    }
    private async detectAuthorizationChange(error:unknown,connection:RemoteFileSystemConfig,options?:OperationOptions):Promise<void> {
        if(diagnosticFailure(error).reason!=='authorization-changed')return;
        const scope=operationScope({...options,timeoutMs:Math.min(options?.timeoutMs??2000,2000)}),started=Date.now(),operationId=randomUUID();
        try {
            await this.authorizationRefreshes.inspect(connection,(value,request)=>this.discoverAuthorization(value,request),this.connectionProjects(connection.id),scope.options);
            checkOperation(options);
            const state=this.authorizationRefreshes.read(connection);
            remoteLog.info('cells.authorization.discovered',{operationId,connectionId:connection.id,operation:'cells.authorization.refresh',stage:'discover',
                result:state?.state==='available'?'confirmation-required':state?.state==='unavailable'?'failure':state?.state,reason:state?.state==='blocked'?state.reason:undefined,
                code:state?.state==='unavailable'?state.code:undefined,durationMs:Date.now()-started});
        }catch(failure){
            if(!options?.signal?.aborted)this.authorizationRefreshes.failed(connection,diagnosticFailure(failure).code);
            remoteLog.warn('cells.authorization.discovery.failed',{operationId,connectionId:connection.id,operation:'cells.authorization.refresh',stage:'discover',
                result:'failure',...diagnosticFailure(failure),durationMs:Date.now()-started});
        }finally{scope.dispose();}
    }
    private discoverAuthorization(connection:RemoteFileSystemConfig,options?:OperationOptions) {
        if(!this.provider.discover)throw new FSError('ECAPABILITY','Cells discovery unavailable');
        return this.provider.discover(connection,options);
    }
    confirmAuthorizationRefresh(id:string,proposalId:string,options?:OperationOptions):Promise<void> {
        return this.serial(async()=>{
            this.assertCellsConfiguration('cells.authorization.refresh');
            const started=Date.now(),operationId=randomUUID(),current=this.connection(id);let stage='verify';
            try {
                const descriptor=await this.authorizationRefreshes.verify(current,proposalId,(value,request)=>this.discoverAuthorization(value,request),options);
                stage='project-guard';for(const projectId of this.connectionProjects(id))await this.beforeChange(projectId);
                checkOperation(options);
                const next={...current,authorization:descriptor.authorization,projects:descriptor.projects};
                const affectedProjects=this.connectionProjects(id);
                const previousMounts=affectedProjects.flatMap(projectId=>this.list(projectId).filter(mount=>mount.connectionId===id));
                stage='binding-verify';const refreshed=await this.verifyAuthorizationBindings(next,affectedProjects,operationId,options);
                const refreshedIds=new Set([...refreshed.keys()].flatMap(projectId=>this.list(projectId).map(mount=>mount.mountId)));
                checkOperation(options);
                stage='persist';await this.persist({...this.catalog,projects:{...this.catalog.projects,...Object.fromEntries(refreshed)},
                    connections:this.connections().map(value=>value.id===id?next:value)});
                this.authorizationRefreshes.clear(id);this.setConnectionStatus(id,'online');
                const replaced=previousMounts.filter(mount=>refreshedIds.has(mount.mountId)||this.isMountAuthorizationOutdated(mount,next));
                await Promise.all(replaced.map(mount=>this.settleAuthorizationMount(mount,refreshedIds.has(mount.mountId),operationId)));
                await Promise.all([...refreshed.keys()].map(projectId=>this.notifyAuthorizationBinding(projectId,id,operationId)));
                for(const listener of this.listeners)listener();
                remoteLog.info('cells.authorization.updated',{operationId,connectionId:id,operation:'cells.authorization.refresh',stage:'persist',result:'success',
                    affectedProjectCount:affectedProjects.length,refreshedProjectCount:refreshed.size,durationMs:Date.now()-started});
            }catch(error){
                this.recordFailure(error,{operation:'cells.authorization.refresh',stage,connectionId:id,operationId,durationMs:Date.now()-started});throw error;
            }
        });
    }
    private async settleAuthorizationMount(mount:ProjectRemoteMount,refreshed:boolean,operationId:string) {
        const started=Date.now();
        try {await (refreshed?this.evictMount(mount.mountId):this.releaseSource(mount.mountId));}
        catch(error){this.recordFailure(error,{operation:'cells.authorization.refresh',stage:'binding-release',
            projectId:this.mountProject(mount.mountId),connectionId:mount.connectionId,mountId:mount.mountId,operationId,durationMs:Date.now()-started});}
        if(!refreshed)this.setStatus(mount.mountId,'offline');
    }
    private async notifyAuthorizationBinding(projectId:string,connectionId:string,operationId:string) {
        const started=Date.now();
        try {await this.changed(projectId);}
        catch(error){this.recordFailure(error,{operation:'cells.authorization.refresh',stage:'binding-notify',
            projectId,connectionId,operationId,durationMs:Date.now()-started});}
    }
    private async verifyAuthorizationBindings(connection:RemoteFileSystemConfig,projects:string[],operationId:string,options?:OperationOptions) {
        const result=new Map<string,ProjectRemoteMount[]>();
        if(!this.provider.projects||!projects.length)return result;
        const client=this.provider.projects(connection);
        try {
            for(const id of projects){
                checkOperation(options);
                const started=Date.now(), mounts=this.list(id), root=mounts.find(mount=>mount.at==='/');
                if(!root?.serverProjectId||root.connectionId!==connection.id||!mounts.every(mount=>mount.connectionId===connection.id))continue;
                if(!mounts.some(mount=>this.isMountAuthorizationOutdated(mount,connection)))continue;
                try {
                    const project=await client.read(root.serverProjectId,options);
                    this.assertProjectGrant(id,root,project);
                    const patched=this.revisedAuthorizationMounts(mounts,project,connection);
                    result.set(id,patched);
                }catch(error){
                    checkOperation(options);
                    this.recordFailure(error,{operation:'cells.authorization.refresh',stage:'binding-verify',projectId:id,
                        connectionId:connection.id,operationId,durationMs:Date.now()-started});
                }
            }
        }finally{await client.close();}
        return result;
    }
    private revisedAuthorizationMounts(mounts:ProjectRemoteMount[],project:RemoteProject,connection:RemoteFileSystemConfig):ProjectRemoteMount[] {
        if(!project.authorization||project.authorization.revision!==connection.authorization?.revision
            ||project.authorization.principalId!==connection.authorization?.principalId||!project.capabilities?.fileRead)
            throw new FSError('EACCES','Saved project authorization could not be verified');
        if(mounts.some(mount=>mount.access==='rw'&&(project.access!=='rw'||!project.capabilities?.fileWrite)
            ||Object.entries(mount.capabilities??{}).some(([key,allowed])=>allowed&&!project.capabilities?.[key as keyof typeof project.capabilities])))
            throw new FSError('EACCES','Saved project permissions changed');
        const identity = fileBindingIdentity(project);
        return mounts.map(mount=>({...mount,mountId:randomUUID(),authorization:project.authorization,serverProjectRevision:project.revision,
            fileBindingIdentity:identity}));
    }
    async checkDraft(input: RemoteFileSystemInput, password: string, id?: string, options?: OperationOptions): Promise<void> {
        const value = normalizeConnection(input);
        if (value.protocol !== 'webdav') this.assertCellsConfiguration('cells.connection.test');
        const current=id?this.connection(id):undefined;
        if (current && current.protocol !== 'webdav') this.assertCellsConfiguration('cells.connection.test');
        const key=await this.draftChecks.key(value,password,id,current);
        if(value.protocol !== 'webdav' && this.provider.discoverDraft){
            const descriptor=await this.provider.discoverDraft({...value,credentialRef:current?.credentialRef??''},password,options);
            checkOperation(options);this.draftChecks.remember(key,descriptor);return;
        }
        const credentialRef=password?'cells-draft-'+randomUUID():current?.credentialRef??'';
        const restore=password?this.provider.setCredential(credentialRef,password):undefined;
        try {
            let descriptor:import('@nestos/cells-driver').CellsDescriptor|undefined;
            if(value.protocol !== 'webdav' && this.provider.discover)descriptor=await this.provider.discover({...value,credentialRef},options);
            else if(this.provider.checkDraft)await this.provider.checkDraft({...value,credentialRef},password,options);
            else throw new FSError('ECAPABILITY','Connection checks unavailable');
            checkOperation(options);this.draftChecks.remember(key,descriptor);
        }finally{if(password){restore?.();this.provider.clearCredential?.(credentialRef);}}
    }
    async browseDirectories(id: string, path: string, cursor?: string, options?: OperationOptions) {
        if (!this.provider.browse) throw new FSError('ECAPABILITY', 'Directory browsing unavailable');
        const normalized = path === '/' ? '/' : (() => { const { alias, root } = remoteProjectPath(path); return `/${alias}${root === '/' ? '' : root}`; })();
        return this.provider.browse(await this.resolveConnection(id, options), normalized, cursor, options);
    }
    saveConnection(input: RemoteFileSystemInput, password: string, id?: string, options?:{requireTested?:boolean}): Promise<string> {
        return this.serial(async () => {
            const value = normalizeConnection(input), existing = id ? this.connections().find(connection => connection.id === id) : undefined;
            const attached = this.storedConnectionProjects(id), affected = this.connectionProjects(id);
            if (value.protocol !== 'webdav' || existing && existing.protocol !== 'webdav' || !existing && attached.length)
                this.assertCellsConfiguration('cells.connection.save');
            const unchanged=!!existing&&!password&&(existing.protocol??'cells')===(value.protocol??'cells')&&existing.endpoint===value.endpoint&&existing.username===value.username&&!!existing.anonymous===!!value.anonymous;
            const proof=options?.requireTested?this.draftChecks.read(await this.draftChecks.key(value,password,id,existing)):undefined;
            if(options?.requireTested&&!unchanged&&!proof)throw new FSError('ECONFLICT','CELLS_TEST_REQUIRED');
            if (!existing && !password && !value.anonymous) throw new FSError('EINVAL', 'Password required');
            const connections = this.connections();
            if (connections.some(item => item.id !== id && (item.name === value.name || (!!value.username && item.endpoint === value.endpoint && item.username === value.username))))
                throw new FSError('EEXIST', 'Remote file system already configured');
            if (id && !existing && !attached.length) throw new FSError('ENOENT', 'Cells connection not found');
            if (attached.length && existing && (existing.endpoint !== value.endpoint || (existing.protocol??'cells') !== (value.protocol??'cells'))) throw new FSError('EBUSY', 'Referenced endpoint cannot change');
            for (const projectId of affected) await this.beforeChange(projectId);
            let next: RemoteFileSystemConfig = { ...(unchanged?existing:{}), ...(existing?.enabled === false ? {enabled: false} : {}), ...value, id: id ?? randomUUID(), credentialRef: existing?.credentialRef ?? randomUUID() };
            const restore = password ? this.provider.setCredential(next.credentialRef, password) : undefined;
            try {
                if (attached.length && !existing && !this.provider.discover) throw new FSError('ECAPABILITY', 'Cells discovery is required to recover a referenced connection');
                if (value.protocol !== 'webdav' && this.provider.discover && !(options?.requireTested&&unchanged)) {
                    const descriptor = options?.requireTested?proof?.descriptor:await this.provider.discover(next, {timeoutMs: 10_000});
                    if(!descriptor)throw new FSError('ECONFLICT','CELLS_TEST_REQUIRED');
                    next = {...next, endpoint: descriptor.httpEndpoint, serverId: descriptor.serverId ?? undefined, projects: descriptor.projects, authorization: descriptor.authorization};
                    if (attached.length && existing && !canReaddressConnection(existing, next)) throw new FSError('EBUSY', 'Referenced Cells identity or authorization changed');
                    if (attached.length && !existing) this.assertRecoveredConnection(id!, next);
                }
                await this.persist({ ...this.catalog,connections:[...connections.filter(item => item.id !== id),next] },password ? {id:next.id,password} : undefined);
            }
            catch (error) { restore?.(); throw error; }
            for (const projectId of affected) {
                await this.changed(projectId);
                for (const mount of this.list(projectId).filter(item => item.connectionId === id)) await this.releaseSource(mount.mountId);
                if(!options?.requireTested)await this.checkConnections(projectId, { timeoutMs: 3000 });
            }
            if(options?.requireTested&&proof)this.setConnectionStatus(next.id,'online');
            for (const listener of this.listeners) listener();
            return next.id;
        });
    }
    private assertRecoveredConnection(id: string, next: RemoteFileSystemConfig): void {
        const mounts = Object.values(this.catalog.projects).flat().filter(mount => mount.connectionId === id);
        const valid = !!next.serverId && !!next.authorization && mounts.every(mount => mount.serverId === next.serverId
            && mount.authorization?.principalId === next.authorization!.principalId
            && mount.authorization?.anonymous === next.authorization!.anonymous
            && mount.authorization?.revision === next.authorization!.revision);
        if (!valid) throw new FSError('EBUSY', 'Missing Cells connection must retain the bound server identity and authorization');
    }
    async setConnectionEnabled(id: string, enabled: boolean, options?: OperationOptions): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        const changed = await this.serial(async () => {
            checkOperation(options);
            const existing = this.catalog.connections?.find(item => item.id === id) ?? this.connection(id);
            if (!this.catalog.connections?.some(item => item.id === id)) throw new FSError('ECAPABILITY', 'Managed Cells connection cannot be toggled directly');
            if (existing.protocol !== 'webdav') this.assertCellsConfiguration('cells.connection.toggle');
            if ((existing.enabled !== false) === enabled) return false;
            const affected = this.connectionProjects(id);
            if (!enabled) for (const projectId of affected) await this.beforeChange(projectId);
            const updated: RemoteFileSystemConfig = enabled
                ? (({enabled: _ignored, ...rest}) => rest)(existing)
                : {...existing, enabled: false};
            await this.persist({...this.catalog, connections: this.catalog.connections.map(item => item.id === id ? updated : item)});
            await this.applyConnectionEnabledState(id, enabled, affected);
            return true;
        });
        if (changed && enabled && !this.closed && !options?.signal?.aborted) {
            await this.checkConnection(id, {timeoutMs: 3000, ...options}).catch(() => {});
        }
        remoteLog.info('cells.connection.toggled', {operationId, operation: 'cells.connection.toggle', connectionId: id,
            enabled, changed, stage: 'commit', result: 'success', durationMs: Math.round(performance.now() - started)});
    }
    private async applyConnectionEnabledState(id: string, enabled: boolean, affected: readonly string[]): Promise<void> {
        this.setConnectionStatus(id, enabled ? 'unknown' : 'offline');
        for (const projectId of affected) {
            for (const mount of this.list(projectId).filter(item => item.connectionId === id)) {
                if (!enabled) {
                    await this.releaseSource(mount.mountId);
                    this.setStatus(mount.mountId, 'offline');
                }
            }
            await this.changed(projectId);
        }
        for (const listener of this.listeners) listener({kind: 'configuration'});
    }
    removeConnection(id: string): Promise<void> {
        return this.serial(async () => {
            if (this.connection(id).protocol !== 'webdav') this.assertCellsConfiguration('cells.connection.remove');
            if (this.storedConnectionProjects(id).length) throw new FSError('EBUSY', 'Remote file system is referenced by projects');
            const credentialRef = this.connection(id).credentialRef;
            await this.persist({ ...this.catalog, connections:this.connections().filter(item => item.id !== id) });
            this.provider.clearCredential?.(credentialRef);
            this.authorizationRefreshes.clear(id);
            this.connectionStates.delete(id);
            for (const listener of this.listeners) listener();
        });
    }
    reconcileReferences(): Promise<void> {
        return this.serial(async () => {
            if (!this.existingProjectIds) return;
            const existing = new Set(await this.existingProjectIds());
            // Root grants belong to explicit remote identities, independent of server availability.
            // Attached mounts on local projects may be temporarily unavailable and are retained.
            const missing = Object.keys(this.catalog.projects).filter(id => !existing.has(id)
                && this.list(id).some(mount => mount.at === '/'));
            if (!missing.length) return;
            const projects = {...this.catalog.projects}, mounts = missing.flatMap(id => projects[id]);
            for (const id of missing) delete projects[id];
            await this.persist({...this.catalog,projects});
            await this.evictMounts(mounts);
            for (const id of missing) {
                this.diagnostics.delete(id); this.projectIssues.delete(id);
                this.eventLog.endSource({projectId: id}); await this.changed(id);
            }
        });
    }
    forgetProject(projectId: string): Promise<void> {
        return this.removeProjectMounts(projectId, mounts => this.assertProjectRemoval(mounts));
    }
    /** Remove the current account's local attachment without changing its Cells identity. */
    forgetLocalProject(projectId: string): Promise<void> {
        return this.removeProjectMounts(projectId, mounts => this.assertLocalProjectRemoval(mounts), true);
    }
    private removeProjectMounts(projectId: string, authorize: (mounts: readonly ProjectRemoteMount[]) => void, remember = false): Promise<void> {
        return this.trackProject('project.unmount', projectId, () => this.serial(async () => {
            const mounts = this.list(projectId);
            authorize(mounts);
            if (!mounts.length) return;
            await this.beforeChange(projectId);
            const projects = { ...this.catalog.projects }; delete projects[projectId];
            const root = remember && mounts.find(mount => mount.at === '/' && mount.managed && mount.serverId && mount.serverProjectId);
            const detached = root ? {...this.catalog.detached, [attachmentKey(root.serverId!, root.serverProjectId!)]:
                {...managedPolicy(projectId, root, root.managed === 'revoked' ? 'revoked' : 'detached'), detachedAt:Date.now()}} : this.catalog.detached;
            await this.persist({ ...this.catalog, projects, detached });
            await this.changed(projectId);
            this.diagnostics.delete(projectId); this.projectIssues.delete(projectId);
            this.eventLog.endSource({projectId});
            await this.evictMounts(mounts);
        }));
    }
    private connectionProjects(id?: string): string[] {
        return this.storedConnectionProjects(id).filter(project => this.projectVisible(project));
    }
    private storedConnectionProjects(id?: string): string[] {
        return id ? Object.keys(this.catalog.projects).filter(project => this.catalog.projects[project].some(mount => mount.connectionId === id)) : [];
    }
    private async releaseSource(id: string): Promise<void> {
        this.eventLog.endSource({mountId: id});
        const source = this.sources.get(id); this.sources.delete(id); this.states.delete(id);
        await (await source?.catch(() => undefined))?.dispose();
    }
    private async evictMount(id: string): Promise<void> {
        const missing = this.missing.get(id);
        this.missing.delete(id); this.observations.delete(id); this.authorizationInspections.delete(id);
        await Promise.all([this.releaseSource(id), (await missing?.catch(() => undefined))?.dispose()]);
    }
    findRemoteProject(connectionId: string, path: string): string | undefined {
        const started = Date.now(), connection = this.workspaceConnection(connectionId), { alias, root } = remoteProjectPath(path);
        // Identity is part of the key: the same path under a different account is a different grant,
        // never a silent reuse of another user's project.
        const projectId = Object.keys(this.catalog.projects).find(id => this.list(id).some(mount => mount.at === '/'
            && (mount.endpoint === connection.endpoint || !!connection.serverId && mount.serverId === connection.serverId) && mount.username === connection.username
            && remoteCredentialIdentity(mount) === remoteCredentialIdentity(connection)
            && mount.alias === alias && mount.root === root));
        remoteLog.debug('project.mount.lookup', {operationId: randomUUID(), stage: 'credential-identity', result: 'success', connectionId,
            matched: !!projectId, projectId, durationMs: Date.now() - started});
        return projectId;
    }
    bindProject(projectId: string, connectionId: string, path: string, access: 'ro' | 'rw', options?: OperationOptions & {createDirectory?: boolean; projectName?: string}): Promise<void> {
        return this.trackProject('project.binding', projectId, () => this.serial(async () => {
            this.assertCellsConfiguration('cells.project.bind');
            if (this.findRemoteProject(connectionId, path)) throw new FSError('EEXIST', 'Remote path already belongs to a project');
            await this.beforeChange(projectId); checkOperation(options);
            const connection = this.workspaceConnection(connectionId);
            if (connection.protocol === 'webdav') throw new FSError('ECAPABILITY', 'Mount WebDAV explicitly into a local project directory');
            const mount: ProjectRemoteMount = { endpoint: connection.endpoint, username: connection.username, anonymous:connection.anonymous, authorization:connection.authorization, credentialRef: connection.credentialRef,serverId:connection.serverId,
                connectionId, ...remoteProjectPath(path), access, at: '/', mountId: randomUUID() };
            await this.rootValidator?.(projectId, mount);
            const grants=[mount];
            if (connection.projects && this.provider.projects) {
                const client=this.provider.projects(connection);
                try {
                    const remote=await client.register({name:options?.projectName ?? projectId,alias:mount.alias,path:mount.root.replace(/^\//,''),access,createDirectory:options?.createDirectory},options);
                    if (remote.alias!==mount.alias || remote.path!==mount.root.replace(/^\//,'') || access==='rw' && remote.access!=='rw') throw new FSError('EACCES','Server project grant does not match the requested root');
                    mount.serverProjectId=remote.id; mount.serverProjectRevision=remote.revision;
                    mount.fileBindingIdentity=fileBindingIdentity(remote);
                    mount.capabilities=remote.capabilities ? {...remote.capabilities,fileWrite:remote.capabilities.fileWrite && access==='rw'} : undefined;
                    for (const extra of remote.mounts) {
                        if (!extra.at.startsWith('/workspace/')) throw new FSError('EACCES','Server project mount outside the project');
                        const grant={...mount,alias:extra.alias,root:extra.path ? '/'+extra.path : '/',at:extra.at.slice('/workspace'.length),access:access==='ro' ? 'ro' as const : extra.access,mountId:randomUUID()};
                        validateMount(grant); grants.push(grant);
                    }
                } finally {await client.close();}
            } else if (options?.createDirectory) throw new FSError('ECAPABILITY','Server project creation is unavailable');
            const owner = await this.openMountSource(mount, projectId, options);
            try {
                if ((await owner.fs.driver.getNode(mount.root, options))?.type !== 'directory') throw new FSError('ENOTDIR', 'Remote project path must be a directory');
                if (access === 'rw' && (await owner.fs.capabilitiesAt(mount.root, options)).readonly) throw new FSError('EROFS', 'Source is read-only');
                checkOperation(options); await this.save(projectId, grants);
            } catch (error) { await owner.dispose(); throw error; }
            this.sources.set(mount.mountId, Promise.resolve(owner));
            this.observations.set(mount.mountId, {checkedAt: Date.now(), lastSuccessAt: Date.now()}); this.setStatus(mount.mountId, 'online');
            await this.changed(projectId);
        }), connectionId);
    }
    /** Host-only assignment. Registers no new resources on Cells. */
    bindManagedProject(projectId: string, mounts: ProjectRemoteMount[], expected?: ManagedProjectAttachment | null): Promise<void> {
        return this.trackProject('cells.project.assign', projectId, () => this.serial(async () => {
            if (!this.managedCellsAccess) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
            const root = mounts.find(mount => mount.at === '/'), previous = this.list(projectId);
            if (!root || mounts.some(mount => mount.managed !== 'active' || mount.connectionId || !mount.serverProjectId))
                throw new FSError('EINVAL', 'A registered Cells project is required');
            if (expected !== undefined) {
                const current = this.managedAttachment(root.serverId!, root.serverProjectId!) ?? null;
                if (current?.state === 'revoked' || JSON.stringify(expected) !== JSON.stringify(current))
                    throw new FSError('ECONFLICT', 'Cells project access changed; reload the project list');
            }
            if (previous.some(mount => !(mount.managed || this.isUnmanagedCells(mount))
                || mount.serverId !== root.serverId || mount.serverProjectId !== root.serverProjectId))
                throw new FSError('ECONFLICT', 'Project already has a different file source');
            for (const mount of mounts) validateMount(mount);
            await this.managedCellsAccess.authorize(root);
            await this.rootValidator?.(projectId, root);
            if (sameManagedMounts(previous, mounts)) return;
            await this.changeManagedProject(projectId, mounts, previous);
        }));
    }
    revokeManagedProject(projectId: string): Promise<void> {
        return this.trackProject('cells.project.revoke', projectId, () => this.serial(async () => {
            const mounts = this.list(projectId);
            if (!mounts.length) {
                const entries = Object.entries(this.catalog.detached ?? {}).filter(([,policy]) => policy.projectId === projectId);
                if (!entries.length) throw new FSError('ENOENT', 'Managed Cells project not found');
                const detached = {...this.catalog.detached};
                for (const [key, policy] of entries) detached[key] = {...policy, state:'revoked'};
                await this.persist({...this.catalog, detached});
                return;
            }
            if (mounts.some(mount => !mount.managed)) throw new FSError('ENOENT', 'Managed Cells project not found');
            if (mounts.every(mount => mount.managed === 'revoked')) return;
            await this.changeManagedProject(projectId, mounts.map(({connectionId: _derived, ...mount}) => ({...mount, managed: 'revoked'})), mounts);
        }));
    }
    private async changeManagedProject(projectId: string, mounts: ProjectRemoteMount[], previous: ProjectRemoteMount[]) {
        await this.save(projectId, mounts);
        try {await this.changed(projectId);} finally {await this.evictMounts(previous);}
    }
    async discardManagedProject(projectId: string): Promise<void> {
        await this.serial(async () => {
            const previous = this.list(projectId);
            if (!previous.length || previous.some(mount => !mount.managed)) return;
            await this.changeManagedProject(projectId, [], previous);
        });
    }
    private async authorizeMount(mount: ProjectRemoteMount): Promise<void> {
        this.assertMountServer(mount);
        if (!mount.managed && mount.connectionId) {
            const saved = this.catalog.connections?.find(item => item.id === mount.connectionId);
            if (saved) this.assertConnectionEnabled(saved, 'cells.mount.open');
        }
        if (!mount.managed) return;
        const projectId = this.mountProject(mount.mountId);
        if (!this.managedCellsAccess || mount.managed !== 'active' || this.closed || !projectId
            || !this.catalog.projects[projectId].some(current => current.mountId === mount.mountId && current.managed === 'active'))
            throw new FSError('EACCES', 'Managed Cells project access revoked');
        await this.managedCellsAccess.authorize(mount);
    }
    private assertMountServer(mount: ProjectRemoteMount): void {
        const started = performance.now();
        if (!this.mountServerAllowed(mount)) this.denyAssignedVmm('cells.mount.workspace', {mountId: mount.mountId, connectionId: mount.connectionId}, started);
    }
    async projectHarness(projectId: string, options?: OperationOptions & {requireRegistered?: boolean}): Promise<HarnessClient> {
        return this.observeHarnessOpen(projectId, options, async () => {
            const client = await this.openProjectHarness(projectId, options);
            const connectionId = this.list(projectId).find(mount => mount.at === '/')!.connectionId!;
            return this.guardHarness(client, projectId, JSON.stringify(this.list(projectId)), connectionId);
        });
    }
    private async observeHarnessOpen<T>(projectId: string, options: OperationOptions | undefined, open: () => Promise<T>): Promise<T> {
        const started = Date.now(), operationId = randomUUID();
        try {
            const result = await open();
            if (this.clearIssue(projectId, 'harness-open')) {
                this.eventLog.record({module: 'cells', operation: 'project.harness', stage: 'harness-open', result: 'success', level: 'info', projectId, operationId, durationMs: Date.now() - started});
            }
            return result;
        }
        catch (error) {
            if (!cancelledByCaller(options)) {
                const changed = this.setIssue(projectId, this.recordFailure(error, {stage: 'harness-open', projectId, operationId, durationMs: Date.now() - started,
                    connectionId: this.list(projectId).find(mount => mount.at === '/')?.connectionId}));
                if (changed) this.statusChanged(projectId);
            }
            throw error;
        }
    }
    private async openProjectHarness(projectId: string, options?: OperationOptions & {requireRegistered?: boolean}): Promise<HarnessClient> {
        const {client, project, mount} = await this.openProjectBinding(projectId, options);
        try {
            const harness=client.harness(project,{readOnly:mount.access==='ro'}), close=harness.close.bind(harness);
            harness.close=async () => {try {await close();}finally{await client.close();}};
            return harness;
        } catch(error) {await client.close();throw error;}
    }
    private async openProjectBinding(projectId: string, options?: OperationOptions & {requireRegistered?: boolean}) {
        const mount=this.list(projectId).find(mount => mount.at==='/');
        if (!mount?.connectionId || !this.provider.projects) throw new FSError('ECAPABILITY','Project harness unavailable');
        if (options?.requireRegistered && (!mount.serverProjectId || !Number.isSafeInteger(mount.serverProjectRevision) || mount.serverProjectRevision! < 1 || !mount.authorization))
            throw new FSError('ECAPABILITY','Project harness requires an existing authorized registration');
        const fingerprint = JSON.stringify(this.list(projectId));
        const client=await this.projectClientFor(mount, options);
        try {
            const project=options?.requireRegistered || mount.serverProjectId ? await (client.readForHarness ?? client.read).call(client, mount.serverProjectId!, options)
                : await client.register({name:projectId,alias:mount.alias,path:mount.root.replace(/^\//,''),access:mount.access},options);
            this.assertProjectGrant(projectId, mount, project);
            if (options?.requireRegistered && (project.revision !== mount.serverProjectRevision
                || project.authorization?.principalId !== mount.authorization?.principalId
                || project.authorization?.anonymous !== mount.authorization?.anonymous
                || project.authorization?.revision !== mount.authorization?.revision))
                throw new FSError('ECONFLICT','Remote project revision or authorization changed; refresh its binding');
            if (this.closed || fingerprint !== JSON.stringify(this.list(projectId)))
                throw new FSError('ECONFLICT', 'Project authorization changed');
            return {client, project, mount, fingerprint, connectionId: mount.connectionId};
        } catch(error) {await client.close();throw error;}
    }
    private async projectClientFor(mount: ProjectRemoteMount, options?: OperationOptions): Promise<ProjectClient> {
        if (mount.managed) {
            if (!this.managedCellsAccess?.projects || !mount.harnessProfileIds?.length)
                throw new FSError('EACCES', 'No remote Harness profiles are assigned');
            await this.authorizeMount(mount);
            return this.managedCellsAccess.projects(mount, () => this.authorizeMount(mount));
        }
        if (!this.provider.projects || !mount.connectionId) throw new FSError('ECAPABILITY', 'Project binding unavailable');
        return this.provider.projects(await this.resolveConnection(mount.connectionId, options));
    }
    async executionSettings(projectId: string, options?: OperationOptions) {
        const root = this.list(projectId).find(m => m.at === '/');
        if (!root?.connectionId || !root.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Registered project required');
        const client = this.provider.projects(await this.resolveConnection(root.connectionId, options));
        try {
            const project = await client.read(root.serverProjectId, options); this.assertProjectGrant(projectId, root, project);
            if (!client.executionSettings) throw new FSError('ECAPABILITY', 'Execution settings unavailable');
            return {project, ...await client.executionSettings(project, options)};
        } finally { await client.close(); }
    }
    async setHarnessApprovals(projectId: string, settings: import('@nestos/cells-driver').HarnessApprovalSettings, options?: OperationOptions) {
        return this.trackProject('project.harness.approvals.configure', projectId, () => this.serial(async () => {
            this.assertCellsConfiguration('cells.harness.approvals.configure');
            const root = this.list(projectId).find(mount => mount.at === '/');
            if (!root?.connectionId || !root.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Registered project required');
            if (root.access !== 'rw') throw new FSError('EROFS', 'Project is read-only');
            const client = this.provider.projects(await this.resolveConnection(root.connectionId, options));
            try {
                const project = await client.read(root.serverProjectId, options);
                this.assertProjectGrant(projectId, root, project);
                if (!client.setHarnessApprovals) throw new FSError('ECAPABILITY', 'Harness approval defaults unavailable');
                return await client.setHarnessApprovals(project, settings, options);
            } finally { await client.close(); }
        }));
    }
    async setExecution(projectId: string, expected: RemoteProject, execution: import('@nestos/cells-driver').ProjectEnvironment, options?: OperationOptions): Promise<void> {
        await this.trackProject('project.execution.configure', projectId, () => this.serial(async () => {
            this.assertCellsConfiguration('cells.execution.configure');
            await this.beforeChange(projectId);
            const grants = this.list(projectId), root = grants.find(m => m.at === '/');
            if (!root?.connectionId || !root.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Registered project required');
            if (root.access !== 'rw') throw new FSError('EROFS', 'Project is read-only');
            const client = this.provider.projects(await this.resolveConnection(root.connectionId, options));
            try {
                this.assertProjectGrant(projectId, root, expected);
                if (!client.setExecution) throw new FSError('ECAPABILITY', 'Execution settings unavailable');
                const project = await client.setExecution(expected, execution, options);
                this.assertProjectGrant(projectId, root, project);
                await this.save(projectId, grants.map(m => ({...m, serverProjectRevision: project.revision, mountId: randomUUID()})));
                try { await this.changed(projectId); } finally { await this.evictMounts(grants); }
            } finally { await client.close(); }
        }));
    }
    async refreshProjectBinding(projectId: string, options?: OperationOptions): Promise<void> {
        const root = this.list(projectId).find(mount => mount.at === '/');
        if (!root?.connectionId) throw new FSError('ECAPABILITY', 'Registered project binding unavailable');
        await this.trackProject('project.binding.refresh', projectId, async () => {
            checkOperation(options);
            await this.remountProject(projectId, root.access, options);
            await this.checkConnections(projectId, options);
        }, root.connectionId);
    }
    async projectRemountOptions(projectId:string,options?:OperationOptions) {
        const root=this.list(projectId).find(m=>m.at==='/');
        if(!root?.connectionId||!root.serverProjectId||!this.provider.projects)throw new FSError('ECAPABILITY','Registered project required');
        const client=this.provider.projects(await this.resolveConnection(root.connectionId,options));
        try {
            if(!client.binding)throw new FSError('ECAPABILITY','Directory rebinding requires an updated Cells node');
            const [binding,available]=await Promise.all([client.binding(root.serverProjectId,options),client.roots(options)]);
            if(binding.id!==root.serverProjectId)throw new FSError('ECONFLICT','Remote project identity changed');
            return {alias:binding.alias,path:binding.path,roots:available.roots};
        } finally {await client.close();}
    }
    rebindProject(projectId:string,directory:{alias:string;path:string;access:'ro'|'rw'},options?:OperationOptions):Promise<void> {
        return this.trackProject('project.rebind',projectId,()=>this.serial(async()=>{
            this.assertCellsConfiguration('cells.project.rebind');
            const normalized=remoteProjectPath('/'+directory.alias+'/'+directory.path);
            directory={...directory,alias:normalized.alias,path:normalized.root.replace(/^\//,'')};
            if(!['ro','rw'].includes(directory.access))throw new FSError('EINVAL','Invalid project access');
            checkOperation(options);await this.beforeChange(projectId);
            const grants=this.list(projectId),root=grants.find(m=>m.at==='/');
            if(!root?.connectionId||!root.serverProjectId||!this.provider.projects)throw new FSError('ECAPABILITY','Registered project required');
            const duplicate=this.findRemoteProject(root.connectionId,'/'+directory.alias+'/'+directory.path);
            if(duplicate&&duplicate!==projectId)throw new FSError('EEXIST','Directory already belongs to another project');
            await this.rootValidator?.(projectId,{...root,alias:directory.alias,root:directory.path?'/'+directory.path:'/',access:directory.access});
            const client=this.provider.projects(await this.resolveConnection(root.connectionId,options));
            try {
                if(!client.binding||!client.remount)throw new FSError('ECAPABILITY','Directory rebinding requires an updated Cells node');
                const current=await client.binding(root.serverProjectId,options);
                if(current.id!==root.serverProjectId)throw new FSError('ECONFLICT','Remote project identity changed');
                const applied=await client.remount(current,directory.access,options,{alias:directory.alias,path:directory.path});
                if(applied.id!==root.serverProjectId||applied.alias!==directory.alias||applied.path!==directory.path||applied.access!==directory.access)
                    throw new FSError('ECONFLICT','Remote remount receipt does not match the requested directory');
                const next=this.reboundGrants(root,applied);
                checkOperation(options);await this.save(projectId,next);
                try{await this.changed(projectId);}finally{await this.evictMounts(grants);}
            }finally{await client.close();}
        }));
    }
    private reboundGrants(root:ProjectRemoteMount,project:RemoteProject):ProjectRemoteMount[] {
        const base={...root,serverProjectRevision:project.revision,authorization:project.authorization,capabilities:project.capabilities,
            fileBindingIdentity:fileBindingIdentity(project)};
        const declarations=[{alias:project.alias,path:project.path,access:project.access,at:'/workspace'},...project.mounts];
        return declarations.map(m=>{
            if(m.at!=='/workspace'&&!m.at.startsWith('/workspace/'))throw new FSError('EACCES','Remote mount outside project');
            const grant={...base,alias:m.alias,root:m.path?'/'+m.path:'/',access:m.access,at:m.at==='/workspace'?'/':m.at.slice('/workspace'.length),mountId:randomUUID()};
            validateMount(grant);return grant;
        });
    }
    remountProject(projectId: string, access: 'ro' | 'rw', options?: OperationOptions): Promise<void> {
        return this.trackProject('project.remount', projectId, () => this.serial(async () => {
            this.assertCellsConfiguration('cells.project.remount');
            if (!['ro', 'rw'].includes(access)) throw new FSError('EINVAL', 'Invalid project access');
            checkOperation(options); await this.beforeChange(projectId);
            const grants = this.list(projectId), root = grants.find(mount => mount.at === '/');
            if (!root?.connectionId || !root.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Project remount unavailable');
            const client = this.provider.projects(await this.resolveConnection(root.connectionId, options));
            try {
                let project = await client.read(root.serverProjectId, options);
                this.assertProjectGrant(projectId, root, project);
                if (access === 'rw' && !(await client.roots(options)).roots.some(item => item.alias === root.alias && item.access === 'rw'))
                    throw new FSError('EROFS', 'Server export is read-only');
                if (access === 'rw' && project.access !== 'rw') {
                    if (!client.remount) throw new FSError('ECAPABILITY', 'Server project remount unavailable');
                    project = await client.remount(project, access, options);
                    this.assertProjectGrant(projectId, root, project);
                    if (project.access !== access) throw new FSError('EACCES', 'Server project access unavailable');
                }
                checkOperation(options);
                const identity = fileBindingIdentity(project);
                const next = grants.map(mount => ({...mount, mountId: randomUUID(), serverProjectRevision: project.revision, fileBindingIdentity: identity,
                    authorization:project.authorization ?? mount.authorization,
                    capabilities:project.capabilities ? {...project.capabilities,fileWrite:project.capabilities.fileWrite && access==='rw'} : undefined,
                    access: access === 'ro' ? 'ro' as const : mount.at === '/' ? 'rw' as const
                        : project.mounts.find(item => item.at === '/workspace' + mount.at)!.access}));
                await this.save(projectId, next);
                try { await this.changed(projectId); }
                finally { await this.evictMounts(grants); }
            } finally { await client.close(); }
        }));
    }
    private async evictMounts(grants: readonly ProjectRemoteMount[]): Promise<void> {
        await Promise.all(grants.map(mount => this.evictMount(mount.mountId)));
    }
    private assertProjectGrant(projectId: string, mount: ProjectRemoteMount, project: RemoteProject): void {
            if (mount.serverProjectId && project.id !== mount.serverProjectId || project.alias!==mount.alias || project.path!==mount.root.replace(/^\//,'')) throw new FSError('ECONFLICT','Project directory changed');
            const expected=[{alias:project.alias,root:project.path ? '/'+project.path : '/',at:'/'},...project.mounts.map(m=>({alias:m.alias,root:m.path ? '/'+m.path : '/',at:m.at.slice('/workspace'.length)}))];
            const granted=this.list(projectId);
            if (expected.length!==granted.length || expected.some(m=>!granted.some(g=>g.alias===m.alias && g.root===m.root && g.at===m.at)) || mount.access==='rw' && project.mounts.some(m=>granted.find(g=>g.at===m.at.slice('/workspace'.length))?.access!==m.access)) throw new FSError('ECONFLICT','Server project mounts changed; refresh the project binding');
    }
    async resolvePath(projectId: string, path: string, options?: OperationOptions, operationId?: string): Promise<{path: string; specificity: number; kind: 'physical' | 'workspace' | 'project'}> {
        const mount = this.list(projectId).find(m => m.at === '/');
        if (!mount?.connectionId || !mount.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Project path resolution unavailable');
        const fingerprint = JSON.stringify(this.list(projectId));
        const connection = await this.resolveConnection(mount.connectionId, options);
        const client = this.provider.projects(connection);
        try {
            if (!client.resolvePath || !mount.serverProjectRevision) throw new FSError('ECAPABILITY', 'Server path resolution unavailable');
            const result = await client.resolvePath({id:mount.serverProjectId,revision:mount.serverProjectRevision}, path, options, operationId);
            this.assertProjectGrant(projectId, mount, result.project);
            if (this.closed || fingerprint !== JSON.stringify(this.list(projectId))) throw new FSError('ECONFLICT', 'Project authorization changed');
            return result;
        } finally { await client.close(); }
    }
    async searchFiles(projectId: string, query: import('@nestos/cells-driver').FileSearchQuery, options?: OperationOptions) {
        const mount = this.list(projectId).find(m => m.at === '/');
        if (!mount?.connectionId || !mount.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Project search unavailable');
        const fingerprint = JSON.stringify(this.list(projectId));
        const connection = await this.resolveConnection(mount.connectionId, options);
        const client = this.provider.projects(connection);
        try {
            const project = await client.read(mount.serverProjectId, options);
            if (!client.search) throw new FSError('ECAPABILITY', 'Server file search unavailable');
            if (project.revision !== mount.serverProjectRevision) throw new FSError('ECONFLICT', 'Project search revision changed');
            this.assertProjectGrant(projectId, mount, project);
            const result = await client.search(project, query, options);
            if (this.closed || fingerprint !== JSON.stringify(this.list(projectId))) throw new FSError('ECONFLICT', 'Project authorization changed');
            return result;
        } finally { await client.close(); }
    }
    async hourlyProjects() {
        return this.mountedProjectIds().flatMap(id => {
            const root = this.list(id).find(m => m.at === '/' && m.protocol !== 'webdav' && m.managed !== 'revoked');
            if (!root?.connectionId || !root.serverProjectId) return [];
            const node = this.connectionName(root.connectionId) ?? root.serverId ?? root.connectionId;
            return [{id, name: [node, root.root.split('/').filter(Boolean).pop() || root.alias].join(':')}];
        });
    }
    async projectHourlyUsage(projectId: string, fromMs: number, untilMs: number) {
        return readProjectHours(this, projectId, fromMs, untilMs);
    }
    async projectDraftProfiles(projectId: string, options?: OperationOptions) {
        const client = await this.projectHarness(projectId, options);
        try {
            const {profiles} = await client.profiles(options);
            return profiles.filter(profile => profile.projectRuntime && profile.capabilities.create)
                .map(({id, kind, capabilities}) => ({id, kind, capabilities}));
        } finally {await client.close();}
    }
    async projectModels(projectId: string, profileId: string, options?: OperationOptions): Promise<import('@nestos/cells-driver').HarnessModelCatalog> {
        const client = await this.projectHarness(projectId, options);
        const fingerprint = JSON.stringify(this.list(projectId));
        try {
            const descriptor = await client.profiles(options);
            const profile = descriptor.profiles.find(profile => (profile.id === profileId || profile.aliases?.includes(profileId)) && profile.projectRuntime && profile.capabilities.create);
            if (!profile) throw new FSError('ECAPABILITY', 'Project harness profile unavailable');
            if (!profile.capabilities.models || !client.models) return {models: []};
            const root = this.list(projectId).find(mount => mount.at === '/')!;
            return await this.guardHarness(client, projectId, fingerprint, root.connectionId!).models!(profile.id, undefined, options);
        } finally {await client.close();}
    }
    async nativeSessionRecovery(target: import('@nestos/app-contracts/services').NativeSessionRecoveryTarget, request?: import('@nestos/app-contracts/services').NativeSessionRecoveryRequest) {
        if (!this.provider.projects) throw new FSError('ECAPABILITY','Cells recovery unavailable');
        const root=this.list(target.projectId).find(m=>m.at==='/');
        if (!root?.connectionId || !root.serverProjectId) throw new FSError('EACCES','Session project is not mounted');
        const fingerprint=JSON.stringify(this.list(target.projectId));
        const client=await this.projectClientFor(root, {timeoutMs:10000});
        let harness: HarnessClient | undefined;
        try {
            const project=await client.read(root.serverProjectId,{timeoutMs:10000});
            if (project.revision!==root.serverProjectRevision || project.capabilities?.sessionControl===false) throw new FSError('EACCES','Session project authorization changed');
            harness=client.harness(project);const profiles=await harness.profiles({timeoutMs:10000});
            const profile=profiles.profiles.find(p=>p.id===target.profileId || p.aliases?.includes(target.profileId));
            if (!profile?.projectRuntime || !client.recoverSession) throw new FSError('ECAPABILITY','Cells recovery unavailable');
            const conversationId=await readConversationIdentity(this.store,target.projectId,{connectionId:root.connectionId,serverProjectId:root.serverProjectId,principalId:root.authorization?.principalId,profileId:profile.id,nativeSessionId:target.sessionId});
            const owner=remoteConversationKey(target.projectId,{connectionId:root.connectionId,serverProjectId:root.serverProjectId,principalId:root.authorization?.principalId,profileId:conversationId?profile.id:target.profileId},conversationId??target.sessionId);
            if (this.closed || fingerprint!==JSON.stringify(this.list(target.projectId))) throw new FSError('ECONFLICT','Session project authorization changed');
            return await client.recoverSession(project,{namespace:sha256HexSync(owner),profileId:profile.id,sessionId:target.sessionId,action:request?'recover':'inspect',...(request?{operationId:request.operationId,instructionId:request.instructionId,expectedRevision:request.expectedRevision}:{})},{timeoutMs:15000});
        } finally {await harness?.close();await client.close();}
    }
    async projectConversation(projectId: string, profileId: string, sessionId?: string, options?: OperationOptions, readOnly = false, draftId?: string, draftTitle?: string): Promise<ProjectConversationPort> {
        if (!sessionId) return this.createProjectConversation(projectId, profileId, sessionId, options, readOnly, draftId, draftTitle);
        const key = JSON.stringify([projectId, profileId, sessionId, readOnly, this.list(projectId)]);
        return this.conversations.acquire(key, () => this.createProjectConversation(projectId, profileId, sessionId, options, readOnly, draftId, draftTitle));
    }
    async recoverConversations(): Promise<void> {
        if (this.closed) return;
        this.conversationRecovery ??= new RemoteConversationRecoveryLoop(this.store, target => this.openRecoveredConversation(target), event => {
            this.eventLog.record({module: 'cells', operation: 'remote.queue.recover', operationId: event.operationId,
                stage: event.stage, result: event.result === 'success' ? 'success' : 'failure', level: event.result === 'success' ? 'info' : 'warn',
                projectId: event.projectId, sessionId: event.sessionId, code: event.code, durationMs: event.durationMs});
        });
        await this.conversationRecovery.recover();
    }
    private projectDraftStore(projectId: string): CellsProjectDraftStore {
        return new CellsProjectDraftStore(this.store, projectId, input => this.projectDraft(projectId, input));
    }
    async projectDraft(projectId: string, input: Parameters<NonNullable<ProjectClient['draft']>>[1]): ReturnType<NonNullable<ProjectClient['draft']>> {
        const root = this.list(projectId).find(mount => mount.at === '/');
        if (!root?.connectionId || !root.serverProjectId || !this.provider.projects) throw new FSError('ECAPABILITY', 'Cells project drafts are unavailable');
        const fingerprint = JSON.stringify(this.list(projectId));
        this.checkHarnessAccess(projectId, fingerprint, root.connectionId);
        const client = await this.projectClientFor(root, {timeoutMs: 10000});
        try {
            this.checkHarnessAccess(projectId, fingerprint, root.connectionId);
            const project = {id: root.serverProjectId, revision: root.serverProjectRevision!};
            if (!client.draft && input.action === 'resolve') return {conversationId: null};
            if (!client.draft) throw new FSError('ECAPABILITY', 'Cells project drafts are unavailable');
            return await client.draft(project, input);
        } finally {await client.close();}
    }
    async readConversationRecovery(projectId: string, target: import('./drafts/contracts').RemoteDraftTarget, conversationId: string) {
        const fingerprint = JSON.stringify(this.list(projectId));
        const checkAccess = () => {
            const root = this.list(projectId).find(mount => mount.at === '/');
            if (this.closed || fingerprint !== JSON.stringify(this.list(projectId)) || !root
                || root.connectionId !== target.connectionId || root.serverProjectId !== target.serverProjectId
                || root.authorization?.principalId !== target.principalId)
                throw new FSError('ECONFLICT', 'Remote draft authorization binding changed');
        };
        checkAccess();
        if (!this.provider.projects) throw new FSError('ECAPABILITY', 'Remote draft recovery is unavailable');
        const mount = this.list(projectId).find(item => item.at === '/')!;
        const client = await this.projectClientFor(mount, {timeoutMs: 10000});
        try {
            const project = await client.read(target.serverProjectId, {timeoutMs: 10000});
            if (project.revision !== this.list(projectId).find(mount => mount.at === '/')!.serverProjectRevision)
                throw new FSError('ECONFLICT', 'Remote draft project revision changed');
            const owner = remoteConversationKey(projectId, target, conversationId);
            const receipt = await new RemoteConversationStore(this.store, owner, remoteClientState(client, project, owner, checkAccess, target.profileId)).load();
            return {sessionId: receipt?.sessionId, submittedTurnId: receipt?.submittedTurnId, pending: !!receipt?.pending};
        } finally {await client.close();}
    }
    private async openRecoveredConversation(target: RemoteConversationRecoveryTarget): Promise<ProjectConversationPort> {
        const root = this.list(target.projectId).find(mount => mount.at === '/');
        if (!root || root.connectionId !== target.connectionId || root.serverProjectId !== target.serverProjectId
            || root.authorization?.principalId !== target.principalId)
            throw new FSError('ECONFLICT', 'Remote queue authorization binding changed');
        const identity = (await this.projectDraft(target.projectId, {action: 'resolve', profileId: target.profileId, sessionId: target.sessionId})).conversationId
            ?? await readConversationIdentity(this.store, target.projectId, {connectionId: target.connectionId,
                serverProjectId: target.serverProjectId, principalId: target.principalId, profileId: target.profileId, nativeSessionId: target.sessionId});
        if ((identity ?? target.sessionId) !== target.conversationId)
            throw new FSError('ECONFLICT', 'Remote queue conversation identity changed');
        return this.projectConversation(target.projectId, target.profileId, target.sessionId, {timeoutMs: 10000});
    }
    private async createProjectConversation(projectId: string, profileId: string, sessionId?: string, options?: OperationOptions, readOnly = false, draftId?: string, draftTitle?: string): Promise<ProjectConversationPort> {
        if (draftId !== undefined && !/^[a-zA-Z0-9_-]+$/.test(draftId)) throw new FSError('EINVAL', 'Invalid draft identity');
        if (!this.provider.conversation) throw new FSError('ECAPABILITY', 'Conversation adapter unavailable');
        const {client: stateClient, project: stateProject, mount: root, fingerprint, connectionId} =
            await this.observeHarnessOpen(projectId, options, () => this.openProjectBinding(projectId, options));
        let client: HarnessClient | undefined;
        try {
            if(stateProject.revision!==root.serverProjectRevision)throw new FSError('ECONFLICT','Remote harness state binding changed');
            client = this.guardHarness(stateClient.harness(stateProject, {readOnly:root.access==='ro'}), projectId, fingerprint, connectionId);
            const descriptor = await client.profiles(options);
            const profile = descriptor.profiles.find(p => (p.id === profileId || p.aliases?.includes(profileId)) && p.projectRuntime);
            if (!profile || !sessionId && draftId && !profile.capabilities.create) throw new FSError('ECAPABILITY', 'Project harness profile unavailable');
            const cellsIdentity = sessionId ? (await stateClient.draft?.(stateProject, {action: 'resolve', profileId: profile.id, sessionId}, options))?.conversationId : undefined;
            this.checkHarnessAccess(projectId, fingerprint, connectionId);
            const conversationId = cellsIdentity ?? (sessionId ? await readConversationIdentity(this.store, projectId, {
                connectionId: root.connectionId!, serverProjectId: root.serverProjectId!, principalId: root.authorization?.principalId,
                profileId: profile.id, nativeSessionId: sessionId}) : draftId ?? randomUUID());
            const target = {connectionId: root.connectionId!, serverProjectId: root.serverProjectId!,
                ...(root.authorization ? {principalId: root.authorization.principalId} : {}), profileId: conversationId ? profile.id : profileId};
            const prepareSubmission = draftId ? async () => {
                const drafts = this.projectDraftStore(projectId);
                const record = await drafts.load();
                if (record.id !== draftId) throw new FSError('ECONFLICT', 'Cells draft identity changed');
                await drafts.begin(draftTitle ?? '', target);
            } : undefined;
            const checkAccess = () => {
                if (this.closed || fingerprint !== JSON.stringify(this.list(projectId))) throw new FSError('ECONFLICT', 'Project authorization changed');
            };
            const owner=remoteConversationKey(projectId,target,conversationId??sessionId!);
            const writable=(profile.projectCapabilities?.sessionControl??root.access==='rw')&&!readOnly;
            const stateNamespace = !sessionId || cellsIdentity ? JSON.stringify(['conversation', conversationId, profile.id]) : owner;
            const remoteState=remoteClientState(stateClient,stateProject,stateNamespace,checkAccess,profile.id,writable);
            const bindIdentity = !sessionId && conversationId ? (nativeSessionId: string) => bindConversationIdentity(this.store, projectId,
                {...target, nativeSessionId}, conversationId) : undefined;
            const recovery = new RemoteConversationStore(this.store,owner,remoteState,bindIdentity);
            const firstInput = draftId ? remoteFirstInput(draftId, profile.id, input => {
                if (!stateClient.draft) throw new FSError('ECAPABILITY', 'Cells first-input submission is unavailable');
                return stateClient.draft(stateProject, input);
            }, checkAccess) : undefined;
            const conversation = await this.provider.conversation(sessionId ? client : draftHarness(client, recovery), profile, profile.workspaces[0].id, sessionId, writable,
                remoteConversationJournal(recovery, descriptor.epoch, false, checkAccess, writable ? sessionId : undefined, prepareSubmission, firstInput));
            const composer = new ConversationComposerStore(remoteState,!readOnly,checkAccess,{fs:this.store,projectId,owner});
            const observed = observeConversation(sessionId ? conversation : draftConversation(conversation, recovery, draftTitle), this.estimateUsage, conversationId,
                () => { void this.sessionStatus.refresh(projectId); });
            return withConversationComposer(observed,composer,()=>stateClient.close());
        } catch (error) {await Promise.allSettled([client?.close(), stateClient.close()]); throw error;}
    }
    private guardHarness(client: HarnessClient, projectId: string, fingerprint: string, connectionId: string): HarnessClient {
        if (this.guardedClients.has(client)) return client;
        const guarded = new Proxy(client, {get: (target, key) => {
            const value = Reflect.get(target, key);
            if (key === 'close' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
            if (key === 'subscribe' || key === 'subscribeChannel' || key === 'subscribeDirectory' || key === 'subscribeDirectoryPath' || key === 'directorySnapshot') return (...args: unknown[]) => {
                this.checkHarnessAccess(projectId, fingerprint, connectionId); return value.apply(target, args);
            };
            return (...args: unknown[]) => this.callHarness(() => value.apply(target, args), String(key), args, projectId, fingerprint, connectionId);
        }});
        this.guardedClients.add(guarded); return guarded;
    }
    private checkHarnessAccess(projectId: string, fingerprint: string, connectionId: string): void {
        if (this.closed || fingerprint !== JSON.stringify(this.list(projectId))) throw new FSError('ECONFLICT', 'Project authorization changed');
        this.connection(connectionId);
    }
    private async callHarness(run: () => Promise<unknown>, method: string, args: unknown[], projectId: string, fingerprint: string, connectionId: string): Promise<unknown> {
        const started = Date.now(), operationId = randomUUID(), profileId = typeof args[0] === 'string' ? args[0] : undefined;
        try {
            this.checkHarnessAccess(projectId, fingerprint, connectionId);
            const result = await run(); this.clearIssue(projectId, `harness.${method}`, profileId); return result;
        } catch (error) {
            const failure = this.recordFailure(error, {stage: `harness.${method}`, projectId, connectionId, profileId, operationId, durationMs: Date.now() - started,
                ...(['resume', 'turn', 'steer', 'rename', 'read', 'inspect'].includes(method) && typeof args[1] === 'string' ? {sessionId: args[1]} : {})});
            if (['profiles', 'list', 'sessions'].includes(method)) {
                if (this.setIssue(projectId, failure)) this.statusChanged(projectId);
            }
            throw error;
        }
    }
    private setIssue(projectId: string, failure: DiagnosticEvent): boolean {
        if (!this.projectIssues.has(projectId)) this.projectIssues.set(projectId, new Map());
        const issues = this.projectIssues.get(projectId)!, key = `${failure.stage}:${failure.profileId ?? ''}`;
        const previous = issues.get(key); issues.set(key, failure);
        return !previous || JSON.stringify([previous.code, previous.reason, previous.causeCodes]) !== JSON.stringify([failure.code, failure.reason, failure.causeCodes]);
    }
    private clearIssue(projectId: string, stage: string, profileId?: string): boolean {
        const key = `${stage}:${profileId ?? ''}`, issues = this.projectIssues.get(projectId), previous = issues?.get(key);
        if (!previous || !issues?.delete(key)) return false;
        this.eventLog.record({module: 'cells', operation: 'remote.operation.recovered', stage, projectId, profileId,
            connectionId: previous.connectionId, result: 'success', level: 'info'});
        this.statusChanged(projectId); return true;
    }
    projectOffline(projectId: string): boolean { return this.list(projectId).some(mount => this.status(mount.mountId) === 'offline'); }
    /** A project whose mounts shadow each other or lost a source; it stays usable and reports why. */
    degraded(projectId: string): boolean { return (this.diagnostics.get(projectId)?.length ?? 0) > 0; }
    status(mountId: string): RemoteConnectionStatus { return this.states.get(mountId) ?? 'unknown'; }
    connectionStatus(id: string): RemoteConnectionStatus { return this.connectionStates.get(id) ?? 'unknown'; }
    /** Read-only precheck for destructive callers: fails while any affected Session is busy. */
    async assertUnmountable(projectId: string): Promise<void> {
        this.assertLocalProjectRemoval(this.list(projectId));
        await this.beforeChange(projectId);
    }
    private assertLocalProjectRemoval(mounts: readonly ProjectRemoteMount[]): void {
        if (this.managedCellsAccess && mounts.some(mount => mount.at === '/') && mounts.every(mount => !!mount.managed)) return;
        this.assertProjectRemoval(mounts);
    }
    private assertProjectRemoval(mounts: readonly ProjectRemoteMount[]): void {
        if (mounts.some(mount => mount.protocol !== 'webdav')) this.assertCellsConfiguration('cells.project.remove');
    }
    onChange(listener: (change?:ProjectRemoteMountChange) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    async checkConnections(projectId: string, options?: OperationOptions): Promise<void> {
        if (this.closed) return;
        const scope = operationScope({timeoutMs: 3000, ...options});
        try {
            await this.inspectProjectAccess(projectId, scope.options);
            await Promise.all(this.list(projectId).map(mount => this.probe(mount, scope.options)));
            const root = this.list(projectId).find(mount => mount.at === '/');
            if (root?.serverProjectId && !this.projectOffline(projectId)) {
                try {const client = await this.projectHarness(projectId, scope.options); await client.close();}
                catch { /* The harness boundary records and publishes its own failure. */ }
            }
        } finally {scope.dispose();}
    }
    private probe(mount: ProjectRemoteMount, options?: OperationOptions): Promise<void> {
        const pending = this.probes.get(mount.mountId); if (pending) return pending;
        const previous = this.status(mount.mountId), scope = operationScope({timeoutMs: 3000, ...options});
        this.setStatus(mount.mountId, 'checking');
        const work = this.probeMount(mount, scope.options, previous, options).finally(() => {scope.dispose(); this.probes.delete(mount.mountId);});
        this.probes.set(mount.mountId, work); return work;
    }
    private async probeMount(mount: ProjectRemoteMount, scoped: OperationOptions, previous: RemoteConnectionStatus, parent?: OperationOptions): Promise<void> {
        const started = Date.now(), context = {operationId: randomUUID(), projectId: this.mountProject(mount.mountId),
            stage: 'root-probe', mountId: mount.mountId, connectionId: mount.connectionId};
        try {
            checkOperation(scoped);
            const proof = this.authorizationInspections.get(mount.mountId);
            if (proof?.fingerprint === JSON.stringify(this.list(context.projectId ?? ''))
                && (proof.value.exportAccess === 'none' || proof.value.projectAccess === 'denied'))
                throw new FSError('EACCES', 'Remote project access denied');
            if (mount.connectionId) await this.resolveConnection(mount.connectionId, scoped);
            checkOperation(scoped);
            const source = await this.resolve(mount, scoped);
            if ((await source.fs.driver.getNode(mount.root, scoped))?.type !== 'directory') throw new FSError('ENOTDIR', 'Remote root unavailable');
            checkOperation(scoped);
            this.observations.set(mount.mountId, {checkedAt: Date.now(), lastSuccessAt: Date.now()});
            this.eventLog.record({...context, module: 'cells', operation: 'project.connection', result: 'success', level: 'info', durationMs: Date.now() - started});
            this.setStatus(mount.mountId, 'online');
        } catch (error) {
            if (cancelledByCaller(parent)) {this.setStatus(mount.mountId, previous); return;}
            const current = mount.connectionId ? this.connections().find(item => item.id === mount.connectionId) : undefined;
            if (!mount.managed && current && !this.isMountAuthorizationOutdated(mount, current)) await this.detectAuthorizationChange(error, current, scoped);
            const failure = this.recordFailure(error, {...context, durationMs: Date.now() - started}, scoped.signal?.aborted ? 'timeout' : undefined);
            this.observations.set(mount.mountId, {...this.observations.get(mount.mountId), checkedAt: Date.now(), failure});
            // The remote file gate can reject reads during execution while the connection stays usable.
            this.setStatus(mount.mountId, failure.reason === 'busy' ? 'online' : 'offline');
        }
    }
    async authorizeDreamSource(projectId: string, connectionId: string, capability: DreamReadCapability, options?: OperationOptions) {
        const started = Date.now(), operationId = randomUUID(), fingerprint = JSON.stringify(this.list(projectId));
        const root = this.list(projectId).find(mount => mount.at === '/');
        try {
            if (!root || root.connectionId !== connectionId) throw new Error('DREAM_BINDING_UNVERIFIED');
            const connection = await this.resolveConnection(connectionId, options);
            const proof = await verifyDreamAuthorization(this.provider, connection, root, capability, options);
            checkOperation(options);
            if (this.closed || fingerprint !== JSON.stringify(this.list(projectId))) throw new Error('DREAM_BINDING_CHANGED');
            this.eventLog.record({module: 'cells', operation: 'dream.authorize', projectId, connectionId, operationId,
                stage: 'authorization', result: 'success', level: 'info', durationMs: Date.now() - started});
            return proof;
        } catch (error) {
            const code = error instanceof Error && /^DREAM_[A-Z_]+$/.test(error.message) ? error.message : 'DREAM_AUTHORIZATION_UNAVAILABLE';
            this.eventLog.record({module: 'cells', operation: 'dream.authorize', projectId, connectionId, operationId,
                stage: 'authorization', result: 'failure', level: 'error', code, durationMs: Date.now() - started});
            throw new Error(code);
        }
    }
    async inspectProjectAccess(projectId: string, options?: OperationOptions): Promise<void> {
        const root = this.list(projectId).find(mount => mount.at === '/');
        if (root?.managed || !root?.connectionId || !this.provider.projects) return;
        const started = Date.now(), operationId = randomUUID(), fingerprint = JSON.stringify(this.list(projectId));
        try {
            const connection = await this.resolveConnection(root.connectionId, options);
            const previous = this.authorizationInspections.get(root.mountId);
            let identity = previous?.fingerprint === fingerprint ? previous.fileBindingIdentity : undefined;
            const value = await inspectAuthorization(this.provider, connection, root, options, project => {
                if (project.id === root.serverProjectId && project.revision === root.serverProjectRevision
                    && sameFileAuthorization(root.authorization, project.authorization)) identity = fileBindingIdentity(project);
            });
            checkOperation(options);
            if (fingerprint !== JSON.stringify(this.list(projectId))) throw new FSError('ECONFLICT', 'Project binding changed during authorization inspection');
            this.authorizationInspections.set(root.mountId, {fingerprint, value, fileBindingIdentity: identity});
            if (value.exportAccess === 'none' || value.projectAccess === 'denied') this.setStatus(root.mountId, 'offline');
            if (value.reason !== 'unverified') this.eventLog.record({module: 'cells', operation: 'project.authorization', projectId, connectionId: root.connectionId,
                mountId: root.mountId, stage: 'authorization-inspect', operationId, result: value.code ? 'failure' : 'success', level: value.code ? 'error' : 'info',
                code: value.code, causeCodes: value.causeCodes, reason: value.reason, durationMs: Date.now() - started});
            this.statusChanged(projectId);
        } catch (error) {
            if (!cancelledByCaller(options)) this.recordFailure(error, {stage: 'authorization-inspect', projectId, connectionId: root.connectionId, operationId, durationMs: Date.now() - started});
        }
    }
    async projectStatus(projectId: string): Promise<RemoteProjectStatus> {
        const definitions = this.list(projectId), fingerprint = JSON.stringify(definitions);
        const mounts = definitions.map(mount => {
            const connection = this.connections().find(connection => connection.id === mount.connectionId), proof = this.authorizationInspections.get(mount.mountId);
            const authorization = proof?.fingerprint === fingerprint ? proof.value : undefined;
            const principalId = authorization?.principalId ?? connection?.authorization?.principalId;
            const revision = authorization?.authorizationRevision ?? connection?.authorization?.revision;
            return {mountId: mount.mountId, connectionId: mount.connectionId, connectionName: connection?.name, alias: mount.alias, root: mount.root,
                access: mount.access, serverId: mount.serverId, serverProjectId: mount.serverProjectId, boundProjectRevision: mount.serverProjectRevision,
                boundPrincipalId: mount.authorization?.principalId, principalId, boundAuthorizationRevision: mount.authorization?.revision, authorizationRevision: revision,
                authorizationChanged: !!mount.authorization && (mount.authorization.principalId !== principalId || mount.authorization.revision !== revision), authorization: authorization ? structuredClone(authorization) : undefined,
                status: this.status(mount.mountId), ...structuredClone(this.observations.get(mount.mountId))};
        });
        const issues = [...(this.projectIssues.get(projectId)?.values() ?? [])].sort((a, b) => b.timestamp - a.timestamp), issue = issues[0];
        const filesBusy = mounts.some(mount => mount.failure?.reason === 'busy');
        const status = mounts.some(mount => mount.status === 'offline') ? 'offline' : issue || filesBusy ? 'degraded' : mounts.some(mount => mount.status === 'checking') ? 'checking'
            : mounts.length && mounts.every(mount => mount.status === 'online') ? 'online' : 'unknown';
        const times = [...mounts.flatMap(mount => mount.checkedAt ? [mount.checkedAt] : []), ...issues.map(issue => issue.timestamp)];
        const problem: RemoteProjectStatus['problem'] = mounts.some(mount => mount.authorization?.exportAccess === 'none' || mount.authorization?.projectAccess === 'denied')
            ? 'authorization-denied' : mounts.some(mount => mount.authorizationChanged
                || mount.failure?.causeCodes?.some(code => code.startsWith('PROJECT_FILE_BINDING_'))) ? 'binding-outdated' : status === 'offline' ? 'connection-failed'
                : filesBusy ? 'files-busy' : issue ? 'native-unavailable' : undefined;
        return {projectId, status, problem, ...(issue ? {issue: structuredClone(issue), issues: structuredClone(issues)} : {}), ...(times.length ? {checkedAt: Math.max(...times)} : {}), mounts};
    }
    private async trackProject<T>(operation: string, projectId: string, run: () => Promise<T>, connectionId?: string): Promise<T> {
        const operationId = randomUUID(), started = Date.now();
        const context = {module: 'cells' as const, operation, projectId, connectionId, operationId, stage: 'commit'};
        this.eventLog.record({...context, result: 'started', level: 'info'});
        try {
            const value = await run();
            this.eventLog.record({...context, result: 'success', level: 'info', durationMs: Date.now() - started}); return value;
        } catch (error) {
            this.recordFailure(error, {...context, durationMs: Date.now() - started}); throw error;
        }
    }
    private mountProject(mountId: string): string | undefined {
        return Object.keys(this.catalog.projects).find(id => this.catalog.projects[id].some(mount => mount.mountId === mountId));
    }
    private recordFailure(error: unknown, context: {stage: string; operation?: string; projectId?: string; connectionId?: string; mountId?: string;
        operationId?: string; durationMs?: number; profileId?: string; sessionId?: string}, reason?: string): DiagnosticEvent {
        reportRemoteFailure(error, context);
        return this.eventLog.record({module: 'cells', operation: 'remote.operation', result: 'failure', level: 'error',
            ...diagnosticFailure(error), ...(error instanceof RemoteConnectionUnavailableError ? {reason: error.diagnostic.reason} : {}), ...context, ...(reason ? {reason, code: 'ETIMEDOUT'} : {})});
    }
    private setStatus(id: string, status: RemoteConnectionStatus) {
        if (this.status(id) === status || this.closed) return;
        this.states.set(id, status); this.statusChanged(this.mountProject(id));
    }
    private setConnectionStatus(id: string, status: RemoteConnectionStatus) {
        if (this.connectionStatus(id) === status || this.closed) return;
        this.connectionStates.set(id, status); this.statusChanged();
    }
    private statusChanged(projectId?:string):void {for(const listener of this.listeners)listener({kind:'status',...(projectId?{projectId}:{})});}
    add(projectId: string, input: Omit<ProjectRemoteMount, 'mountId' | 'credentialRef' | 'access'> & { access?: 'ro' | 'rw' },
        secret: string, base: IFileSystem, options?: OperationOptions): Promise<void> {
        return this.serial(async () => {
            checkOperation(options);
            if (input?.managed !== undefined || input?.managedIdentity !== undefined || this.list(projectId).some(mount => mount.managed)) throw new FSError('EACCES', 'Only the host may assign Cells projects');
            const connection = input.connectionId ? this.workspaceConnection(input.connectionId) : undefined;
            if ((connection ? connection.protocol : input.protocol) !== 'webdav') this.assertCellsConfiguration('cells.mount.add');
            await this.beforeChange(projectId);
            const id = randomUUID();
            const mount: ProjectRemoteMount = { ...input, ...(connection ? {endpoint:connection.endpoint,protocol:connection.protocol,username:connection.username,anonymous:connection.anonymous,authorization:connection.authorization} : {}), mountId: id, credentialRef: connection?.credentialRef ?? id, access: input.access ?? 'ro' };
            if (mount.protocol === 'webdav' && mount.at === '/') throw new FSError('EINVAL', 'WebDAV requires an explicit directory mount point');
            validateMount(mount);
            this.assertMountServer(mount);
            if (mount.at === '/') await this.rootValidator?.(projectId, mount);
            if (this.list(projectId).some(item => item.at === mount.at) || await base.driver.exists(mount.at, options)) throw new FSError('EEXIST', 'MOUNT_POINT_CONFLICT');
            const restore = connection ? undefined : this.provider.setCredential(id, secret);
            let owner: FileSystemSourceOwner;
            try { owner = await this.provider.open(mount, options); }
            catch (error) { restore?.(); throw error; }
            try {
                if (mount.access === 'rw' && (await owner.fs.capabilitiesAt(mount.root, options)).readonly) throw new FSError('EROFS', 'Source is read-only');
                if ((await owner.fs.driver.getNode(mount.root, options))?.type !== 'directory') throw new FSError('ENOTDIR', 'Remote mount root must be a directory');
                checkOperation(options);
                await this.save(projectId, [...this.list(projectId), mount]);
                this.sources.set(id, Promise.resolve(owner));
                this.setStatus(id, 'online');
            } catch (error) { restore?.(); await owner.dispose(); throw error; }
            await this.changed(projectId);
        });
    }
    remove(projectId: string, mountId: string): Promise<void> {
        return this.serial(async () => {
            const mounts = this.list(projectId);
            if (mounts.some(mount => mount.mountId === mountId && mount.protocol !== 'webdav'))
                this.assertCellsConfiguration('cells.mount.remove');
            await this.beforeChange(projectId);
            await this.save(projectId, mounts.filter(item => item.mountId !== mountId));
            await this.changed(projectId);
            await this.evictMount(mountId);
        });
    }
    reconnect(projectId: string, mountId: string, secret: string, options?: OperationOptions): Promise<void> {
        return this.serial(async () => {
            const mount = this.list(projectId).find(item => item.mountId === mountId);
            if (!mount) throw new FSError('ENOENT', 'Remote mount not found');
            if (mount.protocol !== 'webdav') this.assertCellsConfiguration('cells.mount.reconnect');
            await this.beforeChange(projectId);
            const restore = secret ? this.provider.setCredential(mount.credentialRef, secret) : undefined;
            let next: FileSystemSourceOwner;
            try { next = await this.openMountSource(mount, projectId, options); }
            catch (error) { restore?.(); throw error; }
            const old = this.sources.get(mountId);
            try {
                if ((await next.fs.driver.getNode(mount.root, options))?.type !== 'directory') throw new FSError('ENOTDIR', 'Remote mount root unavailable');
                checkOperation(options);
            } catch (error) { restore?.(); await next.dispose(); throw error; }
            this.sources.set(mountId, Promise.resolve(next));
            this.setStatus(mountId, 'online');
            // The replaced source is released even when view invalidation fails, or repeated
            // reconnects would leak a live remote connection each time.
            try { await this.changed(projectId); } finally { await (await old?.catch(() => undefined))?.dispose(); }
        });
    }
    async compose(projectId: string, input: FileSystemSourceOwner | (() => Promise<FileSystemSourceOwner>)): Promise<FileSystemSourceOwner> {
        if (!this.projectVisible(projectId)) throw new FSError('EACCES', 'Project access requires the account assigned to this Cells node');
        const revision = this.catalog.revision;
        const definitions = this.list(projectId), remoteRoot = definitions.some(mount => mount.at === '/');
        const root = definitions.find(mount => mount.at === '/');
        if (root && this.isUnmanagedCells(root)) this.denyUnmanagedCells('cells.workspace.open', {projectId, mountId: root.mountId});
        if (root?.managed) await this.authorizeMount(root);
        const base = typeof input === 'function' ? remoteRoot ? undefined : await input() : input;
        if (!definitions.length) return base!;
        const mounts: FileSystemMount[] = remoteRoot ? [] : [{ mountId: 'primary', at: '/', fs: base!.fs, access: 'rw' }];
        const diagnostics: string[] = [];
        try {
            for (const mount of definitions) {
                if (base && mount.at !== '/' && await base.fs.driver.exists(mount.at)) diagnostics.push(`MOUNT_SHADOW_CONFLICT:${mount.at}`);
                await this.recheckOfflineMount(mount);
                const source = await (this.status(mount.mountId) === 'offline' ? Promise.reject(new FSError('EIO', 'Source unavailable')) : this.resolve(mount))
                    .catch(error => {
                        const failure = this.observations.get(mount.mountId)?.failure
                            ?? this.recordFailure(error, {stage: 'source-open', projectId, mountId: mount.mountId, connectionId: mount.connectionId});
                        this.observations.set(mount.mountId, {...this.observations.get(mount.mountId), checkedAt: Date.now(), failure});
                        this.setStatus(mount.mountId, 'offline'); diagnostics.push(`SOURCE_UNAVAILABLE:${mount.at}`); return this.unavailable(mount.mountId); });
                mounts.push({ ...mount, fs: this.statusView(mount, source.fs), root: mount.root });
            }
            if (this.closed || revision !== this.catalog.revision) throw new FSError('EBUSY', 'Project mounts changed while opening');
            this.diagnostics.set(projectId, diagnostics);
            const fs = createFileSystemView({ viewId: `project:${projectId}`, revision: this.catalog.revision, mounts });
            let closing: Promise<void> | undefined;
            const owner = { fs, dispose: () => closing ??= (async () => {
                this.views.get(projectId)?.delete(owner); await fs.dispose(); await base?.dispose();
            })() };
            if (!this.views.has(projectId)) this.views.set(projectId, new Set());
            this.views.get(projectId)!.add(owner); return owner;
        } catch (error) { await base?.dispose(); throw error; }
    }
    async dispose(): Promise<void> {
        this.draftChecks.clear();
        await this.authorizationRefreshes.dispose();
        await this.conversationRecovery?.close();
        await this.conversations.dispose();
        await this.sessionStatus.dispose();
        this.closed = true; await this.tail.catch(() => {});
        await Promise.allSettled(this.probes.values());
        await Promise.all([...this.views.values()].flatMap(views => [...views].map(owner => owner.dispose())));
        await Promise.all([...this.sources.values(), ...this.missing.values()].map(async value => (await value.catch(() => undefined))?.dispose()));
        this.sources.clear(); this.missing.clear(); this.observations.clear(); this.authorizationInspections.clear();
        this.projectIssues.clear(); this.diagnostics.clear();
        this.listeners.clear(); this.states.clear(); this.connectionStates.clear(); await this.provider.dispose();
    }
    private async changed(projectId: string) {
        await Promise.all([...(this.views.get(projectId) ?? [])].map(owner => owner.dispose()));
        await this.afterChange(projectId);
        for (const listener of this.listeners) listener();
    }
    private statusView(mount: ProjectRemoteMount, fallback: IFileSystem): IFileSystem {
        const current = async () => (await this.sources.get(mount.mountId))?.fs ?? fallback;
        const driver = new Proxy(fallback.driver, { get: (_target, key) => {
            if (typeof key !== 'string' || typeof (fallback.driver as any)[key] !== 'function') return (fallback.driver as any)[key];
            if (key === 'on' || key === 'onAny') return (fallback.driver as any)[key].bind(fallback.driver);
            return async (...args: any[]) => {
                await this.authorizeMount(mount);
                await this.recheckOfflineMount(mount);
                if (this.status(mount.mountId) === 'offline') {
                    const path = typeof args[0] === 'string' ? normalizeVirtualPath(args[0]) : '';
                    const ancestor = path === '/' || path === mount.root || mount.root.startsWith(path + '/');
                    if (ancestor && ['getNode', 'getNodeType', 'exists'].includes(key)) {
                        if (key === 'exists') return true;
                        return { type: 'directory', path, parentPath: path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/',
                            name: path.split('/').pop() ?? '', version: 0, createdAt: 0, modifiedAt: 0, tags: [], metadata: { unavailable: true } };
                    }
                    const failure = this.observations.get(mount.mountId)?.failure;
                    const code = failure?.reason === 'timeout' ? 'ETIMEDOUT' : ['authentication', 'authorization-changed'].includes(failure?.reason ?? '') ? 'EACCES' : 'EIO';
                    throw new FSError(code, 'Remote source unavailable', undefined, undefined, failure ? Object.assign(new Error('Remote diagnostic'), {code: failure.code}) : undefined);
                }
                try { const fs = await current(); return await (fs.driver as any)[key](...args); }
                catch (error) {
                    const failure = this.recordFailure(error, {stage: `files.${key}`, projectId: this.mountProject(mount.mountId), mountId: mount.mountId, connectionId: mount.connectionId});
                    this.observations.set(mount.mountId, {...this.observations.get(mount.mountId), checkedAt: Date.now(), failure});
                    if (['network', 'timeout', 'authorization-changed'].includes(failure.reason ?? '')) this.setStatus(mount.mountId, 'offline');
                    let cause = error;
                    for (let depth = 0; depth < 16 && cause instanceof FSError; depth++, cause = cause.cause) {
                        if (cause.operation === 'connect') { this.setStatus(mount.mountId, 'offline'); break; }
                    }
                    throw error;
                }
            };
        } });
        return new Proxy(fallback, { get: (target, key) => {
            if (key === 'driver') return driver;
            if (key === 'capabilitiesAt') return async (path: string, options?: OperationOptions) => {
                await this.authorizeMount(mount);
                const caps = await (await current()).capabilitiesAt(path, options);
                return { ...caps, readonly: this.status(mount.mountId) === 'offline' || caps.readonly };
            };
            const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
        } });
    }
    /** A past failed read is an observation, not a permanent revocation of this grant. */
    private async recheckOfflineMount(mount: ProjectRemoteMount): Promise<void> {
        if (this.isUnmanagedCells(mount)) return;
        const pending = this.probes.get(mount.mountId);
        if (pending) {await pending; return;}
        if (this.closed || this.status(mount.mountId) !== 'offline') return;
        const checkedAt = this.observations.get(mount.mountId)?.checkedAt ?? 0;
        if (Date.now() - checkedAt < 3000) return;
        await this.probe(mount);
    }
    private hasMount(mountId: string): boolean {
        return !this.closed && Boolean(this.mountProject(mountId));
    }
    private async openMountSource(mount: ProjectRemoteMount, projectId: string, options?: OperationOptions) {
        if (this.isUnmanagedCells(mount)) this.denyUnmanagedCells('cells.mount.open', {projectId, mountId: mount.mountId});
        await this.authorizeMount(mount);
        if (mount.managed) {
            return this.managedCellsAccess!.open(mount, () => this.authorizeMount(mount), options);
        }
        if (!mount.serverProjectId || !mount.connectionId || !this.provider.projects) return this.provider.open(mount, options);
        return this.provider.open({...mount, recoverProjectRevision: (revision, request) =>
            this.recoverFileBinding(projectId, mount, revision, request)}, options);
    }
    private async recoverFileBinding(projectId: string, mount: ProjectRemoteMount, revision: number, options: OperationOptions): Promise<number> {
        const context = {operation: 'project.files.binding.recover', stage: 'verify', projectId, mountId: mount.mountId,
            connectionId: mount.connectionId, operationId: randomUUID()};
        const started = Date.now();
        try {
            const next = await this.readMatchingFileBinding(projectId, mount, revision, options);
            this.eventLog.record({...context, module: 'cells', result: 'success', level: 'info', durationMs: Date.now() - started});
            return next;
        } catch (error) {
            this.recordFailure(error, {...context, durationMs: Date.now() - started});
            throw error;
        }
    }
    private async readMatchingFileBinding(projectId: string, mount: ProjectRemoteMount, revision: number, options: OperationOptions): Promise<number> {
        const grants = this.list(projectId), root = grants.find(item => item.at === '/'), fingerprint = JSON.stringify(grants);
        const connection = await this.resolveConnection(mount.connectionId!, options);
        if (!root || root.serverProjectId !== mount.serverProjectId || !grants.some(item => item.mountId === mount.mountId)
            || !sameFileAuthorization(mount.authorization, root.authorization) || !sameFileAuthorization(root.authorization, connection.authorization))
            throw fileBindingError('AUTHORIZATION_UNVERIFIED', 'Remote file authorization could not be verified');
        const proof = this.authorizationInspections.get(root.mountId);
        const identity = root.fileBindingIdentity ?? (proof?.fingerprint === fingerprint ? proof.fileBindingIdentity : undefined);
        if (!identity) throw fileBindingError('DIRECTORY_UNVERIFIED', 'Previous remote directory identity could not be verified');
        const client = this.provider.projects!(connection);
        try {
            const project = await client.read(root.serverProjectId!, options);
            checkOperation(options);
            if (this.closed || fingerprint !== JSON.stringify(this.list(projectId))
                || !sameFileAuthorization(connection.authorization, this.connection(connection.id).authorization)
                || !sameFileAuthorization(connection.authorization, project.authorization))
                throw fileBindingError('AUTHORIZATION_CHANGED', 'Remote file authorization changed');
            if (project.revision <= revision) throw fileBindingError('REVISION_NOT_ADVANCED', 'Remote file binding revision did not advance');
            if (fileBindingIdentity(project) !== identity) throw fileBindingError('DIRECTORY_CHANGED', 'Remote file bindings or directory identities changed');
            if (!project.capabilities?.fileRead || root.access === 'rw' && !project.capabilities.fileWrite)
                throw fileBindingError('ACCESS_CHANGED', 'Remote file access changed');
            this.assertProjectGrant(projectId, root, project);
            return project.revision;
        } finally { await client.close(); }
    }
    private resolve(mount: ProjectRemoteMount, options?: OperationOptions) {
        const projectId = this.mountProject(mount.mountId);
        if (this.closed || !projectId) return Promise.reject(new FSError('ENOENT', 'Remote mount removed'));
        if (mount.connectionId && this.isMountAuthorizationOutdated(mount, this.connection(mount.connectionId))) {
            return Promise.reject(new FSError('EACCES', 'Remote authorization changed; refresh the project binding'));
        }
        let owner = this.sources.get(mount.mountId);
        if (!owner) {
            const opened = this.openMountSource(mount, projectId, options).then(async source => {
                if (!this.hasMount(mount.mountId) || this.sources.get(mount.mountId) !== opened) {
                    await source.dispose().catch(() => {});
                    throw new FSError('ECANCELLED', 'Remote mount released while opening');
                }
                return source;
            });
            owner = opened; this.sources.set(mount.mountId, opened);
            void opened.catch(() => { if (this.sources.get(mount.mountId) === opened) this.sources.delete(mount.mountId); });
        }
        return owner;
    }
    private unavailable(id: string) {
        if (!this.missing.has(id)) this.missing.set(id, createUnavailableDirectory(id));
        return this.missing.get(id)!;
    }
    private async save(projectId: string, mounts: ProjectRemoteMount[]) {
        if (!this.projectVisible(projectId)) throw new FSError('EACCES', 'Project access requires the account assigned to this Cells node');
        await this.persist({ ...this.catalog, projects: { ...this.catalog.projects, [projectId]: mounts } });
    }
    private async persist(catalog: Catalog, credential?: { id: string; password: string }) {
        const next = { ...catalog, revision: this.catalog.revision + 1 };
        const projects = Object.fromEntries(Object.entries(next.projects).map(([id, mounts]) => [id, mounts.filter(mount => mount.protocol !== 'webdav')]));
        await this.catalogStore.save({...next, projects}, credential);
        this.catalog = next;
    }

    private serial<T>(action: () => Promise<T>): Promise<T> {
        if (this.closed) return Promise.reject(new FSError('EACCES', 'Remote mounts closed'));
        const pending = this.tail.catch(() => {}).then(() => { if (this.closed) throw new FSError('EACCES', 'Remote mounts closed'); return action(); });
        this.tail = pending; return pending;
    }
}

function fileBindingError(reason: string, message: string): FSError {
    return Object.assign(new FSError('ECONFLICT', message), {remoteCode: 'PROJECT_FILE_BINDING_' + reason});
}

function attachmentKey(serverId: string, projectId: string): string {
    return JSON.stringify([serverId, projectId]);
}

function managedPolicy(projectId: string, root: ProjectRemoteMount, state: ManagedProjectAttachment['state']): ManagedProjectAttachment {
    return {projectId, state, access:root.access, bindingId:root.managedIdentity!, harnessProfileIds:[...(root.harnessProfileIds ?? [])]};
}

function sameManagedMounts(before: ProjectRemoteMount[], after: ProjectRemoteMount[]): boolean {
    const fingerprint = (mounts: ProjectRemoteMount[]) => JSON.stringify(mounts.map(({mountId: _id, credentialRef: _ref, connectionId: _derived, ...grant}) => grant));
    return fingerprint(before) === fingerprint(after);
}

function validateMount(mount: ProjectRemoteMount): void {
    if (mount?.protocol !== undefined && !['cells','webdav'].includes(mount.protocol)) throw new FSError('EINVAL','Invalid mount protocol');
    if (mount?.serverProjectId !== undefined && (!/^[a-zA-Z0-9_-]{1,128}$/.test(mount.serverProjectId) || !Number.isSafeInteger(mount.serverProjectRevision) || mount.serverProjectRevision!<1)) throw new FSError('EINVAL','Invalid server project reference');
    if (!mount || !['ro', 'rw'].includes(mount.access) || typeof mount.mountId !== 'string' || typeof mount.credentialRef !== 'string'
        || !(mount.at === '/' && (mount.connectionId || mount.managed && mount.serverProjectId) || /^\/[a-zA-Z0-9_-]+$/.test(mount.at)) || ['attachments', 'etc', 'var', 'dev', 'run', 'history', 'session'].includes(mount.at.slice(1))) throw new FSError('EINVAL', 'Invalid remote mount');
    if (mount.managed !== undefined && (!['active', 'revoked'].includes(mount.managed) || !mount.serverId
        || !mount.authorization || mount.authorization.anonymous || typeof mount.managedIdentity !== 'string' || !mount.managedIdentity || mount.connectionId || mount.protocol === 'webdav'))
        throw new FSError('EINVAL', 'Invalid managed Cells mount');
    if (mount.harnessProfileIds !== undefined && (!mount.managed || mount.at !== '/' || mount.access !== 'rw'
        || !Array.isArray(mount.harnessProfileIds) || !mount.harnessProfileIds.length || mount.harnessProfileIds.length > 32
        || mount.harnessProfileIds.some(id => !/^[a-zA-Z0-9_-]{1,128}$/.test(id))))
        throw new FSError('EINVAL','Invalid managed Harness profile list');
    normalizeVirtualPath(mount.root);
    const url = new URL(mount.endpoint);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
        || !/^[a-zA-Z0-9_-]+$/.test(mount.alias)) throw new FSError('EINVAL', 'Invalid remote connection');
}

function cancelledByCaller(options?: OperationOptions): boolean {
    const signal = options?.signal;
    return !!signal?.aborted && !(signal.reason?.timedOut === true || signal.reason?.name === 'TimeoutError');
}

export const CELLS_IDENTITY_ENDPOINT = '/api/user-permissions/cells';
export const CELLS_PROJECT_ACCESS_ENDPOINT = CELLS_IDENTITY_ENDPOINT + '/projects';
export const OWN_CELLS_PROJECTS_ENDPOINT = CELLS_PROJECT_ACCESS_ENDPOINT + '/own';
export const PERSONAL_MODELS_ENDPOINT = '/api/user-permissions/models';
export const GLOBAL_MODEL_BUDGETS_ENDPOINT = '/api/user-permissions/model-budgets';
export const USER_PERMISSIONS_HEADER = 'X-NestOS-User-Permissions';

export interface CellsIdentityAssignment {
    userId: string;
    connectionId: string;
}
export interface CellsIdentityChange {
    serverId: string;
    expectedRevision: number;
    mode: 'shared' | 'individual';
    users: CellsIdentityAssignment[];
}
export interface CellsIdentityNode extends Pick<CellsIdentityChange, 'serverId' | 'mode'> {
    revision: number;
    users: Array<Omit<CellsIdentityAssignment, 'connectionId'> & {connectionId?: string; principalId: string; authorizationRevision: string}>;
}
export interface CellsIdentityOverview {
    account: {id: string; home: string; canConfigureCellsMounts: boolean};
    nodes: CellsIdentityNode[];
    users?: string[];
    connections?: Array<{id: string; name: string; serverId: string; principalId: string}>;
}
export interface CellsProjectTarget {
    userId: string;
    projectId: string;
}
export type CellsProjectChange = CellsProjectTarget & (
    {access: 'none'} | {access: 'ro' | 'rw'; serverId: string; serverProjectId: string; harnessProfileIds?: string[]}
);
export interface CellsProjectChoice {
    id: string;
    name: string;
    access: 'ro' | 'rw';
}
export interface CellsProjectAssignment extends CellsProjectChoice {
    serverProjectId: string;
    harnessProfileIds?: string[];
}

export interface CellsHarnessChoice {id: string; kind: string}
export interface CellsHarnessOptions {profiles: CellsHarnessChoice[]; reason?: string}

export interface CellsProjectReceipt extends CellsProjectTarget {
    name?: string;
    access: CellsProjectChange['access'];
}
export interface ManagedCellsScope {
    userId: string;
    serverId: string;
    serverName: string;
}
export interface ManagedCellsSidebarPort {
    scopes(signal?: AbortSignal): Promise<ManagedCellsScope[]>;
    projects(scope: ManagedCellsScope, signal?: AbortSignal): Promise<CellsProjectAssignment[]>;
    change(command: CellsProjectChange): Promise<CellsProjectReceipt>;
}
export interface McpRelease {
    id:string;
    resource:string;
    tool:string;
    bytes:number;
    expiresAt:number;
    digest:string;
}
export interface McpGrantManagement {
    release?(input:{id:string;digest:string;grantId:string;operationId:string},signal:AbortSignal):Promise<{approved:true}>;
    list(operationId: string, signal: AbortSignal): Promise<{grants: McpGrantInfo[]; canIssue?: boolean}>;
    bindProxy?(input: {grantId: string; projectId: string; operationId: string; nativeSessionId?: string; nativeProfileId?: string},
        signal: AbortSignal): Promise<{token: string; endpoint: string; expiresAt: number}>;
    issue(input: Pick<McpGrantInfo, 'clientId' | 'sessionId' | 'branch' | 'scopes' | 'parentId' | 'disclosure'> & {instanceKey?: string} & {ttlSeconds: number; operationId: string},
        signal: AbortSignal): Promise<{grant: McpGrantInfo; token: string}>;
    revoke(id: string, operationId: string, signal: AbortSignal): Promise<{revoked: true}>;
}

export interface CellsIdentityManagement {
    mcpGrants?: McpGrantManagement;
    accounts?: UserAccountsManagement;
    vmms?: UserVmmManagement;
    ownProjects?: OwnCellsProjects;
    managedProjects?: ManagedCellsSidebarPort;
    personalModels?: PersonalModelsManagement;
    modules?: UserModulesManagement;
    modelBudgets?: ModelBudgetsManagement;
    overview(signal?: AbortSignal): Promise<CellsIdentityOverview>;
    replace(change: CellsIdentityChange): Promise<CellsIdentityNode>;
    listProjects?(userId: string, serverId: string, signal?: AbortSignal): Promise<CellsProjectChoice[]>;
    projectHarnessOptions?(userId: string, serverId: string, serverProjectId: string, signal?: AbortSignal): Promise<CellsHarnessOptions>;
    listAssignments?(userId: string, serverId: string, signal?: AbortSignal): Promise<CellsProjectAssignment[]>;
    changeProject?(change: CellsProjectChange): Promise<CellsProjectReceipt>;
}

export interface OwnCellsProjectsOverview {
    serverId?: string;
    projects: Array<CellsProjectChoice & {mounted: boolean; detachedAt?: number}>;
}
export interface OwnCellsProjects {
    overview(signal?: AbortSignal): Promise<OwnCellsProjectsOverview>;
    mount(serverProjectId: string, operationId: string): Promise<{projectId: string; path: string}>;
    prepare(operationId: string): Promise<{operationId: string}>;
}

export interface PersonalModelConnection {
    id: string;
    name: string;
    templateId: string;
    model: string;
    ready: boolean;
}
export interface PersonalModelInput {
    id?: string;
    name: string;
    templateId: string;
    model: string;
    apiKey: string;
}
export interface PersonalModelOverview {
    ownerId: string;
    templates: Array<{id: string; name: string; models: Array<{id: string; name: string}>}>;
    connections: PersonalModelConnection[];
}
export interface PersonalModelsManagement {
    overview(signal?: AbortSignal): Promise<PersonalModelOverview>;
    save(connection: PersonalModelInput): Promise<PersonalModelConnection>;
    remove(id: string): Promise<{id: string}>;
}

export interface ModelBudgetPolicy {
    usage?: {tokens: number; usdMicros: number; unpriced: number; requests?: number};
    userId: string;
    revision: number;
    allowedConnectionIds: string[] | null;
    monthlyTokens: number | null;
    monthlyUsdMicros?: number | null;
    usdMicros?: {settled: number; reserved: number; unknown: number; remaining: number | null};
    period: string;
    settled: number;
    reserved: number;
    unknown: number;
    remaining: number | null;
    harnesses?: HarnessBudgetPolicy[];
    unresolved?: Array<{requestId: string; period: string; reserved: number; connectionId: string; model: string; reservedUsdMicros?: number | null}>;
}
export interface HarnessBudgetPolicy {
    vmId: string;
    harness: 'codex' | 'claude' | 'agy';
    period: string;
    revision: number;
    monthlyUsdMicros: number | null;
    settledUsdMicros: number;
    remainingUsdMicros: number | null;
    blockedUntil: string | null;
}
export interface ModelBudgetOverview {
    harnessUsage?: Array<Pick<HarnessBudgetPolicy, 'vmId'|'harness'|'monthlyUsdMicros'|'settledUsdMicros'|'remainingUsdMicros'>
        & {userId: string; hasReceipt: 0 | 1; blocked: 0 | 1}>;
    summaries?: Array<Pick<ModelBudgetPolicy, 'userId' | 'period' | 'usage' | 'remaining'> & {remainingUsdMicros: number | null; monthlyTokens?: number | null; monthlyUsdMicros?: number | null}>;
    policy: ModelBudgetPolicy;
    users?: string[];
    connections?: Array<{id: string; name: string}>;
}
export type ModelBudgetCommand = {userId: string} & (
    {action: 'save'; expectedRevision: number; allowedConnectionIds: string[] | null; monthlyTokens: number | null; monthlyUsdMicros?: number | null}
    | {action: 'reconcile'; requestId: string; actualTokens: number; actualUsdMicros?: number}
    | {action: 'saveHarness'; vmId: string; harness: HarnessBudgetPolicy['harness']; expectedRevision: number; monthlyUsdMicros: number | null}
);
export interface PlatformUsagePage {
    userId: string;
    more: boolean;
    rows: Array<{day: string; sessionId: string; modelId: string; providerId: string;
        tokens: number; requests: number; usdMicros: number; unpriced: number}>;
}
export interface ModelBudgetsManagement {
    summary?(signal: AbortSignal): Promise<ModelBudgetOverview>;
    usagePage?(userId: string, from: string, to: string, offset: number, signal: AbortSignal): Promise<PlatformUsagePage>;
    current?(signal: AbortSignal): Promise<ModelBudgetPolicy>;
    overview(userId?: string, signal?: AbortSignal): Promise<ModelBudgetOverview>;
    change(command: ModelBudgetCommand): Promise<ModelBudgetPolicy>;
}

export const USER_MODULE_PERMISSIONS_ENDPOINT = '/api/user-permissions/modules';
export const USER_MODULE_ACTIONS = ['agents.execute', 'flows.execute', 'models.use', 'tools.use', 'dream.execute', 'swarms.use', 'channel.use', 'ssh.view', 'ssh.configure', 'ssh.execute', 'superadmin.view', 'superadmin.operate', 'mcp.use'] as const;
export type UserModuleAction = typeof USER_MODULE_ACTIONS[number];

export const MCP_GRANTS_ENDPOINT = '/api/mcp/grants';
export const MCP_GRANT_SCOPES = ['session.read', 'mail.list', 'mail.read', 'mail.trash.propose', 'mail.delete.propose', 'analysis.run',
    'mail.archive.propose', 'session.catalog.read', 'session.archive.propose', 'swarm.archive.propose',
    'calendar.read', 'swarm.read', 'kanban.read', 'files.read'] as const;
export type McpGrantScope = typeof MCP_GRANT_SCOPES[number];
export interface McpGrantInfo {
    parentId?: string;
    disclosure?: 'metadata' | 'sensitive';
    paired?: boolean;
    proxyActive?: boolean;
    releases?: McpRelease[];
    id: string;
    clientId: string;
    sessionId: string;
    branch: string;
    scopes: McpGrantScope[];
    createdAt: number;
    expiresAt: number;
    revokedAt?: number;
    invalidated?: boolean;
}

export interface UserModulePolicy {
    userId: string;
    revision: number;
    active: boolean;
    actions: Record<UserModuleAction, boolean>;
    allowedToolIds: string[] | null;
}
export interface UserModuleOverview {policy: UserModulePolicy; users?: string[]}
export interface UserModuleChange extends Omit<UserModulePolicy, 'revision'> {expectedRevision: number}
export interface UserModulesManagement {
    overview(userId?: string, signal?: AbortSignal): Promise<UserModuleOverview>;
    change(command: UserModuleChange): Promise<UserModulePolicy>;
}

export const USER_ACCOUNTS_ENDPOINT = '/api/user-permissions/accounts';
export const ACCOUNT_MANAGEMENT_HEADER = 'X-NestOS-Account-Management';
export const AUTHENTICATED_USER_HINT = 'nestos.authenticated-user';
export const AUTH_ACTIVITY_ENDPOINT = USER_ACCOUNTS_ENDPOINT + '/activity';
export const SERVER_CA_CERTIFICATE_ENDPOINT = USER_ACCOUNTS_ENDPOINT + '/ca-certificate';

export interface LoginCertificate {
    fingerprint: string;
    enabled: boolean;
    expiresAt?: string;
}
export interface UserAccount {
    userId: string;
    active: boolean;
    passwordEnabled?: boolean;
    certificates: LoginCertificate[];
}
export interface UserAccountsOverview {
    revision: number;
    accounts: UserAccount[];
    currentCertificate: string;
    passwordLogin?: boolean;
    passwordLoginPort?: number;
}
export type UserAccountCommand = {userId: string; expectedRevision: number} & (
    {action: 'add' | 'delete' | 'enable' | 'disable' | 'issue'}
    | {action: 'rotate' | 'enable-certificate' | 'disable-certificate' | 'revoke'; fingerprint: string}
    | {action: 'set-password'; password: string}
    | {action: 'remove-password'}
);
export interface LoginCertificateBundle {fingerprint: string; fileName: string; base64: string; password: string}
export interface ServerCaCertificateBundle {fileName: string; pem: string; fingerprint?: string}
export interface UserAccountReceipt {overview: UserAccountsOverview; bundle?: LoginCertificateBundle}
export interface AuthActivity {
    time: string;
    event: string;
    operation?: string;
    durationMs?: number;
    stage?: string;
    result?: string;
    userId?: string;
    policyTargetId?: string;
    remoteAddress?: string;
    certificate?: string;
    code?: string;
    connectionId?: string;
    operationId?: string;
    requestId?: string;
}
export interface UserAccountsManagement {
    overview(signal?: AbortSignal): Promise<UserAccountsOverview>;
    change(command: UserAccountCommand): Promise<UserAccountReceipt>;
    activity(filter: {failuresOnly?: boolean; userId?: string}, signal?: AbortSignal): Promise<AuthActivity[]>;
    caCertificate?(signal?: AbortSignal): Promise<ServerCaCertificateBundle>;
}

export const USER_VMM_ENDPOINT = '/api/user-permissions/vmms';
export type UserVmmAction = 'start' | 'create' | 'delete' | 'reset' | 'upgrade' | 'rollback' | 'verify';
export interface UserVmm {
    userId: string;
    vmId: string;
    state: 'absent' | 'running' | 'stopped';
    revision: string;
    rootSizeBytes: number;
    imageVersion: string | null;
    rollbackId: string | null;
    canCreate: boolean;
    operation?: UserVmmReceipt | null;
}
export interface UserVmmOverview {
    machines: UserVmm[];
    images: Array<{version: string; latest: boolean}>;
}
export interface UserVmmCommand {
    userId: string;
    action: UserVmmAction;
    operationId: string;
    revision: string;
    imageVersion?: string;
}
export type VmmAuthStatus = 'ready' | 'configured' | 'missing' | 'unverified' | 'unreachable';
export interface UserVmmReceipt {
    operationId: string;
    userId: string;
    action: UserVmmAction;
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown';
    durationMs?: number;
    code?: string;
    authentication?: Record<'codex' | 'claude' | 'agy', VmmAuthStatus>;
}
export interface UserVmmManagement {
    overview(signal?: AbortSignal): Promise<UserVmmOverview>;
    change(command: UserVmmCommand): Promise<UserVmmReceipt>;
    status(operationId: string, signal?: AbortSignal): Promise<UserVmmReceipt>;
}

export const SUPERADMIN_MODULE_ID = 'superadmin';
export const SUPERADMIN_SESSION_PREFIX = 'superadmin:';
export const SUPERADMIN_PROJECT_ID = 'root';
export const SUPERADMIN_PROJECT_PATH = '/@superadmin';
export const SUPERADMIN_SESSIONS_FOLDER = SUPERADMIN_PROJECT_PATH + '/@sessions';

export type SuperadminResourceKind =
    | 'host'
    | 'account'
    | 'cells-node'
    | 'project'
    | 'project-file'
    | 'session'
    | 'model-connection'
    | 'model-budget'
    | 'schedule'
    | 'run'
    | 'agent'
    | 'flow'
    | 'kanban-board'
    | 'kanban-decision'
    | 'kanban-task'
    | 'mail-message'
    | 'swarm'
    | 'notification'
    | 'audit';

export interface ResourceRef {
    kind: SuperadminResourceKind;
    scope: string;
    id: string;
    parentId?: string;
    path?: string;
    mountId?: string;
    revision?: string;
}

export const SUPERADMIN_ACTIONS = [
    'swarm.create',
    'mail.archive',
    'session.archive',
    'swarm.archive',
    'session.create',
    'session.stop',
    'schedule.create',
    'schedule.pause',
    'schedule.resume',
    'schedule.cancel',
    'schedule.run_now',
    'run.reconcile',
    'run.cancel',
    'run.abandon',
    'kanban.pause',
    'kanban.resume',
    'kanban.decision.discuss',
    'kanban.decision.create',
    'kanban.decision.review',
    'kanban.decision.run',
    'kanban.task.run',
    'kanban.task.pause',
    'kanban.task.resume',
    'kanban.task.cancel',
    'mail.delete',
    'mail.google',
    'notification.mark_read',
    'notification.mark_unread',
] as const;

export type SuperadminActionName = (typeof SUPERADMIN_ACTIONS)[number];

export interface SuperadminCapabilitySummary {
    canView: boolean;
    canOperate: boolean;
    isAdmin: boolean;
    authorizationRevision: number;
    reason?: string;
}

export interface SuperadminHostHealth {
    ready: boolean;
    mode: string;
    version?: string;
    serviceId?: string;
    uptimeMs: number;
}

export interface SuperadminResourceSummary {
    ref: ResourceRef;
    title: string;
    url?: string;
    subtitle?: string;
    status?: string;
    source?: 'local' | 'cells' | 'host';
    projectId?: string;
    projectName?: string;
    boardId?: string;
    mountId?: string;
    serverId?: string;
    profileId?: string;
    createdAt?: number;
    updatedAt?: number;
    lastObservedAt?: number;
    degraded?: boolean;
    availableActions: SuperadminActionName[];
    metadata?: Record<string, string | number | boolean | null>;
}

export interface SuperadminDegradedSource {
    scope: string;
    source: string;
    code: string;
    message: string;
    lastObservedAt?: number;
}

export interface SuperadminResourceQuery {
    kind?: SuperadminResourceKind;
    /** Host-relative activity window for sessions, including authorized Cells projects. */
    activeWithinHours?: number;
    /** Host-relative creation window for sessions, separate from last activity. */
    createdWithinHours?: number;
    projectId?: string;
    boardId?: string;
    parentTaskId?: string;
    /** Exact title of one authorized board, as an alternative to boardId for Kanban reads. */
    boardName?: string;
    profile?: string;
    status?: string;
    fromUtc?: string;
    toUtc?: string;
    errorCode?: string;
    query?: string;
    cursor?: string;
    limit?: number;
    sortBy?: 'updatedAt' | 'createdAt' | 'title' | 'status';
    sortOrder?: 'asc' | 'desc';
}

export interface SuperadminResourcePage<T = SuperadminResourceSummary> {
    items: T[];
    timeWindow?: {fromUtc: string; toUtc: string};
    totalCount?: number;
    countExact: boolean;
    scanned: number;
    complete: boolean;
    incompleteReason?: string;
    nextCursor?: string;
    authorizationRevision: number;
    degradedSources?: SuperadminDegradedSource[];
}

export interface SuperadminResourceDetail {
    summary: SuperadminResourceSummary;
    revisions: Record<string, string | number>;
    details: Record<string, unknown>;
}

export interface SuperadminProjectFileReadRequest {
    projectRef: ResourceRef;
    path: string;
    maxBytes?: number;
}

export interface SuperadminProjectFileReadResult {
    projectId: string;
    path: string;
    source: 'local' | 'cells';
    version?: string;
    content: string;
    bytesRead: number;
    totalBytes?: number;
    truncated: boolean;
}

export type SuperadminScheduleTrigger =
    | { kind: 'once'; runAtUtc: string; timezone?: string }
    | { kind: 'interval'; intervalMs: number; startAtUtc?: string; expiresAtUtc?: string; timezone?: string };

export interface SuperadminScheduleInput {
    title: string;
    targetProjectRef: ResourceRef;
    trigger: SuperadminScheduleTrigger;
    profileId?: string;
    agentId?: string;
    flowId?: string;
    prompt?: string;
    gitCommit?: string;
    unattended?: boolean;
    readonlyIsolated?: boolean;
    executionTimeoutMs?: number;
    maxRuns?: number;
}

export interface SuperadminActionProposalInput {
    action: SuperadminActionName;
    target: ResourceRef;
    params?: Record<string, unknown>;
    sessionId?: string;
    summary?: string;
}

export interface SuperadminBatchProposalInput {
    action: SuperadminActionName;
    targets: ResourceRef[];
    params?: Record<string, unknown>;
    sessionId?: string;
    summary?: string;
    queryComplete?: boolean;
    incompleteReason?: string;
}

export type PendingConfirmationStatus =
    | 'pending'
    | 'confirmed'
    | 'rejected'
    | 'expired'
    | 'invalidated'
    | 'conflicted';

export type SuperadminItemOutcome = 'pending' | 'succeeded' | 'failed' | 'conflict' | 'unknown';

export interface SuperadminBatchItemRecord {
    operationId: string;
    target: ResourceRef;
    targetTitle?: string;
    mailPreview?: {account: string; action: string; to?: string; subject?: string; body?: string;
        source?: string; messageId?: string; labelId?: string; draftId?: string};
    decisionReview?: {title: string; content: string; rationale?: string; revision: number; startAfterConfirmation?: true};
    expectedRevisions: Record<string, string | number>;
    status: SuperadminItemOutcome;
    dispatchStarted?: boolean;
    code?: string;
    message?: string;
    resultRef?: ResourceRef;
    resultUrl?: string;
    targetSessionId?: string;
    targetSessionUrl?: string;
    runId?: string;
    scheduleId?: string;
}

export interface PendingConfirmationRecord {
    requestId: string;
    operationId: string;
    action: SuperadminActionName;
    initiatorId: string;
    sessionId?: string;
    summary: string;
    impact: string;
    digest: string;
    authorizationRevision: number;
    isBatch: boolean;
    items: SuperadminBatchItemRecord[];
    params: Record<string, unknown>;
    status: PendingConfirmationStatus;
    createdAt: number;
    expiresAt: number;
    confirmedBy?: string;
    confirmedAt?: number;
    background?: boolean;
    rejectedBy?: string;
    rejectedAt?: number;
    rejectionReason?: string;
    conflictReason?: string;
    receipt?: SuperadminActionReceipt;
}

export interface SuperadminConfirmRequest {
    requestId: string;
    expectedDigest: string;
    expectedAuthorizationRevision?: number;
    retryFailedOnly?: boolean;
    background?: boolean;
}

export interface SuperadminActionReceipt {
    requestId: string;
    operationId: string;
    action: SuperadminActionName;
    status: 'executing' | 'succeeded' | 'partial' | 'failed' | 'conflict' | 'unknown';
    confirmedBy: string;
    confirmedAt: number;
    items: SuperadminBatchItemRecord[];
    message?: string;
}

export interface SuperadminOperationReceipt {
    operationId: string;
    action: SuperadminActionName;
    actorId: string;
    status: SuperadminItemOutcome;
    code?: string;
    message?: string;
    target?: ResourceRef;
    resultRef?: ResourceRef;
    resultUrl?: string;
    targetSessionId?: string;
    targetSessionUrl?: string;
    runId?: string;
    scheduleId?: string;
    updatedAt: number;
}

export type SuperadminScheduleStatus = 'active' | 'paused' | 'cancelled' | 'completed' | 'needs_reconfirmation' | 'error';

export interface SuperadminScheduleRecord {
    scheduleId: string;
    ownerId: string;
    title: string;
    status: SuperadminScheduleStatus;
    controlRevision: number;
    authorizationRevision: number;
    mountRevision?: string;
    projectBinding?: string;
    target: ResourceRef;
    trigger: SuperadminScheduleTrigger;
    profileId?: string;
    agentId?: string;
    flowId?: string;
    prompt?: string;
    gitCommit?: string;
    unattended: boolean;
    readonlyIsolated: boolean;
    executionTimeoutMs: number;
    maxRuns?: number;
    runCount: number;
    consecutiveSkips: number;
    nextRunAt?: number;
    lastRunId?: string;
    lastErrorCode?: string;
    lastErrorMessage?: string;
    createdAt: number;
    updatedAt: number;
}

export type SuperadminRunStage =
    | 'reserved'
    | 'submitting'
    | 'accepted'
    | 'running'
    | 'waiting_approval'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'skipped'
    | 'unknown';

export interface SuperadminRunRecord {
    runId: string;
    scheduleId?: string;
    scheduleRevision?: number;
    ownerId: string;
    operationId: string;
    controlOperationId?: string;
    scheduledAt: number;
    createdAt: number;
    updatedAt: number;
    target: ResourceRef;
    profileId?: string;
    reservedSessionId?: string;
    targetSessionId?: string;
    targetSessionUrl?: string;
    targetTurnId?: string;
    projectBinding?: string;
    stage: SuperadminRunStage;
    errorCode?: string;
    errorMessage?: string;
    approvalDeadlineAt?: number;
    executionDeadlineAt?: number;
    lastReconciledAt?: number;
    cancelRequestedAt?: number;
    abandonedReason?: string;
    abandonedBy?: string;
    abandonedAt?: number;
    slotHeld: boolean;
    pruned?: boolean;
}

export interface SuperadminRunFilter {
    scheduleId?: string;
    projectId?: string;
    profile?: string;
    stage?: SuperadminRunStage;
    fromUtc?: string;
    toUtc?: string;
    errorCode?: string;
    query?: string;
    cursor?: string;
    limit?: number;
}

export interface SuperadminSessionSummary {
    workflowEpoch?:string;
    sessionId: string;
    ownerId: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    lastResponseAt?: number;
    isDraft?: boolean;
    archivedAt?: number;
}

export interface SuperadminSessionArchiveRequest {
    operationId: string;
    sessionIds: readonly string[];
    archived: boolean;
}

export interface SuperadminSessionArchiveResult {
    operationId: string;
    items: Array<{sessionId: string; status: 'succeeded'; archivedAt?: number} | {sessionId: string; status: 'failed'; code: string}>;
}

export interface SuperadminOverview {
    eventCursor?: import('@nestos/vfs-core').EventCursor;
    capabilities: SuperadminCapabilitySummary;
    health: SuperadminHostHealth;
    sessions: SuperadminSessionSummary[];
    sessionListDeferred?: true;
    resources: SuperadminResourcePage;
    schedules: SuperadminScheduleRecord[];
    recentRuns: SuperadminRunRecord[];
    pendingConfirmations: PendingConfirmationRecord[];
}

export interface SuperadminOverviewRequest {
    tab: 'sessions' | 'resources' | 'schedules';
    /** A session is selected only when requested by the current route. */
    sessionId?: string;
    /** False defers the sidebar list and retains the selected Session summary when requested. */
    includeSessionList?: boolean;
}

export interface SuperadminConfirmationFilter {
    status?: PendingConfirmationStatus;
    /** Null selects proposals made from the manual management views. */
    sessionId?: string | null;
    limit?: number;
}

export function mailConfirmationMatch(params: Record<string, unknown>): {field: 'subject' | 'sender' | 'body'; term: string} | undefined {
    const {matchField, matchTerm} = params;
    if (matchField !== 'subject' && matchField !== 'sender' && matchField !== 'body') return;
    if (typeof matchTerm !== 'string' || !matchTerm.trim() || matchTerm.length > 120) return;
    return {field: matchField, term: matchTerm};
}

export interface SuperadminChangeEvent {
    kind: 'session' | 'confirmation' | 'analysis' | 'blackboard' | 'schedule' | 'run' | 'permissions' | 'refresh';
    resourceId?: string;
    revision: number;
    created?: true;
    /** Sent only to a matching, authorized confirmation subscription. */
    proposal?: PendingConfirmationRecord;
    publishedAt?: number;
    operationId?: string;
}

export interface SuperadminBlackboardItem {
    id: string;
    ref?: ResourceRef;
    title: string;
    subtitle?: string;
    status?: string;
    timestamp?: number;
    url?: string;
    source?: string;
    availableActions?: SuperadminActionName[];
    collectionIndex?: number;
    /** Optional inline content for quick floating preview in ordinary or custom datasets. */
    content?: string;
}

export type BoardReview = 'proposed'|'pending'|'locked';
export interface SessionArtifact {
    id:string;
    name:string;
    kind:'plan'|'diff'|'report'|'verification'|'data';
    summary:string;
    version:number;
    sha256:string;
    bytes:number;
    createdAt:number;
}
export interface BoardEdit {
    sessionId:string;branch:string;datasetId:string;revision:number;operationId:string;
    review:BoardReview;markdown?:string;
}
export interface SuperadminBlackboardDataset {
    review?:BoardReview;
    reviewedAt?:number;
    humanChange?:{from:BoardReview;to:BoardReview;markdownChanged:boolean;revision:number};
    reviewOperation?:string;
    id: string;
    toolId: string;
    kind: SuperadminResourceKind | 'note' | 'mixed' | 'document';
    /** Display mode: structured records list/table (default) or interactive Markdown document. */
    view?: 'records' | 'document';
    title: string;
    /** Markdown body when view === 'document'. */
    markdown?: string;
    collectionId?: string;
    collectionOrigin?: 'local' | 'gmail';
    totalCount?: number;
    complete: boolean;
    createdAt: number;
    items: SuperadminBlackboardItem[];
}

export interface SuperadminBlackboardSnapshot {
    committing?:string;
    handoff?:import('./ports/handoff').HandoffProposal;
    linked?:import('./ports/handoff').HandoffLink[];
    artifacts?: SessionArtifact[];
    boardRevision?: number;
    sessionId: string;
    branch: string;
    revision: number;
    updatedAt: number;
    datasets: SuperadminBlackboardDataset[];
}

export interface SuperadminBlackboardActionInput {
    sessionId: string;
    branch: string;
    datasetId: string;
    action: SuperadminActionName;
    itemIds: string[];
}

export interface BlackboardPreviewRequest {
    sessionId: string;
    branch: string;
    datasetId: string;
    itemId: string;
}

export interface BlackboardItemPreview {
    title: string;
    subtitle?: string;
    status?: string;
    source?: string;
    timestamp?: number;
    url?: string;
    content: string;
    format: 'text' | 'markdown';
    truncated?: boolean;
}

export interface SessionBlackboardChangeEvent {
    sessionId: string;
    revision: number;
}

type SessionHandoffs=import('./ports/handoff').HandoffPort;
export interface SessionBlackboardPort extends Partial<SessionHandoffs> {
    editDataset?(input:BoardEdit):Promise<void>;
    readArtifact?(input:{sessionId:string;branch:string;id:string}):Promise<string>;
    read(sessionId: string, branch: string): Promise<SuperadminBlackboardSnapshot | undefined>;
    previewItem(input: BlackboardPreviewRequest): Promise<BlackboardItemPreview>;
    removeDataset?(input: {sessionId: string; branch: string; datasetId: string}): Promise<void>;
    onChange(listener: (event: SessionBlackboardChangeEvent) => void): () => void;
}

/** Workbench projection. Child text, source identities and grant credentials stay on the host. */
export interface SuperadminAnalysisProgress {
    batchId: string;
    updatedAt: number;
    status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'unknown' | 'interrupted';
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    unknown: number;
    truncated: number;
    conflicts: number;
    groups: Array<{
        index: number; offset: number; count: number; childSessionId?: string;
        state: 'pending' | 'reading' | 'analyzing' | 'completed' | 'failed' | 'unknown' | 'cancelled';
    }>;
}

export interface SuperadminSwarmProject {id: string; name: string}
export interface SuperadminSwarmGroup {id: string; name: string; tokenBudget?: number}

export interface SuperadminSwarmProjectRequest {
    requestId: string;
    expectedDigest: string;
    projectId: string;
    rootTokenBudget?: number;
    groupIds?: readonly string[];
}

export interface SuperadminPort {
    readAnalysisProgress?(sessionId: string, branch: string): Promise<SuperadminAnalysisProgress | undefined>;
    readBlackboard?(sessionId: string, branch: string): Promise<SuperadminBlackboardSnapshot | undefined>;
    previewBlackboardItem?(input: BlackboardPreviewRequest): Promise<BlackboardItemPreview>;
    removeBlackboardDataset?(input: {sessionId: string; branch: string; datasetId: string}): Promise<void>;
    proposeBlackboardAction?(input: SuperadminBlackboardActionInput): Promise<PendingConfirmationRecord>;
    capabilities(): Promise<SuperadminCapabilitySummary>;
    workbenchProject?(): Promise<import('./ports/projects').ProjectFolder>;
    overview(request?: SuperadminOverviewRequest): Promise<SuperadminOverview>;
    listResources(query: SuperadminResourceQuery): Promise<SuperadminResourcePage>;
    inspectResource(ref: ResourceRef): Promise<SuperadminResourceDetail>;
    readProjectFile(request: SuperadminProjectFileReadRequest): Promise<SuperadminProjectFileReadResult>;
    proposeAction(input: SuperadminActionProposalInput): Promise<PendingConfirmationRecord>;
    proposeBatchAction(input: SuperadminBatchProposalInput): Promise<PendingConfirmationRecord>;
    confirmAction(request: SuperadminConfirmRequest): Promise<SuperadminActionReceipt>;
    listSwarmProjects?(): Promise<SuperadminSwarmProject[]>;
    listSwarmGroups?(): Promise<SuperadminSwarmGroup[]>;
    repreviewSwarmProject?(request: SuperadminSwarmProjectRequest): Promise<PendingConfirmationRecord>;
    repreviewMailDeletion?(request: Pick<SuperadminConfirmRequest, 'requestId' | 'expectedDigest'>): Promise<PendingConfirmationRecord>;
    rejectAction(requestId: string, reason?: string): Promise<PendingConfirmationRecord>;
    getConfirmation(requestId: string): Promise<PendingConfirmationRecord | undefined>;
    listConfirmations(filter?: SuperadminConfirmationFilter): Promise<PendingConfirmationRecord[]>;
    getOperationReceipt(operationId: string): Promise<SuperadminOperationReceipt | undefined>;
    listSchedules(filter?: { status?: SuperadminScheduleStatus; projectId?: string; limit?: number }): Promise<SuperadminScheduleRecord[]>;
    getSchedule(scheduleId: string): Promise<SuperadminScheduleRecord | undefined>;
    listRuns(filter?: SuperadminRunFilter): Promise<SuperadminResourcePage<SuperadminRunRecord>>;
    getRun(runId: string): Promise<SuperadminRunRecord | undefined>;
    listSessions(): Promise<SuperadminSessionSummary[]>;
    createSessionDraft(input?: { sessionId?: string; title?: string; reuseUnsent?: true; preferredSessionId?: string }): Promise<SuperadminSessionSummary>;
    openSession(sessionId: string): Promise<SuperadminSessionSummary>;
    renameSession(sessionId: string, title: string): Promise<SuperadminSessionSummary>;
    setSessionsArchived(input: SuperadminSessionArchiveRequest): Promise<SuperadminSessionArchiveResult>;
    deleteSession(sessionId: string): Promise<void>;
    requestSessionDeletions?(sessionIds: readonly string[]): Promise<import('./ports/session').SessionDeletionAcceptance[]>;
    onChange(listener: (event: SuperadminChangeEvent) => void, after?: import('@nestos/vfs-core').EventCursor, confirmationSessionId?: string, resumeRequestId?: string): () => void;
}

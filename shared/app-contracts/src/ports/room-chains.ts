import type {RoomSettings} from './rooms';
import type {RoomChainScope,RoomChainStageDraft,RoomChainSummary} from './room-chain-legacy';
export type * from './room-chain-legacy';

export type NodeStatus = 'pending' | 'queued' | 'running' | 'waiting_approval' | 'paused_human'
    | 'paused_auth' | 'canceling' | 'canceled' | 'completed' | 'partial_completed' | 'blocked';

/** Transitions apply to one invocation. A retry allocates another invocation and attempt sequence. */
export const roomNodeTransitions: Readonly<Record<NodeStatus, readonly NodeStatus[]>> = {
    pending: ['queued', 'waiting_approval', 'paused_auth', 'canceling', 'blocked'],
    queued: ['running', 'paused_auth', 'canceling', 'blocked'],
    running: ['queued', 'waiting_approval', 'paused_human', 'paused_auth', 'canceling', 'completed', 'partial_completed', 'blocked'],
    waiting_approval: ['queued', 'paused_auth', 'canceling', 'blocked'],
    paused_human: ['queued', 'paused_auth', 'canceling', 'blocked'],
    paused_auth: ['pending', 'waiting_approval', 'paused_human', 'queued', 'canceling', 'blocked'],
    canceling: ['canceled'],
    canceled: [],
    completed: [],
    partial_completed: [],
    blocked: [],
};

export function canTransitionRoomNode(from: NodeStatus, to: NodeStatus): boolean {
    return Object.hasOwn(roomNodeTransitions, from) && roomNodeTransitions[from].includes(to);
}

export type EntryKind = 'claim' | 'evidence' | 'open_question' | 'decision' | 'dead_end' | 'human_override';
export interface InvocationIdentity {
    readonly runId: string;
    readonly branchId: string;
    readonly nodeId: string;
    readonly invocationId: string;
    readonly attemptSeq: number;
    readonly phaseId?: string;
}

export interface WorkflowCitationLines {entryId:string;blobSha:string;startLine:number;endLine:number}

export interface BlackboardEntry {
    readonly entryId: string;
    readonly kind: EntryKind;
    readonly scopeTag?: string;
    readonly title: string;
    readonly body: string;
    readonly status: 'active' | 'disputed' | 'superseded' | 'invalidated';
    readonly citations: readonly string[];
    readonly scatterItems?: readonly {scopeTag:string;task:string}[];
    readonly assertion?: {subject:string;value:string};
    readonly citationLines?: readonly WorkflowCitationLines[];
    readonly supersedes?: readonly string[];
    readonly provenance: InvocationIdentity & {
        readonly authorType: 'agent' | 'human' | 'system_reducer';
        readonly authorId: string;
        readonly createdAt: string;
        readonly sourceBlobShas?: readonly string[];
        readonly sourceKey?: string;
    };
}

export interface BlackboardSnapshot {
    readonly snapshotId: string;
    readonly producer: InvocationIdentity;
    readonly parentSnapshotIds: readonly string[];
    readonly entryIds: readonly string[];
}

export interface Branch {
    readonly runId: string;
    readonly rootRunId: string;
    readonly branchId: string;
    readonly forkPoint?: {readonly branchId: string; readonly snapshotId: string};
}

export type FanInPolicy = {kind: 'all_must_succeed' | 'best_effort_with_warning'}
    | {kind: 'quorum'; minimumSucceeded: number};

export interface RunnableNode {
    readonly lifecycleMode?: 'interactive' | 'bounded_stage';
    readonly nestingDepth?:number;
    readonly nodeId: string;
    readonly executor: {nodeKind: 'swarm_room'; proposalOptions?:readonly {id:string;plan:SubPlanSpec}[]; allowedTools?:readonly string[];
        participantReads?: boolean; settings: RoomSettings; fallbackModels: readonly string[]}
        | {nodeKind: 'single_agent'; agentId: string; fallbackModels: readonly string[]}
        | {nodeKind: 'deterministic_gate'; registeredGateId: string; entryId?:string; schema?:Record<string,unknown>}
        | {nodeKind: 'external_agent'; bindingId: string; protocol: 'MCP' | 'A2A';bindingRevision?:string;budgetCap?:number}
        | {nodeKind: 'sub_chain'; playbookRevisionId: string};
    readonly dependsOn: readonly string[];
    readonly checkpointBeforeStart?: boolean;
    readonly scatterBy?: {sourceNodeId: string; entryId: string; reducerNodeId: string; failurePolicy: FanInPolicy};
    readonly onSignal: readonly {signal: 'REVISE'; targetNodeId: string; maxIterations: number; iterationBasis?: 'attempts'}[];
}

export interface ExecutionPolicy {
    readonly preapprovedSubplans?:boolean;
    readonly allowedSwarms?:readonly string[];
    readonly maxDepth: number;
    readonly maxConcurrency: number;
    readonly rootTokenBudget: number;
    readonly wallClockTimeoutMs: number;
    readonly approvalTimeoutMs: number;
}

export interface SubPlanSpec {
    readonly title: string;
    readonly nodes: readonly RunnableNode[];
    readonly policy: ExecutionPolicy;
}

export type ControlPlaneSignal = {readonly blackboardCommitId: string} & (
    | {signal: 'PASS'}
    | {signal: 'REVISE'; targetNodeId: string; revisionFocusIds?: readonly string[]}
    | {signal: 'BLOCKED'; blockerReasonCode: string}
    | {signal: 'PROPOSE_SUBPLAN'; subPlanDraft: SubPlanSpec}
);

export interface NodeInvocation extends InvocationIdentity {
    readonly inherited?: boolean;
    readonly scopeTask?: string;
    readonly proposedPlan?:SubPlanSpec;
    readonly rootRunId: string;
    readonly scopeTag?: string;
    readonly status: NodeStatus;
    readonly pinnedSnapshotIds: readonly string[];
    readonly pinnedEntryIds: readonly string[];
    readonly revisionFocusIds?: readonly string[];
    readonly publishedSnapshotId?: string;
    /** Compare this snapshot when approving or editing a live checkpoint. Empty for an initial checkpoint. */
    readonly reviewSnapshotId?: string;
    readonly statusSince?: number;
    readonly resumeAfterAuth?: 'pending' | 'queued' | 'waiting_approval' | 'paused_human';
    readonly roomId?: string;
    readonly errorCode?: string;
}

/** Encrypted payloads are stored separately from telemetry and immutable span metadata. */
export interface AuditSpan {
    readonly projectId: string;
    readonly rootRunId: string;
    readonly runId: string;
    readonly branchId: string;
    readonly spanId: string;
    readonly parentSpanId?: string;
    readonly operationId: string;
    readonly nodeId?: string;
    readonly invocationId?: string;
    readonly turnId?: string;
    readonly kind: 'run' | 'branch' | 'node' | 'invocation' | 'turn' | 'model' | 'tool' | 'control' | 'human_edit' | 'plan_revision' | 'fork';
    readonly encryptedPayloadRef: string;
    readonly createdAt: string;
    readonly expiresAt: string;
}

export type BoardQuery =
    | {kind: 'read_entries'; entryIds: readonly string[]}
    | {kind: 'search_blackboard'; query: string; filters: {kind?: EntryKind; scopeTag?: string; status?: BlackboardEntry['status']}}
    | {kind: 'fetch_blob_lines'; blobSha: string; startLine: number; endLine: number};

export interface GuardedBoardEntry {
    readonly entry: BlackboardEntry;
    readonly invalidation?: {overrideEntryId: string; warning: string};
}

/** The host supplies identity, status and provenance after checking the invocation lease. */
export interface AgentBoardDraft {
    readonly entryId: string;
    readonly kind: Exclude<EntryKind, 'human_override'>;
    readonly title: string;
    readonly body: string;
    readonly citations: readonly string[];
    readonly scatterItems?: readonly {scopeTag:string;task:string}[];
    readonly assertion?: {subject:string;value:string};
    readonly citationLines?: readonly WorkflowCitationLines[];
    readonly supersedes?: readonly string[];
}

/** Only pending node bindings may change, subject to the branch's current confirmed plan. */
export interface PendingPlanRevision {
    readonly expectedConfirmDigest: string;
    readonly replacements: readonly {nodeId: string; executor: RunnableNode['executor']}[];
}

export interface WorkflowPlaybook {
    readonly title:string;
    readonly policy:ExecutionPolicy;
    readonly lifecycleMode?:'interactive';
    readonly stages:readonly (RoomChainStageDraft & {fallbackModels?:readonly string[]})[];
}
export interface WorkflowRoomCut {
    roomId: string;
    revision: number;
    stages: WorkflowPlaybook['stages'];
}
export interface WorkflowSessionRef {sessionId:string;branch:string}
export interface WorkflowSessionSelection extends WorkflowSessionRef {keys:string[]}
export interface WorkflowMaterialOption {key:string;kind:'round'|'user'|'assistant'|'attachment';label:string}
export interface WorkflowSessionCard {runId:string;branchId:string;title:string;summary:string;status:NodeStatus}
export interface WorkflowSeed {sha:string;body:string;actor:string;title?:string;sourceKey?:string}
export interface WorkflowSessionBinding {sessionId:string;branch:string;epoch:string}
export interface WorkflowBenchmark {scenario:'proposal'|'revision'|'scatter'|'steering'|'ic-due-diligence';connectionId:string;modelId?:string}
export type WorkflowPlanInput = ({plan:SubPlanSpec;playbook?:never;benchmark?:never} | {playbook:WorkflowPlaybook;plan?:never;benchmark?:never} | {benchmark:WorkflowBenchmark;plan?:never;playbook?:never})
    & {evidenceEntryIds:readonly string[];initialInput?:string;sessionSource?:WorkflowSessionSelection};
export interface WorkflowSnapshotReview {
    entries: BlackboardEntry[];
    comparisonSnapshotIds: string[];
    diff: {added:string[];modified:string[];removed:string[];overturned:string[];deadEnds:string[]};
    citations: {entryId:string;snapshotId:string;title:string}[];
}
export interface WorkflowRunSummary {
    hasChildren?:boolean;runId:string;branchId:string;title:string;createdAt:number;
    stageCount?:number;completedStages?:number;status?:NodeStatus;roomId?:string;archivedAt?:number;
}
export interface WorkflowRunCursor {createdAt:number;runId:string;branchId:string}
export type WorkflowRunFilter='running'|'waiting_approval'|'completed';

/** All commands are authorized in the project and reconciled by operationId and request digest. */
export type RoomWorkflowCommand = RoomChainScope & {runId: string; branchId: string} & (
    | ({kind:'start';confirmDigest:string} & WorkflowPlanInput)
    | ({kind:'appendStage';confirmDigest:string} & WorkflowRoomCut)
    | {kind:'forkDiscussion';roomId:string;snapshotId:string;newBranchId:string;newRoomId:string}
    | {kind: 'approve'; invocationId: string; snapshotId: string; confirmDigest: string; planRevision?: PendingPlanRevision}
    | {kind:'approveSubplan';invocationId:string;snapshotId:string;confirmDigest:string;expectedConfirmDigest:string}
    | {kind: 'editBlackboardAndApprove'; invocationId: string; snapshotId: string; edits: readonly HumanBoardEdit[]; confirmDigest: string}
    | {kind: 'pauseRunningNode'; invocationId: string}
    | {kind: 'retry'; invocationId: string; tokenBudgetLimit?: number}
    | {kind: 'injectHumanSteerAndResume'; invocationId: string; edits: readonly HumanBoardEdit[]}
    | {kind: 'resumeAuth'; invocationId: string}
    | {kind: 'cancel'; invocationId?: string}
    | {kind: 'archive'}
    | {kind: 'unarchive'}
    | {kind: 'fork'; snapshotId: string; newBranchId: string}
);

export interface HumanBoardEdit {
    readonly title: string;
    readonly body: string;
    readonly supersedes: readonly string[];
    readonly citations: readonly string[];
}

export interface RoomWorkflowPort {
    inspectSession(request:RoomChainScope & WorkflowSessionRef & {materials?:boolean;after?:string}):
        Promise<{cards:WorkflowSessionCard[];options:WorkflowMaterialOption[];next?:string}>;
    preview(request: RoomChainScope & WorkflowPlanInput): Promise<RoomWorkflowConfirmation>;
    previewAppend(request:RoomChainScope & {runId:string;branchId:string} & WorkflowRoomCut):Promise<RoomWorkflowConfirmation>;
    readSnapshot(request:RoomChainScope & {runId:string;branchId:string;snapshotId:string}):Promise<WorkflowSnapshotReview>;
    readSource(request:RoomChainScope & {runId:string;branchId:string;snapshotId:string;blobSha:string;startLine:number;endLine:number}):
        Promise<{lines:readonly string[];startLine:number;totalLines:number;encoding?:'hex'}>;
    listRuns(request:RoomChainScope & {after?:WorkflowRunCursor;includeLegacy?:boolean;rootsOnly?:boolean;status?:WorkflowRunFilter;archived?:boolean}):
        Promise<{runs:WorkflowRunSummary[];next?:WorkflowRunCursor;legacyRuns?:RoomChainSummary[];legacyErrorCode?:string}>;
    previewRevision(request: RoomChainScope & {runId: string; branchId: string; invocationId: string; revision: PendingPlanRevision}):
        Promise<RoomWorkflowConfirmation>;
    change(command: RoomWorkflowCommand): Promise<{
        operationId: string; runId: string; branchId: string; snapshotId?: string; disputedEntryIds?: readonly string[];
    }>;
    readBranch(request: RoomChainScope & {runId: string; branchId?: string}): Promise<{
        plan:SubPlanSpec;confirmDigest:string;budget:{limit:number;spent:number;reserved:number;overReservation?:number};
        branches?:Branch[];branch: Branch; invocations: readonly NodeInvocation[]; snapshots: readonly BlackboardSnapshot[];
    }>;
    readEntries(request: RoomChainScope & {invocationId: string; query: Exclude<BoardQuery, {kind: 'fetch_blob_lines'}>}):
        Promise<readonly GuardedBoardEntry[]>;
    fetchBlobLines(request: RoomChainScope & {invocationId: string; blobSha: string; startLine: number; endLine: number}):
        Promise<{lines: readonly string[]; startLine: number; totalLines: number}>;
    commitBlackboardSnapshot(request: RoomChainScope & {invocation: InvocationIdentity; entries: readonly AgentBoardDraft[]}):
        Promise<{operationId: string; snapshotId: string}>;
    submitControlSignal(request: RoomChainScope & {invocation: InvocationIdentity; control: ControlPlaneSignal}):
        Promise<{operationId: string; snapshotId: string}>;
    requestClarification(request: RoomChainScope & {invocation: InvocationIdentity; targetNodeId: string; question: string; budgetCap: number}):
        Promise<{operationId: string; clarificationInvocationId: string}>;
    listAudit(request:RoomChainScope & {runId:string;after?:string;limit?:number;turnId?:string;invocationId?:string;kind?:AuditSpan['kind']}):Promise<readonly AuditSpan[]>;
    readAudit(request: RoomChainScope & {runId: string; spanId: string; withContext?:boolean}): Promise<{
        span: AuditSpan; payload: AuditPayload; context?:{request?:AuditPayload;diff?:WorkflowSnapshotReview['diff']};
    }>;
}

export type RoomWorkflowOperatorPort = Pick<RoomWorkflowPort,
    'inspectSession' | 'preview' | 'previewAppend' | 'previewRevision' | 'readSnapshot' | 'readSource' | 'listRuns' | 'readBranch' | 'readEntries' | 'fetchBlobLines' | 'listAudit' | 'readAudit' | 'change'>;

export interface RoomWorkflowConfirmation {
    readonly confirmDigest: string;
    readonly resolvedPlan: SubPlanSpec;
}

/** Only released by the privileged audit reader after key selection and access checks. */
export interface AuditPayload {
    readonly renderedMessages?: readonly unknown[];
    readonly modelOutput?: unknown;
    readonly actorId?: string;
    readonly renderedPromptHash?: string;
    readonly renderedPromptRef?: string;
    readonly modelParameters?: Readonly<Record<string, unknown>>;
    readonly toolExchange?: {name: string; input: unknown; output: unknown};
    readonly controlSignal?: ControlPlaneSignal;
    readonly forkPoint?: Branch['forkPoint'];
    readonly planRevision?: PendingPlanRevision;
    readonly confirmDigest?: string;
    readonly humanEdits?: readonly HumanBoardEdit[];
    readonly budgetAdjustment?: {previousLimit: number; tokenBudgetLimit: number};
}

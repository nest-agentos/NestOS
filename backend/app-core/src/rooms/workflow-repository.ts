import type {WorkflowSeed,WorkflowSessionBinding,WorkflowSessionCard,WorkflowSnapshotReview,AuditSpan, AuditPayload, AgentBoardDraft, ControlPlaneSignal, GuardedBoardEntry, HumanBoardEdit, InvocationIdentity,
    NodeStatus, SubPlanSpec,RoomWorkflowCommand,WorkflowRunCursor,WorkflowRunSummary} from '@nestos/app-contracts/services';
import type {RoutingView} from '@nestos/llm-swarm';
import type {RoomDocument} from './store';
import type {RoomSummary,RoomWorkflowLink} from '@nestos/app-contracts/services';

export type WorkflowModelBinding=(connection:string,model:string)=>Promise<{provider:string;maxOutput?:number;contextWindow?:number}>;

export type WorkflowModelInput = import('@nestos/llm-tasks').DurableProgramInput;

export type WorkflowTurnState = InvocationIdentity & {rootRunId:string;status:NodeStatus;deadline:number};
export type RevisionApproval=Extract<RoomWorkflowCommand,{kind:'approve'}>;
export type AppendStage=Extract<RoomWorkflowCommand,{kind:'appendStage'}>;
export type ForkDiscussion=Extract<RoomWorkflowCommand,{kind:'forkDiscussion'}>;
export interface WorkflowRepository {
    wakes?: {
        pending(): {operationId:string;runId:string;branchId:string;discussionId:string|null}[];
        acknowledge(op:string): void;
    };
    roomDocument(roomId:string):RoomDocument|undefined;
    roomLink(roomId:string):RoomWorkflowLink|undefined;
    roomSummaries():RoomSummary[];
    adoptedRooms?(ids:string[]):Set<string>;
    enrollDiscussion(op:string,roomData:RoomDocument,plan:SubPlanSpec,confirmation:string,spent:number):void;
    writeRoomDocument(roomId:string,expected:number,roomData:RoomDocument,operationId:string,actor?:string):void;
    openStageRoom(roomId:string,roomData:RoomDocument):void;
    acceptedAppend(command:AppendStage):{snapshotId:string}|undefined;
    appendStage(command:AppendStage,plan:SubPlanSpec,actor:string):{snapshotId:string};
    forkDiscussion(command:ForkDiscussion,actor:string):void;
    rootBranch(run:string):string|undefined;
    externalReceipt(op:string):{taskId?:string;settled:number;sha?:string;body?:string}|undefined;
    externalIntent(row:import('@nestos/app-contracts/services').NodeInvocation,op:string,cap:number,cancel:boolean):{fresh?:boolean;settled?:number;taskId?:string;sha?:string;body?:string}|undefined;
    stageExternal(op:string,sha:string,body:string):void;
    trackExternal(op:string,task:string):void;
    finishExternal(row:import('@nestos/app-contracts/services').NodeInvocation,op:string,cap:number,result:{body?:string;sha?:string;code?:string}):void;
    confirmedPlan(revision:string):SubPlanSpec;
    acceptedSubplan(command:Extract<RoomWorkflowCommand,{kind:'approveSubplan'}>):boolean;
    approveSubplan(command:Extract<RoomWorkflowCommand,{kind:'approveSubplan'}>,child:SubPlanSpec,actor:string):unknown;
    addSupplement(op:string,row:InvocationIdentity,question:string,answer:string,sha:string,parents:string[],citations:string[],author:string,kind:'evidence'|'open_question',citationLines:import('@nestos/app-contracts/services').WorkflowCitationLines[]):{entryId:string;snapshotId:string};
    admitModel(op:string,invocation:string,provider:string,model:string,amount:number):boolean|'settled';
    releaseModel(op:string,used?:number|'undispatched'):void;
    rateWaiting():Set<string>;
    finishGate(row:InvocationIdentity,passed:boolean,revisionTarget?:string):void;
    reconcileScatter(run:string,branch:string):void;
    sessionCards(binding:WorkflowSessionBinding):WorkflowSessionCard[];
    forkWorkflow(op:string,run:string,branch:string,snapshot:string,target:string,actor:string):unknown;
    branches(run:string):import('@nestos/app-contracts/services').Branch[];
    readSnapshot(run:string,branch:string,snapshot:string):WorkflowSnapshotReview;
    readSource(run:string,branch:string,snapshot:string,sha:string,start:number,end:number):{lines:string[];startLine:number;totalLines:number};
    listRuns(after?:WorkflowRunCursor,rootsOnly?:boolean,status?:import('@nestos/app-contracts/services').WorkflowRunFilter,archived?:boolean):{runs:WorkflowRunSummary[];next?:WorkflowRunCursor};
    archiveWorkflow?(op:string,run:string,branch:string,archived:boolean):void;
    acceptedRevision(command:RevisionApproval):boolean;
    approveRevision(command:RevisionApproval,plan:SubPlanSpec,actorId:string):unknown;
    turnState(roomId:string):WorkflowTurnState;
    hasLegacyRoomBudget(invocation:string):boolean;
    audit: {
        record(subject:InvocationIdentity,op:string,kind:AuditSpan['kind'],payload:AuditPayload,turnId?:string):string;
        read(run:string,span:string):{span:AuditSpan;payload:AuditPayload};
        list(run:string,after:string,limit:number,filter?:Partial<Pick<AuditSpan,'turnId'|'kind'|'invocationId'>>):AuditSpan[];
    };
    acceptedStart(op:string,command:unknown): boolean;
    startWorkflow(op: string, run: string, branch: string, plan: SubPlanSpec, digest: string, evidenceIds: readonly string[],command:unknown,inputs?:WorkflowSeed[],binding?:WorkflowSessionBinding,discussion?:RoomDocument): unknown;
    readWorkflow(run: string, branch: string): RoutingView & {confirmDigest:string; createdAt:number;budget:{limit:number;spent:number;reserved:number;overReservation?:number}};
    transition(op: string, invocation: string, from: NodeStatus, to: NodeStatus, code?: string): unknown;
    expire(run:string,branch:string,now?:number): void;
    protect(op:string,run:string,branch:string,invocation:string,action:'pauseRunningNode'|'resumeAuth'):unknown;
    failTurn(invocation:string,phase:string|undefined,code:string,suspend:boolean):boolean;
    recoverFailedTurn(invocation:string,phase:string|undefined):boolean;
    steer(op:string,run:string,branch:string,invocation:string,author:string,edits:readonly HumanBoardEdit[]):unknown;
    cancelWorkflow(op:string,run:string,branch:string,invocation?:string): unknown;
    retryWorkflow(op:string,run:string,branch:string,invocation:string,tokenBudgetLimit?:number): unknown;
    claimInvocation(invocation:string): boolean;
    releaseRevision(run:string,branch:string,invocation:string): boolean;
    approveWorkflow(op: string, run: string, branch: string, invocation: string, snapshot: string, digest: string): unknown;
    applyHumanOverride(op: string, invocation: string, expected: string, author: string, edits: readonly HumanBoardEdit[]): unknown;
    publishDrafts(op: string, sender: InvocationIdentity, author: string, drafts: readonly AgentBoardDraft[],
        blobs: readonly string[]): {operationId:string;snapshotId:string};
    submitControlSignal(op: string, sender: InvocationIdentity, control: ControlPlaneSignal): {operationId:string;snapshotId:string};
    board: {read(invocation: string): GuardedBoardEntry[]};
    verifyEntries(invocation: string, ids: readonly string[]): GuardedBoardEntry[];
    readLines(invocation: string, sha: string, start: number, end: number, shortPage?:boolean): {lines:string[];totalLines:number;startLine:number};
    blobs: {write(bytes: Uint8Array): Promise<string>};
    prepareExchange(round:string, input:WorkflowModelInput,invocation:string,allowRequote?:boolean): Promise<WorkflowModelInput>;
    exchanges(invocation: string, phase?:string): WorkflowExchange[];
    appendExchange(invocation:string,phase:string,index:number,apply:()=>WorkflowExchange): Promise<unknown>;
    pendingHandoffs(branch:string):{op:string;amount:number;phase:string;invocationId:string}[];
    availableBudget(op:string,run:string,peers?:readonly string[],purpose?:'ordinary'|'handoff'):{available:number;waiting:boolean;waitingPeers?:number;reservation?:number};
    reserveBudget(op: string, run: string, tokens: number,sender?:InvocationIdentity,waitForReservations?:boolean,purpose?:'ordinary'|'handoff'): unknown;
    settleBudget(op: string, reservation: string, used: number): unknown;
}
export type WorkflowRepositoryFactory = ((projectId: string) => Promise<WorkflowRepository>) & {pendingProjects?():Promise<string[]>;exists?(projectId:string):Promise<boolean>};

export interface WorkflowExchange {
    message: import('@nestos/llm-context').ChatMessage;
    results: import('@nestos/llm-context').ChatMessage[];
    invalid: boolean;
}

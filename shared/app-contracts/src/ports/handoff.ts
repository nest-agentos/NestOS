export interface BoardScope {sessionId:string;branch:string}
export interface HandoffSelection extends BoardScope {
    suggestedExecution?:{kind:'single-harness'|'swarm-playbook';playbookId?:string};
    replacesDigest?:string;
    deliveryMode?:'source'|'build'|'release';datasetId:string;revision:number;operationId:string;boardId?:string;title?:string;acceptance?:string;
    selectedTaskIndices?:number[];itemIds?:string[];targetKind?:'decision'|'task';
}
export interface HandoffSource {
    system:'nestos-session-blackboard'|'nestos-swarm-snapshot';id:string;branch:string;
    projectId:string;snapshotId:string;revision:number;selected:string[];sha256:string;
}
export interface HandoffProposal {
    startBlocker?:'project'|'automation';
    suggestedPlaybook?:{id:string;title:string};
    requestId:string;digest:string;expiresAt:number;actor:string;origin:'agent'|'human'|'swarm';
    projectId:string;boardId:string;boardTitle:string;boardNumber?:number;boardRevision:number;
    deliveryMode?:'source'|'build'|'release';source:HandoffSource;title:string;content:string;acceptance:string;targetKind:'decision'|'task';
}
export interface HandoffLink {
    intent?:'record'|'start';
    failureCode?:string;
    sourceDigest:string;
    requestId:string;boardId:string;targetKind:'decision'|'task';id:string;digest:string;boardNumber?:number;
}
export interface HandoffStatus extends HandoffLink {number?:number;reference?:string;status:string;title?:string;blocked?:string}
export interface HandoffResponse extends BoardScope {requestId:string;digest:string;action:'confirm'|'dismiss'|'record'|'start'}
export interface SwarmHandoff {
    projectId:string;runId:string;branchId:string;snapshotId:string;invocationId:string;confirmDigest:string;
    boardId:string;operationId:string;
}
export interface HandoffPort {
    linkedBlackboard(boardId:string,itemId:string):Promise<{title:string;revision:number;review:'locked'|'proposed'|'pending'}>;
    previewSwarmTask(input:SwarmTaskChoice):Promise<SwarmTaskPreview>;
    bindSwarmTask(input:SwarmTaskScope,requestId:string,digest:string):Promise<void>;
    swarmTask(input:SwarmTaskScope):Promise<SwarmTaskProjection>;
    handoffTargets():Promise<Array<{id:string;title:string}>>;
    proposeHandoff(input:HandoffSelection):Promise<HandoffProposal>;
    respondHandoff(input:HandoffResponse):Promise<HandoffLink|undefined>;
    linkedStatus(input:BoardScope):Promise<HandoffStatus[]>;
    previewSwarmHandoff(input:SwarmHandoff):Promise<HandoffProposal>;
    confirmSwarmHandoff(input:SwarmHandoff,proposal:Pick<HandoffProposal,'requestId'|'digest'>):Promise<HandoffLink>;
}

export interface SwarmTaskScope {boardId:string;itemId:string}
export interface SwarmTaskChoice extends SwarmTaskScope {
    operationId:string;source:import('./room-chains').RoomChainSource;
    purpose:'research'|'review'|'planning';
}
export interface SwarmTaskPreview {
    requestId:string;digest:string;projectId:string;expiresAt:number;title:string;input:string;
    group:string;models:string[];tokenBudget:number;
}
export interface SwarmTaskProjection {
    projectId:string;runId?:string;branchId?:string;group:string;status:import('./room-chains').NodeStatus;
    invocationId?:string;spent?:number;limit?:number;entries?:Array<{kind:string;title:string}>;
}

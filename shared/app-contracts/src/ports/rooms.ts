export interface RoomTarget {
    kind: 'connection' | 'harness';
    id: string;
    name: string;
}
export interface RoomMember {
    alias: string;
    target: Pick<RoomTarget, 'kind' | 'id'>;
    instructions: string;
}
export interface RoomSettings {
    title: string;
    rules: string;
    members: RoomMember[];
    maxTurns: number;
    tokenBudget: number;
}
export interface RoomSummary {id: string; title: string}
export interface RoomMessage {id: string; speaker: string; text: string}
export interface RoomArtifact {name: string; content: string; author: string}
export type RoomReason = 'ready' | 'running' | 'stopping' | 'paused' | 'concluded' | 'turn-limit'
    | 'budget' | 'usage-unavailable' | 'target-unavailable' | 'interaction' | 'failed' | 'unverified';
export interface RoomView {
    id: string;
    revision: number;
    settings: RoomSettings;
    messages: RoomMessage[];
    artifacts: RoomArtifact[];
    usedTokens: number;
    turns: number;
    reason: RoomReason;
    speaker?: string;
    errorCode?: string;
    activeOperationId?: string;
    operationAccepted?: boolean;
    nativeSession?: {profileId: string; sessionId: string};
}
export interface RoomScope {projectId: string; roomId: string; operationId: string}
export type RoomChange = RoomScope & (
    | {kind: 'save'; revision: number; settings: RoomSettings}
    | {kind: 'send'; text: string; speaker?: string; referenceDigest?: string}
    | {kind: 'pause'; expectedExecutionRef?: string}
    | {kind: 'verify'}
    | {kind: 'artifact'; revision: number; name: string; content: string}
);

export interface RoomMention {
    kind: import('../session/chat-references').ChatReference['kind'] | RoomTarget['kind'];
    id: string;
    label: string;
    insertText: string;
    brief?: boolean;
}
export interface RoomReferencePreview {
    digest: string;
    items: Array<{
        reference: import('../session/chat-references').ChatReference;
        title: string;
        markdown: string;
        truncated: boolean;
        branch?: string;
        head?: string;
    }>;
}

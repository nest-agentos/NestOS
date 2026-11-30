export type RoomSpeakingMode = 'handoff' | 'round-robin' | 'moderator' | 'parallel';
export type RoomConclusionPolicy = 'any' | 'moderator-only' | 'turn-limit-only';
export type RoomMemberRole = 'participant' | 'moderator';
export type RoomMemberTier = 'fast' | 'standard' | 'optimal';

export interface RoomTargetModel {
    id: string;
    label: string;
    reasoningEfforts: Array<{id: string; label: string}>;
}
export interface RoomTarget {
    kind: 'connection' | 'harness';
    id: string;
    name: string;
    models?: RoomTargetModel[];
    defaultModelId?: string;
    defaultReasoningEffort?: string;
}
export interface RoomMember {
    alias: string;
    target: Pick<RoomTarget, 'kind' | 'id'>;
    instructions: string;
    role?: RoomMemberRole;
    avatar?: string;
    modelId?: string;
    reasoningEffort?: string;
    tier?: RoomMemberTier;
    maxOutputTokens?: number;
}
export interface RoomSettings {
    title: string;
    rules: string;
    members: RoomMember[];
    maxTurns: number;
    tokenBudget: number;
    speakingMode?: RoomSpeakingMode;
    conclusionPolicy?: RoomConclusionPolicy;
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

export type RoomMention = import('../session/chat-references').ChatMention;
export interface RoomReferencePreview {
    digest: string;
    items: import('../session/chat-references').ChatReferenceItem[];
}

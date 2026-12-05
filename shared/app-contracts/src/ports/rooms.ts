export type RoomSpeakingMode = 'handoff' | 'round-robin' | 'moderator' | 'parallel';
export type RoomConclusionPolicy = 'any' | 'moderator-only' | 'turn-limit-only';
export type RoomMemberRole = 'participant' | 'moderator';
export type RoomMemberTier = 'fast' | 'standard' | 'optimal';
export const ROOM_MAX_OUTPUT_TOKENS = 16_384;

export interface RoomTargetModel {
    id: string;
    label: string;
    reasoningEfforts: Array<{id: string; label: string}>;
}
export interface RoomTarget {
    kind: 'connection' | 'harness';
    id: string;
    name: string;
    providerId?: string;
    isDefault?: boolean;
    models?: RoomTargetModel[];
    defaultModelId?: string;
    defaultReasoningEffort?: string;
    /** Effective model IDs including connection-tier fallbacks. */
    tierModelIds?: Partial<Record<RoomMemberTier, string>>;
    configuredTiers?: RoomMemberTier[];
}
export interface RoomMember {
    alias: string;
    displayName?: string;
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
export interface RoomSummary {id: string; title: string; createdAt?: number; updatedAt?: number; activityAt?: number; archivedAt?: number; archiveExpiresAt?: number}
export interface RoomSettingsVersion {id: string; createdAt: number; name?: string}
export type RoomRecoveryRequest = {operationId: string} & (
    | {kind: 'projects'}
    | {kind: 'rooms'; projectId: string}
    | {kind: 'settings'; projectId: string; roomId: string; versionId?: string}
);
export type RoomRecoveryView =
    | {kind: 'projects'; projects: {id: string; name: string}[]}
    | {kind: 'rooms'; rooms: RoomSummary[]}
    | {kind: 'settings'; revision: number; versions: RoomSettingsVersion[]; busy: boolean;
       comparison?: {current: RoomSettings; previous: RoomSettings; unavailableMembers: string[];
           targets: Pick<RoomTarget, 'id' | 'kind' | 'name'>[]}};
export type RoomRecoveryChange = Omit<RoomScope, 'branchId'> & {revision: number} & (
    | {kind: 'backup'; name: string}
    | {kind: 'restore'; versionId: string}
);
export interface RoomRecoveryReceipt {revision: number}
export interface RoomMessage {
    id: string;
    speaker: string;
    text: string;
    durationMs?: number;
    tokens?: number;
    createdAt?: number;
}
export interface RoomArtifact {name: string; content: string; author: string}
export type RoomReason = 'ready' | 'running' | 'stopping' | 'paused' | 'concluded' | 'turn-limit'
    | 'budget' | 'usage-unavailable' | 'target-unavailable' | 'interaction' | 'failed' | 'unverified';
export interface RoomBranchSummary {
    id: string;
    name: string;
    parentBranchId?: string;
    forkMessageId?: string;
    createdAt: number;
    updatedAt: number;
    messageCount: number;
    artifactCount: number;
    usedTokens: number;
    reason: RoomReason;
}
export interface RoomProgress {
    visited: string[];
    queued: string[];
    synthesizer?: string;
    synthesizing?: boolean;
}
export interface RoomView {
    archiveAvailable?: boolean;
    archivedAt?: number;
    id: string;
    createdAt?: number;
    updatedAt?: number;
    revision: number;
    settings: RoomSettings;
    messages: RoomMessage[];
    artifacts: RoomArtifact[];
    usedTokens: number;
    turns: number;
    reason: RoomReason;
    speaker?: string;
    activeSpeakers?: string[];
    errorCode?: string;
    activeOperationId?: string;
    operationAccepted?: boolean;
    nativeSession?: {profileId: string; sessionId: string};
    activeBranchId?: string;
    branches?: RoomBranchSummary[];
    progress?: RoomProgress;
}
export interface RoomScope {projectId: string; roomId: string; operationId: string; branchId?: string}
export type RoomChange = RoomScope & (
    | {kind: 'save'; revision: number; settings: RoomSettings}
    | {kind: 'send'; text: string; speaker?: string; referenceDigest?: string}
    | {kind: 'continue'; speaker?: string}
    | {kind: 'summarize'; speaker?: string}
    | {kind: 'pause'; expectedExecutionRef?: string}
    | {kind: 'verify'}
    | {kind: 'archive'}
    | {kind: 'unarchive'}
    | {kind: 'artifact'; revision: number; name: string; content: string}
    | {kind: 'branch.create'; revision: number; name?: string; inheritArtifacts?: boolean; forkMessageId?: string}
    | {kind: 'branch.switch'; revision: number; branchId: string}
    | {kind: 'branch.rename'; revision: number; branchId: string; name: string}
    | {kind: 'branch.delete'; revision: number; branchId: string}
);

export type RoomMention = import('../session/chat-references').ChatMention;
export interface RoomReferencePreview {
    digest: string;
    items: import('../session/chat-references').ChatReferenceItem[];
}

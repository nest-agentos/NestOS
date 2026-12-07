/** Wire types for existing linear runs during the v4 migration. */
import type {RoomSettings} from './rooms';

export type RoomChainSource =
    | {kind: 'room'; id: string}
    | {kind: 'group'; id: string; revision: number}
    | {kind: 'template'; id: string; settings: RoomSettings};

export interface RoomChainStageDraft {
    source: RoomChainSource;
    connectionId?: string;
    checkpoint?: boolean;
    members?: RoomSettings['members'];
}

export interface RoomChainPlan {
    title: string;
    input: string;
    stages: RoomChainStageDraft[];
}

export interface RoomChainStagePlan {
    title: string;
    settings: RoomSettings;
    checkpoint: boolean;
    targets: Array<{name: string; model: string; providerId?: string}>;
}

export interface RoomChainConfirmation {
    digest: string;
    stages: RoomChainStagePlan[];
}

export interface RoomChainStage {
    title: string;
    roomId?: string;
    status: 'pending' | 'waiting' | 'running' | 'blocked' | 'completed';
    errorCode?: string;
    board?: {digest: string; bytes: number};
}

export interface RoomChainSummary {
    id: string;
    title: string;
    updatedAt: number;
    admitted: boolean;
    stages: RoomChainStage[];
}

export type RoomChainScope = {projectId: string; operationId: string};
export type RoomChainRead = RoomChainScope & (
    | {kind: 'list'}
    | {kind: 'read'; id: string}
    | {kind: 'preview'; plan: RoomChainPlan}
    | {kind: 'artifact'; id: string; stage?: number; offset?: number}
);
export type RoomChainReadResult =
    | {kind: 'list'; runs: RoomChainSummary[]}
    | {kind: 'read'; run: RoomChainSummary}
    | {kind: 'preview'; confirmation: RoomChainConfirmation}
    | {kind: 'artifact'; text: string; nextOffset?: number};
export type RoomChainChange = RoomChainScope & (
    | {kind: 'start'; id: string; plan: RoomChainPlan; digest: string}
    | {kind: 'continue'; id: string; stage: number}
);

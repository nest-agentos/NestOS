export const sessionMonitorLimit = 24;
export const sessionMonitorBatchSize = 6;

type RecentOrder = {phase?: string; activityAt?: number; path: string};

export function compareRecentSessions(a: RecentOrder, b: RecentOrder, blockedFirst = true): number {
    const priority = blockedFirst ? Number(b.phase === 'blocked') - Number(a.phase === 'blocked') : 0;
    return priority || (b.activityAt ?? 0) - (a.activityAt ?? 0) || a.path.localeCompare(b.path);
}

export interface SessionMonitorInterest {
    sessionId: string;
    before?: string;
    branch?: string;
}

export type SessionMonitorPhase =
    | 'waiting-approval'
    | 'waiting-input'
    | 'blocked'
    | 'waiting'
    | 'running'
    | 'paused'
    | 'failed'
    | 'completed'
    | 'cancelled'
    | 'idle';

export type SessionMonitorActivity = 'working' | 'reasoning' | 'tool' | 'responding' | 'compacting';

export interface SessionMonitorPage {
    title: string;
    branch: string;
    output: {id: string; text: string}[];
    before?: string;
    phase: SessionMonitorPhase;
    activity?: SessionMonitorActivity;
    activityAt?: number;
    blackboard?: {count: number; revision: number; updatedAt: number};
    wait?: {since?: number; reason: 'approval' | 'input' | 'program-unavailable' | 'effect-indeterminate'};
    pending?: {approval?: number; input?: number; blocked?: number};
}

export type SessionMonitorResult = {sessionId: string} & ({page: SessionMonitorPage} | {code: string});

export interface RecentProjectSession {
    harnessKind?: string;
    path: string;
    title: string;
    projectId: string;
    createdAt?: number;
    activityAt: number;
    phase?: SessionMonitorPhase;
    harnessLabel?: string;
}

export interface RecentProjectSessions {
    sessions: RecentProjectSession[];
    failures: {projectId: string; code: string}[];
}

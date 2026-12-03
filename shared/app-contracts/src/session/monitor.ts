export const sessionMonitorLimit = 24;
export const sessionMonitorBatchSize = 6;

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
    pending?: {approval?: number; input?: number; blocked?: number};
}

export type SessionMonitorResult = {sessionId: string} & ({page: SessionMonitorPage} | {code: string});

export interface RecentProjectSession {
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

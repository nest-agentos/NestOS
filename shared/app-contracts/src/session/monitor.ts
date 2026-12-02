export const sessionMonitorLimit = 24;
export const sessionMonitorBatchSize = 6;

export interface SessionMonitorInterest {
    sessionId: string;
    before?: string;
    branch?: string;
}

export interface SessionMonitorPage {
    title: string;
    branch: string;
    output: {id: string; text: string}[];
    before?: string;
    phase: 'running' | 'waiting' | 'failed' | 'idle';
}

export type SessionMonitorResult = {sessionId: string} & ({page: SessionMonitorPage} | {code: string});

export interface RecentProjectSession {
    path: string;
    title: string;
    projectId: string;
    activityAt: number;
}

export interface RecentProjectSessions {
    sessions: RecentProjectSession[];
    failures: {projectId: string; code: string}[];
}

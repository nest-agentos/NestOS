import {sessionMonitorLimit} from '@nestos/app-contracts';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {createModuleLogger} from '@nestos/common';

export const SESSION_MONITOR_STATE_DOCUMENT = 'nestos_session_monitor_v1';

export interface SavedMonitoredSession {
    sessionId: string;
    path: string;
    title: string;
    projectId?: string;
    projectName?: string;
    harnessLabel?: string;
    activityAt?: number;
}

export interface SessionMonitorState {
    projectIds: string[];
    sessions: SavedMonitoredSession[];
    dense?: boolean;
    attentionFirst?: boolean;
}

const log = createModuleLogger('session-monitor');
type DocumentPort = Partial<Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'>>;

function sanitizeSession(raw: unknown): SavedMonitoredSession | undefined {
    if (!raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    if (typeof item.sessionId !== 'string' || !item.sessionId || typeof item.path !== 'string' || !item.path) return;
    return {
        sessionId: item.sessionId,
        path: item.path,
        title: typeof item.title === 'string' && item.title ? item.title : item.sessionId,
        ...(typeof item.projectId === 'string' && item.projectId ? {projectId: item.projectId} : {}),
        ...(typeof item.projectName === 'string' && item.projectName ? {projectName: item.projectName} : {}),
        ...(typeof item.harnessLabel === 'string' && item.harnessLabel ? {harnessLabel: item.harnessLabel} : {}),
        ...(typeof item.activityAt === 'number' && Number.isFinite(item.activityAt) ? {activityAt: item.activityAt} : {}),
    };
}

function sanitizeState(raw: unknown): SessionMonitorState {
    if (!raw || typeof raw !== 'object') return {projectIds: [], sessions: []};
    const data = raw as Record<string, unknown>;
    const projectIds = Array.isArray(data.projectIds)
        ? [...new Set(data.projectIds.filter((id): id is string => typeof id === 'string' && !!id))]
        : [];
    const seen = new Set<string>();
    const sessions: SavedMonitoredSession[] = [];
    if (Array.isArray(data.sessions)) {
        for (const entry of data.sessions) {
            const parsed = sanitizeSession(entry);
            if (!parsed || seen.has(parsed.sessionId)) continue;
            seen.add(parsed.sessionId);
            sessions.push(parsed);
            if (sessions.length >= sessionMonitorLimit) break;
        }
    }
    return {
        projectIds,
        sessions,
        ...(typeof data.dense === 'boolean' ? {dense: data.dense} : {}),
        ...(typeof data.attentionFirst === 'boolean' ? {attentionFirst: data.attentionFirst} : {}),
    };
}

/** Lazy host persistence for monitored sessions; never reads during initial workspace boot. */
export class SessionMonitorStateStore {
    private cached?: SessionMonitorState;
    private loading?: Promise<SessionMonitorState>;

    constructor(private readonly backend: DocumentPort) {}

    async load(): Promise<SessionMonitorState> {
        if (this.cached) return structuredClone(this.cached);
        if (!this.backend.readUiDocuments) return this.cached = {projectIds: [], sessions: []};
        this.loading ??= this.backend.readUiDocuments([SESSION_MONITOR_STATE_DOCUMENT])
            .then(records => {
                const parsed = sanitizeState(records?.[SESSION_MONITOR_STATE_DOCUMENT]);
                this.cached = parsed;
                return parsed;
            })
            .catch(error => {
                log.warn('session-monitor.state', {stage: 'load', result: 'failure', code: String((error as {code?: unknown})?.code ?? 'STATE_READ_FAILED')});
                return this.cached ?? {projectIds: [], sessions: []};
            })
            .finally(() => {this.loading = undefined;});
        return structuredClone(await this.loading);
    }

    async save(next: SessionMonitorState): Promise<void> {
        const clean = sanitizeState(next);
        this.cached = clean;
        if (!this.backend.writeUiDocuments) return;
        try {
            await this.backend.writeUiDocuments({[SESSION_MONITOR_STATE_DOCUMENT]: clean});
        } catch (error) {
            log.warn('session-monitor.state', {stage: 'save', result: 'failure', code: String((error as {code?: unknown})?.code ?? 'STATE_WRITE_FAILED')});
        }
    }
}

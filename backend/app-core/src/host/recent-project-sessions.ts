import {readActiveProjectSessions} from './active-project-sessions';
import {projectConversationsPath, resolveBrowserTarget} from '@nestos/app-contracts';
import type {LocalApplicationServices, RecentProjectSession, RecentProjectSessions, ProjectFolder, SessionMonitorPhase} from '@nestos/app-contracts/services';
import type {HarnessObservation} from '@nestos/cells-driver';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import {createSessionBrowser} from '../session/session-browser';
import {RemoteSessionProjection} from '../session/remote-session-projection';
import {readConversationPage} from '../projects/conversation-page';
import {mergeNativeMonitorState, phaseFromLocalActivity} from './session-monitor';

const log = createModuleLogger('recent-project-sessions');
const resultLimit = 50;
const nativeActivityLimit = 200;
const sessionPickerDeadlineMs = 3200;

export type RecentNativeProjectSessions = RecentProjectSessions & {hasMore: boolean; scanned: number};

export async function readRecentNativeProjectSessions(projects: LocalApplicationServices['projects'], project: ProjectFolder,
    minimumActivityAt: number, signal: AbortSignal): Promise<RecentNativeProjectSessions> {
    const projection = new RemoteSessionProjection(projects);
    const timeline = await projection.timeline(project, undefined, resultLimit + 1, {includeControls: false, signal});
    try {
        const page = await readConversationPage(timeline.sources, undefined, nativeActivityLimit, minimumActivityAt);
        return {
            sessions: page.nodes.map(row => ({path: row.path, title: String(row.metadata.title ?? row.name), projectId: project.project.id,
                createdAt: row.createdAt > 0 ? row.createdAt : undefined,
                ...rowPhase(row, 'remote'), ...(typeof row.metadata.harnessKind === 'string' && {harnessKind: row.metadata.harnessKind}),
                harnessLabel: typeof row.metadata.harnessLabel === 'string' ? row.metadata.harnessLabel : undefined})),
            failures: page.errors.map(({error}) => ({projectId: project.project.id,
                code: signal.aborted ? 'ETIMEDOUT' : recentSessionErrorCode(error)})),
            hasMore: page.hasMore,
            scanned: page.scanned,
        };
    } finally {await timeline.close();}
}

function recentSessionErrorCode(error: unknown): string {
    const code = (error as {code?: unknown} | undefined)?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'RECENT_SESSIONS_READ_FAILED';
}

export async function readRecentProjectSessions(services: LocalApplicationServices, projectIds: string[],
    options?: {summaryOnly?: true; activeOnly?: true; recentOverview?: true}): Promise<RecentProjectSessions> {
    if (!Array.isArray(projectIds) || !projectIds.length || projectIds.some(id => typeof id !== 'string' || !id || id.length > 256))
        throw new FSError('EINVAL', 'Invalid project selection');
    if (options?.recentOverview === true) return readActiveProjectSessions(services, projectIds, true);
    if (options?.activeOnly === true) return readActiveProjectSessions(services, projectIds);
    const projects = new Map((await services.projects.list()).map(item => [item.project.id, item]));
    const deadline = options?.summaryOnly === true ? AbortSignal.timeout(sessionPickerDeadlineMs) : undefined;
    const browser = await createSessionBrowser({repository: services.sessionRepository, projects: services.projects,
        files: services.sessionFiles, kernel: services.kernel.kernel,
        ...(deadline && {conversationList: {includeControls: false as const, signal: deadline}})});
    try {
        const result: RecentProjectSessions = {sessions: [], failures: []};
        const selected = [...new Set(projectIds)];
        for (let start = 0; start < selected.length; start += 4) {
            const pages = await Promise.all(selected.slice(start, start + 4).map(id => readProject(services, browser.fs, id, projects.get(id), deadline)));
            for (const page of pages) {
                result.sessions.push(...page.sessions);
                result.failures.push(...page.failures);
            }
            result.sessions = newest(result.sessions);
        }
        return result;
    } finally {await browser.dispose();}
}

function newest(rows: RecentProjectSession[]): RecentProjectSession[] {
    rows.sort((a, b) => b.activityAt - a.activityAt || a.path.localeCompare(b.path));
    const unique = new Map<string, RecentProjectSession>();
    for (const row of rows) if (!unique.has(row.path)) unique.set(row.path, row);
    return [...unique.values()].slice(0, resultLimit);
}

function rowPhase(row: FSNode, kind: 'session' | 'remote', observation?: HarnessObservation): {phase?: SessionMonitorPhase; activityAt: number} {
    const meta = row.metadata;
    if (kind === 'session') {
        return {phase: meta.sessionActivity ? phaseFromLocalActivity(meta.sessionActivity) : undefined, activityAt: row.modifiedAt};
    }
    if (!observation && meta.remoteStatus === undefined && meta.remoteLastResult === undefined && meta.remoteStatusDetails === undefined) {
        return {activityAt: row.modifiedAt};
    }
    const merged = mergeNativeMonitorState({
        status: typeof meta.remoteStatus === 'string' ? meta.remoteStatus : null,
        lastTurnResult: typeof meta.remoteLastResult === 'string' ? meta.remoteLastResult : null,
        updatedAt: row.modifiedAt,
        statusDetails: meta.remoteStatusDetails as {activeFlags?: readonly string[]} | null | undefined,
    }, observation);
    return {phase: merged.phase, activityAt: merged.activityAt ?? row.modifiedAt};
}

async function readProject(services: LocalApplicationServices, fs: IFileSystem, projectId: string, project?: ProjectFolder,
    summaryDeadline?: AbortSignal): Promise<RecentProjectSessions> {
    const operationId = randomUUID(), started = performance.now();
    try {
        if (!project) throw new FSError('ENOENT', 'Project unavailable');
        const status = summaryDeadline ? undefined : services.projects.remoteMounts?.sessionStatus;
        const hasRemote = !!status && (services.projects.remoteMounts?.list(projectId) ?? []).some(mount => mount.at === '/' && mount.serverProjectId);
        const [rows] = await Promise.all([
            fs.driver.getChildren(projectConversationsPath(project.path)),
            hasRemote ? status.read?.(projectId).catch(() => {}) : Promise.resolve(),
        ]);
        const sessions = rows.flatMap(row => {
            const path = row.metadata.navigationTarget;
            if (typeof path !== 'string' || row.metadata._disabled) return [];
            const target = resolveBrowserTarget(path);
            if (target.kind !== 'session' && !(target.kind === 'remote' && target.nativeSessionId)) return [];
            const observation = target.kind === 'remote' && target.profileId && target.nativeSessionId
                ? status?.get(projectId, target.profileId, target.nativeSessionId) : undefined;
            const {phase, activityAt} = rowPhase(row, target.kind, observation);
            const harnessLabel = target.kind === 'remote' && typeof row.metadata.harnessLabel === 'string' ? row.metadata.harnessLabel : undefined;
            return [{path, title: String(row.metadata.title ?? row.name), projectId, activityAt,
                ...(row.createdAt > 0 ? {createdAt: row.createdAt} : {}),
                ...(target.kind === 'remote' && typeof row.metadata.harnessKind === 'string' && {harnessKind: row.metadata.harnessKind}),
                ...(phase ? {phase} : {}), ...(harnessLabel ? {harnessLabel} : {})}];
        });
        const partial = rows.some(row => row.metadata._disabled);
        const code = summaryDeadline?.aborted ? 'ETIMEDOUT' : 'CONVERSATION_SOURCE_UNAVAILABLE';
        log.debug('recent-project-sessions.read', {operationId, stage: 'timeline', result: partial ? 'partial' : 'success',
            ...(partial ? {code} : {}), count: sessions.length, durationMs: Math.round(performance.now() - started)});
        return {sessions, failures: partial ? [{projectId, code}] : []};
    } catch (error) {
        const code = error instanceof FSError ? error.code : 'RECENT_SESSIONS_READ_FAILED';
        log.warn('recent-project-sessions.read', {operationId, stage: 'timeline', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        return {sessions: [], failures: [{projectId, code}]};
    }
}

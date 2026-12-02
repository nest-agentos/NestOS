import {projectConversationsPath, resolveBrowserTarget} from '@nestos/app-contracts';
import type {LocalApplicationServices, RecentProjectSession, RecentProjectSessions, ProjectFolder, SessionMonitorPhase} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import {createSessionBrowser} from '../session/session-browser';
import {phaseFromLocalActivity, phaseFromNativeSession} from './session-monitor';

const log = createModuleLogger('recent-project-sessions');
const resultLimit = 50;

export async function readRecentProjectSessions(services: LocalApplicationServices, projectIds: string[]): Promise<RecentProjectSessions> {
    if (!Array.isArray(projectIds) || !projectIds.length || projectIds.some(id => typeof id !== 'string' || !id || id.length > 256))
        throw new FSError('EINVAL', 'Invalid project selection');
    const projects = new Map((await services.projects.list()).map(item => [item.project.id, item]));
    const browser = await createSessionBrowser({repository: services.sessionRepository, projects: services.projects,
        files: services.sessionFiles, kernel: services.kernel.kernel});
    try {
        const result: RecentProjectSessions = {sessions: [], failures: []};
        const selected = [...new Set(projectIds)];
        for (let start = 0; start < selected.length; start += 4) {
            const pages = await Promise.all(selected.slice(start, start + 4).map(id => readProject(browser.fs, id, projects.get(id))));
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

function rowPhase(row: FSNode, kind: 'session' | 'remote'): SessionMonitorPhase | undefined {
    const meta = row.metadata;
    if (kind === 'session') {
        if (!meta.sessionActivity) return undefined;
        return phaseFromLocalActivity(meta.sessionActivity);
    }
    if (meta.remoteStatus === undefined && meta.remoteLastResult === undefined && meta.remoteStatusDetails === undefined) return undefined;
    return phaseFromNativeSession({
        status: typeof meta.remoteStatus === 'string' ? meta.remoteStatus : null,
        lastTurnResult: typeof meta.remoteLastResult === 'string' ? meta.remoteLastResult : null,
        statusDetails: meta.remoteStatusDetails as {activeFlags?: readonly string[]} | null | undefined,
    });
}

async function readProject(fs: IFileSystem, projectId: string, project?: ProjectFolder): Promise<RecentProjectSessions> {
    const operationId = randomUUID(), started = performance.now();
    try {
        if (!project) throw new FSError('ENOENT', 'Project unavailable');
        const rows = await fs.driver.getChildren(projectConversationsPath(project.path));
        const sessions = rows.flatMap(row => {
            const path = row.metadata.navigationTarget;
            if (typeof path !== 'string' || row.metadata._disabled) return [];
            const target = resolveBrowserTarget(path);
            if (target.kind !== 'session' && !(target.kind === 'remote' && target.nativeSessionId)) return [];
            const phase = rowPhase(row, target.kind);
            const harnessLabel = target.kind === 'remote' && typeof row.metadata.harnessLabel === 'string' ? row.metadata.harnessLabel : undefined;
            return [{path, title: String(row.metadata.title ?? row.name), projectId, activityAt: row.modifiedAt,
                ...(phase ? {phase} : {}), ...(harnessLabel ? {harnessLabel} : {})}];
        });
        const partial = rows.some(row => row.metadata._disabled);
        const code = 'CONVERSATION_SOURCE_UNAVAILABLE';
        log.debug('recent-project-sessions.read', {operationId, stage: 'timeline', result: partial ? 'partial' : 'success',
            ...(partial ? {code} : {}), count: sessions.length, durationMs: Math.round(performance.now() - started)});
        return {sessions, failures: partial ? [{projectId, code}] : []};
    } catch (error) {
        const code = error instanceof FSError ? error.code : 'RECENT_SESSIONS_READ_FAILED';
        log.warn('recent-project-sessions.read', {operationId, stage: 'timeline', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        return {sessions: [], failures: [{projectId, code}]};
    }
}

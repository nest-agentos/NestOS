import {compareRecentSessions, folderBrowserPath, resolveBrowserTarget, sessionMonitorLimit, tagAttention} from '@nestos/app-contracts';
import type {LocalApplicationServices, ProjectFolder, RecentProjectSession, RecentProjectSessions} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError, type FSNode} from '@nestos/vfs-core';
import type {ConversationSource} from '../projects/conversation-page';
import {projectSessionGroups} from '../projects/project-session-groups';
import {isRoomExecutionSession} from '../rooms/execution-session';
import {RemoteSessionProjection} from '../session/remote-session-projection';
import {isManagementFolder} from '../superadmin/session-access';
import {mapConcurrent} from '../utils/map-concurrent';
import {mergeNativeMonitorState, phaseFromLocalActivity} from './session-monitor';

const log = createModuleLogger('active-project-sessions');
const pageSize = 50;
const priority = {attention: 0, running: 1, failed: 2, idle: 3};
type Context = {recentOverview: boolean; services: LocalApplicationServices; result: RecentProjectSessions; signal: AbortSignal; scanned: number};

function recordFailure(ctx: Context, projectId: string, error: unknown) {
    const raw = (error as {code?: unknown})?.code;
    const code = ctx.signal.aborted ? 'ETIMEDOUT' : typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw)
        ? raw : 'ACTIVE_SESSION_READ_FAILED';
    if (!ctx.result.failures.some(item => item.projectId === projectId && item.code === code))
        ctx.result.failures.push({projectId, code});
}

function collect(ctx: Context, rows: Array<RecentProjectSession | undefined>) {
    const sessions = ctx.result.sessions;
    for (const row of rows) {
        if (row && (ctx.recentOverview || tagAttention(row.phase) !== 'idle') && !sessions.some(item => item.path === row.path)) sessions.push(row);
    }
    sessions.sort(ctx.recentOverview ? compareRecentSessions : (a, b) => priority[tagAttention(a.phase)] - priority[tagAttention(b.phase)]
        || b.activityAt - a.activityAt || a.path.localeCompare(b.path));
    // One extra match lets the client distinguish exactly full from truncated.
    sessions.splice(sessionMonitorLimit + 1);
}

async function localSessions(ctx: Context, projectId: string, folder: string) {
    let cursor: string | undefined;
    const {sessionRepository, kernel} = ctx.services;
    const read = kernel.kernel.sessionActivity?.bind(kernel.kernel);
    if (!read) throw new FSError('ECAPABILITY', 'Session activity unavailable');
    do {
        ctx.signal.throwIfAborted();
        const page = await sessionRepository.listSummaryPage(folder, {cursor, limit: pageSize, rootsOnly: ctx.recentOverview, includeParentTitles: false});
        ctx.scanned += page.items.length;
        const ids = page.items.filter(item => item.archivedAt === undefined && !isRoomExecutionSession(item.id)
            && !(ctx.recentOverview && item.parentSessionId)).map(item => item.id);
        const activities = ids.length ? await kernel.kernel.sessionActivityPage?.(ids).catch(() => undefined) : undefined;
        const rows = await mapConcurrent(page.items, 4, async item => {
            if (ctx.recentOverview && item.parentSessionId) return;
            if (item.archivedAt !== undefined || isRoomExecutionSession(item.id)) return;
            ctx.signal.throwIfAborted();
            try {
                const activity = activities?.get(item.id) ?? await read(item.id).catch(error => {
                    if (ctx.recentOverview && ['ENOENT', 'SESSION_NOT_FOUND'].includes(error?.code)) return undefined;
                    throw error;
                });
                const phase = phaseFromLocalActivity(activity);
                return {projectId, path: folderBrowserPath(folder) + '/' + item.id, title: item.title, phase,
                    activityAt: ctx.recentOverview ? Math.max(activity?.lastActivityAt ?? 0, item.updatedAt) : activity?.lastActivityAt ?? item.updatedAt, createdAt: item.createdAt};
            } catch (error) {
                if ((error as {code?: string})?.code !== 'SESSION_NOT_FOUND') recordFailure(ctx, projectId, error);
            }
        });
        collect(ctx, rows);
        cursor = page.nextCursor;
    } while (cursor);
}

function nativeRow(ctx: Context, projectId: string, row: FSNode): RecentProjectSession | undefined {
    const target = resolveBrowserTarget(row.path), meta = row.metadata;
    if (ctx.recentOverview && (meta.remoteParentSessionId || (meta.remoteSubagent as {parentSessionId?: string} | undefined)?.parentSessionId)) return;
    if (target.kind !== 'remote' || !target.nativeSessionId || !target.profileId || target.archived) return;
    const observation = ctx.services.projects.remoteMounts?.sessionStatus?.get(projectId, target.profileId, target.nativeSessionId);
    const {phase, activityAt} = mergeNativeMonitorState({
        status: meta.remoteStatus as string | undefined, lastTurnResult: meta.remoteLastResult as string | undefined,
        statusDetails: meta.remoteStatusDetails as {activeFlags?: string[]} | undefined, updatedAt: row.modifiedAt,
    }, observation);
    return {projectId, path: row.path, title: String(meta.title ?? row.name), phase, activityAt: activityAt ?? row.modifiedAt,
        ...(typeof meta.harnessKind === 'string' && {harnessKind: meta.harnessKind}),
        ...(typeof meta.harnessLabel === 'string' && {harnessLabel: meta.harnessLabel})};
}

async function nativeSessions(ctx: Context, projectId: string, source: ConversationSource) {
    let cursor: string | undefined;
    do {
        ctx.signal.throwIfAborted();
        const page = await source.read(cursor);
        ctx.scanned += page.nodes.length;
        collect(ctx, page.nodes.map(row => nativeRow(ctx, projectId, row)));
        if (page.nextCursor && page.nextCursor === cursor) throw new FSError('EINVAL', 'Repeated session cursor');
        cursor = page.nextCursor;
    } while (cursor);
}

async function readNative(ctx: Context, project: ProjectFolder) {
    const projection = new RemoteSessionProjection(ctx.services.projects);
    const timeline = await projection.timeline(project, undefined, pageSize, {includeControls: false, signal: ctx.signal});
    try {
        await mapConcurrent(timeline.sources, 2, source => nativeSessions(ctx, project.project.id, source)
            .catch(error => recordFailure(ctx, project.project.id, error)));
    } finally {await timeline.close();}
}

async function readSources(ctx: Context, ids: string[]) {
    const folders = await ctx.services.sessionRepository.listFolders();
    const projects = await ctx.services.projects.list(folders);
    const allowed = new Map(projects.map(project => [project.project.id, project]));
    const groups = projectSessionGroups(folders, projects.map(project => project.path));
    const reads: Array<() => Promise<void>> = [];
    for (const id of new Set(ids)) {
        const project = allowed.get(id);
        if (!project) {recordFailure(ctx, id, {code: 'ENOENT'}); continue;}
        if (isManagementFolder(project.path)) continue;
        for (const folder of groups.get(project.path) ?? []) {
            if (!isManagementFolder(folder)) reads.push(() => localSessions(ctx, id, folder).catch(error => recordFailure(ctx, id, error)));
        }
        reads.push(() => readNative(ctx, project).catch(error => recordFailure(ctx, id, error)));
    }
    await mapConcurrent(reads, 4, run => run());
}

export async function readActiveProjectSessions(services: LocalApplicationServices, ids: string[], recentOverview = false): Promise<RecentProjectSessions> {
    const operationId = randomUUID(), started = performance.now();
    const ctx: Context = {recentOverview, services, signal: AbortSignal.timeout(3200), result: {sessions: [], failures: []}, scanned: 0};
    try {
        await readSources(ctx, ids);
        const {sessions, failures} = ctx.result;
        log.debug('session-monitor.active', {operationId, stage: 'discover', result: failures.length ? 'partial' : 'success',
            code: failures[0]?.code, count: sessions.length, scanned: ctx.scanned, durationMs: Math.round(performance.now() - started)});
        return ctx.result;
    } catch (error) {
        recordFailure(ctx, '', error);
        log.warn('session-monitor.active', {operationId, stage: 'discover', result: 'failure',
            code: ctx.result.failures.at(-1)?.code, durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}

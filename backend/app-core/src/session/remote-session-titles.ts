import {createModuleLogger, harnessSessionDisplayTitle, randomUUID, t} from '@nestos/common';
import {parseSessionRoute, resolveBrowserTarget} from '@nestos/app-contracts';
import type {HarnessClient, HarnessProfile, HarnessSession} from '@nestos/cells-driver';
import {FSError, type OperationOptions} from '@nestos/vfs-core';
import {BrowserReadContext} from './browser-read-context';
import type {SessionBrowserDependencies} from './session-browser';

const log = createModuleLogger('remote-session-titles');
interface TabTarget {
    path: string; folder: string; profileId: string; sessionId: string; archived?: boolean; cursor?: string;
}
type ReadOptions = OperationOptions & {operationId?: string};

function groupTargets(targets: TabTarget[], keyFor: (target: TabTarget) => string): Map<string, TabTarget[]> {
    const groups = new Map<string, TabTarget[]>();
    for (const target of targets) {
        const key = keyFor(target), group = groups.get(key);
        if (group) group.push(target);
        else groups.set(key, [target]);
    }
    return groups;
}

function nativeTarget(path: string): TabTarget {
    if (typeof path !== 'string' || path.length > 20_000) throw new FSError('EINVAL', 'Invalid native session path');
    const target = resolveBrowserTarget(parseSessionRoute(path).path);
    if (target.kind !== 'remote' || !target.profileId || !target.nativeSessionId) throw new FSError('EINVAL', 'Expected native session path');
    return {path, folder: target.folder, profileId: target.profileId, sessionId: target.nativeSessionId,
        archived: target.archived, cursor: target.cursor};
}

export async function readRemoteSessionTitles(deps: Pick<SessionBrowserDependencies, 'projects' | 'repository'>, paths: readonly string[], options?: ReadOptions) {
    if (!Array.isArray(paths) || paths.length > 32) throw new FSError('EINVAL', 'Too many native session paths');
    const supplied = options?.operationId;
    const operationId = typeof supplied === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(supplied) ? supplied : randomUUID();
    const started = performance.now();
    const targets = [...new Set(paths)].map(nativeTarget);
    const context = new BrowserReadContext(deps.repository, deps.projects, '/');
    const request = {signal: options?.signal, timeoutMs: 3500};
    try {
        const rows = await Promise.all([...groupTargets(targets, target => target.folder)].map(([folder, group]) =>
            inProject(deps.projects, context, folder, group, request, operationId)));
        const resolved = rows.flat();
        log.debug('remote-session-titles.read', {operationId, stage: 'result', result: 'success',
            requested: targets.length, resolved: resolved.length, durationMs: Math.round(performance.now() - started)});
        return resolved;
    } finally {await context.close();}
}

async function inProject(projects: SessionBrowserDependencies['projects'], context: BrowserReadContext, folder: string,
    targets: TabTarget[], options: OperationOptions, operationId: string) {
    const started = performance.now();
    let client: HarnessClient | undefined;
    try {
        const remote = projects?.remoteMounts, project = await context.project(folder);
        if (!remote || project?.path !== folder) throw new FSError('ENOENT', 'Remote project unavailable');
        client = await remote.projectHarness(project.project.id, options);
        const {profiles} = await client.profiles(options);
        const read = client;
        const rows = await Promise.all([...groupTargets(targets, target => target.profileId)].map(async ([id, group]) => {
            const profile = profiles.find(row => row.projectRuntime && row.capabilities.history && (row.id === id || row.aliases?.includes(id)));
            if (profile) return inProfile(read, profile, group, options, operationId);
            recordFailure({code: 'REMOTE_PROFILE_UNAVAILABLE'}, 'profile', operationId, started);
            return [];
        }));
        return rows.flat();
    } catch (error) {
        recordFailure(error, 'project', operationId, started);
        return [];
    } finally {await client?.close();}
}

async function inProfile(client: HarnessClient, profile: HarnessProfile, targets: TabTarget[], options: OperationOptions, operationId: string) {
    if (profile.capabilities.sessionDigest && client.digest) {
        const digest = client.digest.bind(client);
        const rows = await Promise.all(targets.map(async target => {
            const started = performance.now();
            try {return sessionTitle(target, (await digest(profile.id, target.sessionId, {...options, metadataOnly: true})).session);}
            catch (error) {recordFailure(error, 'metadata', operationId, started); return undefined;}
        }));
        return rows.filter(row => row !== undefined);
    }
    const groups = groupTargets(targets, target => JSON.stringify([!!target.archived, target.cursor]));
    return (await Promise.all([...groups.values()].map(async group => {
        const started = performance.now();
        try {return await listTitles(client, profile.id, group, options);}
        catch (error) {recordFailure(error, 'list', operationId, started); return [];}
    }))).flat();
}

async function listTitles(client: HarnessClient, profileId: string, targets: TabTarget[], options: OperationOptions) {
    const {archived} = targets[0];
    const wanted = new Set(targets.map(target => target.sessionId));
    const sessions = new Map<string, HarnessSession>();
    let cursor = targets[0].cursor;
    for (let page = 0; page < 3 && wanted.size; page++) {
        const {sessions: rows, nextCursor} = await client.list(profileId, {archived, cursor, limit: 100}, options);
        for (const row of rows) if (wanted.delete(row.id)) sessions.set(row.id, row);
        if (!nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
    }
    return targets.flatMap(target => {
        const session = sessions.get(target.sessionId);
        return session ? [sessionTitle(target, session)] : [];
    });
}

function sessionTitle(target: TabTarget, session: HarnessSession) {
    return {path: target.path, title: harnessSessionDisplayTitle(session).trim() || t('harness.untitledSession')};
}

function recordFailure(error: unknown, stage: string, operationId: string, started: number): void {
    const code = (error as {code?: unknown})?.code;
    log.warn('remote-session-titles.read', {operationId, stage, result: 'failure',
        code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'REMOTE_SESSION_TITLE_FAILED',
        durationMs: Math.round(performance.now() - started)});
}

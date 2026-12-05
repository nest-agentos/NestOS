import { FSError, type OperationOptions } from '@nestos/vfs-core';
import type { ProjectFavoriteTarget } from '../projects/favorites/contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';
import type {NativeSessionBatchTarget, NativeSessionBatchResult, ProjectService, SessionArchiveFiles } from '@nestos/app-contracts/services';
import {saveNativeArchive} from './native-archive-yaml';
import type { HarnessClient, HarnessConversationSnapshot, HarnessSession } from '@nestos/cells-driver';
import {nativeSessionDeletion} from './native-session-delete-policy';

export type NativeSessionCommand = {kind: 'rename'; name: string} | {kind: 'archive' | 'unarchive'} | {kind: 'delete'; preserveSessionId?: string};
const log = createModuleLogger('native-session-management');

/** Management uses the same persistent mutation journal as the opened conversation. */
export async function manageRemoteSession(projects: ProjectService, folder: string, profile: string, session: string, command: NativeSessionCommand, options?: OperationOptions, archives?: SessionArchiveFiles): Promise<HarnessConversationSnapshot> {
    const project = await projects.forFolder(folder);
    if (!project || project.path !== folder || !projects.remoteMounts) throw new FSError('ENOENT', 'Native project unavailable');
    const mount = projects.remoteMounts.list(project.project.id).find(item => item.at === '/');
    const grant = JSON.stringify(mount);
    const identity = mount && {kind: 'remote-session' as const, connectionId: mount.connectionId, serverId: mount.serverId, serverProjectId: mount.serverProjectId, profileId: profile, sessionId: session};
    const controls = await projects.remoteMounts.projectConversation(project.project.id, profile, session, options);
    try {
        const started = performance.now(), snapshot = await controls.read();
        if (snapshot.pending) throw new FSError('EBUSY', 'Reconcile the previous native operation first');
        if (command.kind === 'delete' && !snapshot.deletedSessionIds?.length) checkDeletion(controls.kind, snapshot, started);
        if (command.kind === 'archive' && archives && (snapshot.canArchive || snapshot.archived))
            await saveNativeArchive(archives, projects, folder, profile, session, options);
        if (command.kind === 'archive' && snapshot.archived) return snapshot;
        if (command.kind === 'delete' && command.preserveSessionId && !snapshot.deletedSessionIds?.length) await assertBranchRemovable(controls, session, command.preserveSessionId);
        const result = command.kind === 'delete' && snapshot.deletedSessionIds?.length ? snapshot : await applyCommand(controls, command);
        if (identity?.connectionId && identity.serverId && identity.serverProjectId) {
            const current = projects.remoteMounts.list(project.project.id).find(item => item.at === '/');
            if (JSON.stringify(current) === grant) {
                await updateFavorites(projects, project.project.id, command, result,
                    {...identity, connectionId: identity.connectionId, serverId: identity.serverId, serverProjectId: identity.serverProjectId});
            } else log.warn('native.session.manage', {stage: 'binding.recheck', result: 'failure', code: 'PROJECT_BINDING_CHANGED', command: command.kind});
        }
        return result;
    } finally {
        await controls.close().catch(() => log.warn('native.session.manage',
            {stage: 'release', result: 'failure', code: 'CONVERSATION_RELEASE_FAILED', command: command.kind}));
    }
}

function checkDeletion(kind: string, snapshot: HarnessConversationSnapshot, started: number): void {
    if (!snapshot.observation) return;
    const {rawStatus, owned, activeTurnId} = snapshot.observation;
    if (nativeSessionDeletion(kind, {status: rawStatus, owned, activeTurnId, archived: snapshot.archived}) !== 'archive-required') return;
    const code = 'NATIVE_SESSION_ARCHIVE_REQUIRED';
    log.warn('native.session.manage', {operationId: randomUUID(), command: 'delete', stage: 'eligibility',
        result: 'not-committed', code, durationMs: Math.round(performance.now() - started)});
    throw Object.assign(new Error('Archive this native session before deleting it'), {code, outcome: 'not-committed'});
}

async function applyCommand(controls: import('@nestos/cells-driver').HarnessConversationPort, command: NativeSessionCommand): Promise<HarnessConversationSnapshot> {
    if (command.kind === 'rename') {
        if (!controls.rename) throw new FSError('ECAPABILITY', 'Native rename unavailable');
        return controls.rename(command.name);
    }
    if (command.kind === 'delete') {
        if (!controls.delete) throw new FSError('ECAPABILITY', 'Native deletion unavailable');
        return controls.delete();
    }
    if (!controls.archive) throw new FSError('ECAPABILITY', 'Native archive unavailable');
    return controls.archive(command.kind === 'archive');
}

async function updateFavorites(projects: ProjectService, projectId: string, command: NativeSessionCommand,
    result: HarnessConversationSnapshot, identity: Extract<ProjectFavoriteTarget, {kind: 'remote-session'}>): Promise<void> {
    try {
        if (command.kind === 'delete') await projects.favorites?.deleteNativeSessions(projectId, identity, result.deletedSessionIds);
        else await projects.favorites?.updateNativeSession(projectId, identity, result.title, result.archived);
    } catch { log.warn('native.session.manage', {stage: 'favorites.refresh', result: 'failure', code: 'FAVORITE_UPDATE_FAILED', command: command.kind}); }
}

/** Native removal can cascade; protect the currently viewed branch before committing. */
async function assertBranchRemovable(controls: import('@nestos/cells-driver').HarnessConversationPort, target: string, preserve: string): Promise<void> {
    const branches = await controls.branches();
    const byId = new Map(branches.map(branch => [branch.id, branch]));
    let id: string | null | undefined = preserve;
    const visited = new Set<string>();
    while (id) {
        if (id === target) throw new FSError('EBUSY', 'Cannot delete the current native branch or its ancestors');
        if (visited.has(id)) throw new FSError('EIO', 'Cyclic native branch family');
        visited.add(id);
        const branch = byId.get(id);
        if (!branch) throw new FSError('ECONFLICT', 'Cannot verify the current native branch ancestry');
        id = branch.parentSessionId;
    }
}

type BatchKind = 'archive' | 'unarchive' | 'delete';

export async function manageRemoteSessions(projects: ProjectService, items: NativeSessionBatchTarget[], kind: BatchKind,
    operationId: string, options?: OperationOptions, archives?: SessionArchiveFiles): Promise<NativeSessionBatchResult[]> {
    if (!Array.isArray(items) || !items.length || items.length > 100 || !['archive', 'unarchive', 'delete'].includes(kind)
        || typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)
        || items.some(item => ![item?.id, item?.folder, item?.profileId, item?.sessionId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 4096))
        || new Set(items.map(item => item.id)).size !== items.length) throw new FSError('EINVAL', 'Invalid native session batch');
    const groups = new Map<string, Map<string, NativeSessionBatchTarget>>();
    for (const item of items) {
        const key = JSON.stringify([item.folder, item.profileId]);
        const group = groups.get(key) ?? new Map<string, NativeSessionBatchTarget>();
        if (!group.has(item.sessionId)) group.set(item.sessionId, item);
        groups.set(key, group);
    }
    const grouped = [...groups.values()].map(group => [...group.values()]);
    const jobs = kind === 'delete' ? grouped.flatMap(group => group.map(item => [item])) : grouped;
    const queue = jobs.values(), byId = new Map<string, NativeSessionBatchResult>();
    const started = performance.now();
    await Promise.all(Array.from({length: Math.min(jobs.length, 4)}, async () => {
        for (const group of queue) {
            const batch = kind === 'delete' || group.length < 2 ? undefined
                : await archiveGroup(projects, group, kind, operationId, options, archives);
            const rows = batch ?? await manageGroup(projects, group, kind, operationId, options, archives);
            for (const row of rows) byId.set(row.id, row);
        }
    }));
    if (kind === 'delete') for (const group of grouped) applyCascadedReceipts(group, byId);
    const result = items.map(item => resolveBatchReceipt(item, groups, byId));
    log.info('native.session.batch', {operationId, stage: kind, result: 'complete', count: items.length,
        committed: result.filter(row => row.outcome === 'committed').length, durationMs: Math.round(performance.now() - started)});
    return result;
}

async function archiveGroup(projects: ProjectService, group: NativeSessionBatchTarget[], kind: 'archive' | 'unarchive',
    operationId: string, options?: OperationOptions, archives?: SessionArchiveFiles): Promise<NativeSessionBatchResult[] | undefined> {
    const remote = projects.remoteMounts, folder = group[0].folder, profileId = group[0].profileId;
    if (!remote || new Set(group.map(item => item.sessionId)).size !== group.length) return;
    let client: HarnessClient | undefined;
    try {
        const project = await projects.forFolder(folder);
        if (project?.path !== folder) return;
        const id = project.project.id, mount = remote.list(id).find(row => row.at === '/');
        if (!mount?.connectionId || !mount.serverId || !mount.serverProjectId || mount.access !== 'rw') return;
        client = await remote.projectHarness(id, {...options, requireRegistered: true});
        const profiles = await client.profiles(options);
        if (!client.manageSessions || !profiles.profiles.some(p => (p.id === profileId || p.aliases?.includes(profileId))
            && p.capabilities.manageSessions)) return;
        return await dispatchArchiveGroup({projects, id, client, group, kind, operationId, options, mount, archives});
    } catch (error) {
        log.warn('native.session.batch', {operationId, stage: 'node.prepare', result: 'failure', code: failureCode(error)});
        return group.map(({id}) => ({id, outcome: 'not-committed', code: failureCode(error)}));
    } finally {
        await client?.close().catch(() => log.warn('native.session.batch', {operationId, stage: 'node.release', result: 'failure', code: 'HARNESS_RELEASE_FAILED'}));
    }
}

type ArchiveGroup = {
    projects: ProjectService; id: string; client: HarnessClient; group: NativeSessionBatchTarget[];
    kind: 'archive' | 'unarchive'; operationId: string; options?: OperationOptions; archives?: SessionArchiveFiles;
    mount: NonNullable<ReturnType<NonNullable<ProjectService['remoteMounts']>['list']>[number]>;
};

async function dispatchArchiveGroup({projects, id, client, group, kind, operationId, options, mount, archives}: ArchiveGroup):
    Promise<NativeSessionBatchResult[]> {
    const profileId = group[0].profileId, results = new Map<string, NativeSessionBatchResult>();
    for (let offset = 0; offset < group.length; offset += 4) {
        await Promise.all(group.slice(offset, offset + 4).map(async item => {
            const code = await checkArchive(projects, id, item, kind, options, archives);
            if (code) results.set(item.id, {id: item.id, outcome: 'not-committed', code});
        }));
    }
    const admitted = group.filter(item => !results.has(item.id));
    if (!admitted.length) return group.map(item => results.get(item.id)!);
    const items = admitted.map(item => ({sessionId: item.sessionId, requestId: randomUUID()}));
    try {
        const reply = await client.manageSessions!(profileId, kind, items, {...options, requestId: operationId});
        const binding = projects.remoteMounts!.list(id).find(row => row.at === '/');
        for (const [index, row] of reply.entries()) {
            const {outcome, code} = row.receipt;
            results.set(admitted[index].id, {id: admitted[index].id, outcome, code, requestId: row.receipt.requestId});
            if (outcome === 'committed' && JSON.stringify(binding) === JSON.stringify(mount)) {
                const {session} = row.receipt.result as {session: HarnessSession};
                await syncFavoriteArchive(projects, id, mount, profileId, session);
            }
        }
    } catch (error) {
        log.warn('native.session.batch', {operationId, stage: 'node.receipt', result: 'unknown', code: failureCode(error)});
        for (const [index, item] of admitted.entries()) if (!results.has(item.id))
            results.set(item.id, {id: item.id, outcome: 'unknown', code: failureCode(error), requestId: items[index].requestId});
    }
    return group.map(item => results.get(item.id)!);
}

async function checkArchive(projects: ProjectService, projectId: string, item: NativeSessionBatchTarget,
    kind: 'archive' | 'unarchive', options?: OperationOptions, archives?: SessionArchiveFiles): Promise<string | undefined> {
    try {
        const controls = await projects.remoteMounts!.projectConversation(projectId, item.profileId, item.sessionId, options);
        try {
            const state = await controls.read();
            if (state.pending) return 'EBUSY';
            if (kind === 'archive' ? !state.canArchive : !state.canUnarchive) return 'EACCES';
            if (kind === 'archive' && archives)
                await saveNativeArchive(archives, projects, item.folder, item.profileId, item.sessionId, options);
        } finally {await controls.close();}
    } catch (error) {return failureCode(error);}
}

async function syncFavoriteArchive(projects: ProjectService, projectId: string, mount: ArchiveGroup['mount'],
    profileId: string, session: HarnessSession): Promise<void> {
    try {
        await projects.favorites?.updateNativeSession(projectId, {kind: 'remote-session', profileId, sessionId: session.id,
            connectionId: mount.connectionId!, serverId: mount.serverId!, serverProjectId: mount.serverProjectId!}, session.title, session.archived === true);
    } catch {log.warn('native.session.batch', {stage: 'favorites.refresh', result: 'failure', code: 'FAVORITE_UPDATE_FAILED'});}
}

function failureCode(error: unknown): string {
    const failure = error as {remoteCode?: string; code?: string};
    const code = failure?.remoteCode ?? failure?.code;
    return code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'NATIVE_SESSION_MANAGEMENT_FAILED';
}

function resolveBatchReceipt(item: NativeSessionBatchTarget, groups: Map<string, Map<string, NativeSessionBatchTarget>>,
    byId: Map<string, NativeSessionBatchResult>): NativeSessionBatchResult {
    const primary = groups.get(JSON.stringify([item.folder, item.profileId]))!.get(item.sessionId)!;
    return {...byId.get(primary.id)!, id: item.id};
}

function applyCascadedReceipts(group: NativeSessionBatchTarget[], rows: Map<string, NativeSessionBatchResult>): void {
    const deleted = new Set(group.flatMap(item => rows.get(item.id)?.deletedSessionIds ?? []));
    for (const item of group) {
        if (deleted.has(item.sessionId) && rows.get(item.id)?.outcome !== 'committed')
            rows.set(item.id, {id: item.id, outcome: 'committed', deletedSessionIds: [item.sessionId]});
    }
}

async function manageGroup(projects: ProjectService, group: NativeSessionBatchTarget[], kind: BatchKind,
    operationId: string, options?: OperationOptions, archives?: SessionArchiveFiles): Promise<NativeSessionBatchResult[]> {
    const results: NativeSessionBatchResult[] = [];
    for (const item of group) results.push(await manageBatchItem(projects, item, kind, operationId, options, archives));
    return results;
}

async function manageBatchItem(projects: ProjectService, item: NativeSessionBatchTarget, kind: BatchKind,
    operationId: string, options?: OperationOptions, archives?: SessionArchiveFiles): Promise<NativeSessionBatchResult> {
    const started = performance.now();
    try {
        if (options?.signal?.aborted) throw new FSError('ECANCELLED', 'Native session batch canceled');
        const result = await manageRemoteSession(projects, item.folder, item.profileId, item.sessionId, {kind}, options, archives);
        return {id: item.id, outcome: 'committed', deletedSessionIds: result.deletedSessionIds};
    } catch (error) {
        const failure = error as {remoteCode?: string; code?: string; outcome?: NativeSessionBatchResult['outcome']};
        const code = failureCode(error);
        const outcome = failure?.outcome ?? (code === 'EIO' || code === 'ETIMEDOUT' ? 'unknown' : 'not-committed');
        log.warn('native.session.batch.item', {operationId, stage: kind, result: outcome, code, durationMs: Math.round(performance.now() - started)});
        return {id: item.id, outcome, code};
    }
}

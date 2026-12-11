import {createModuleLogger, sha256HexSync} from '@nestos/common';
import {ArchivedSessionDeletion, type ArchivedSessionDeletionWork} from '@nestos/llm-session';
import {remoteSessionPath} from '@nestos/app-contracts';
import type {ApplicationEventFact, NativeSessionBatchTarget, ProjectService} from '@nestos/app-contracts/services';
import {FSError, type IFileSystem, type OperationOptions} from '@nestos/vfs-core';
import type {HarnessClient, HarnessProfile} from '@nestos/cells-driver/harness';
import {nativeSessionDeletion} from './native-session-delete-policy';

type Mount = ReturnType<NonNullable<ProjectService['remoteMounts']>['list']>[number];
const log = createModuleLogger('native-session-deletion');
interface ArchivedDeletionTarget extends NativeSessionBatchTarget {
    projectId: string;
    binding: string;
}
const nativeDeletionOptions = {timeoutMs: 8_000, requireRegistered: true};

function nativeDeletionBinding(mount?: Mount): string | undefined {
    if (!mount?.connectionId || !mount.serverId || !mount.serverProjectId || mount.access !== 'rw'
        || !mount.authorization || mount.authorization.anonymous || !mount.serverProjectRevision) return;
    const {connectionId, serverId, serverProjectId, serverProjectRevision, authorization} = mount;
    return sha256HexSync(JSON.stringify([connectionId, serverId, serverProjectId, serverProjectRevision,
        authorization.principalId, authorization.revision]));
}

function nativeDeletionMount(projects: ProjectService, projectId: string): Mount | undefined {
    return projects.remoteMounts?.list(projectId).find(mount => mount.at === '/');
}

async function admitNativeDeletion(projects: ProjectService, item: NativeSessionBatchTarget): Promise<ArchivedDeletionTarget> {
    const project = await projects.forFolder(item.folder);
    if (project?.path !== item.folder) throw new FSError('ENOENT', 'Native deletion project unavailable');
    const projectId = project.project.id, binding = nativeDeletionBinding(nativeDeletionMount(projects, projectId));
    if (!binding) throw new FSError('EACCES', 'Native deletion requires a writable project binding');
    const target = {...item, projectId, binding};
    const client = await openNativeDeletionTarget(projects, target);
    try {
        const profile = deletionProfile((await client.profiles(nativeDeletionOptions)).profiles, item.profileId);
        await verifyNativeArchive(client, profile, item.sessionId, nativeDeletionOptions);
        return {...target, profileId: profile.id};
    } finally {await client.close();}
}

async function openNativeDeletionTarget(projects: ProjectService, target: ArchivedDeletionTarget): Promise<HarnessClient> {
    if (!projects.remoteMounts || nativeDeletionBinding(nativeDeletionMount(projects, target.projectId)) !== target.binding)
        throw new FSError('ECONFLICT', 'Native deletion binding changed');
    await projects.get(target.projectId);
    const client = await projects.remoteMounts.projectHarness(target.projectId, nativeDeletionOptions);
    if (nativeDeletionBinding(nativeDeletionMount(projects, target.projectId)) === target.binding) return client;
    await client.close();
    throw new FSError('ECONFLICT', 'Native deletion binding changed');
}

function deletionProfile(profiles: HarnessProfile[], id: string): HarnessProfile {
    const profile = profiles.find(row => row.id === id || row.aliases?.includes(id));
    if (!profile?.projectRuntime || !profile.capabilities.delete || profile.projectCapabilities?.sessionControl === false)
        throw new FSError('ECAPABILITY', 'Native deletion is unavailable');
    return profile;
}

async function verifyNativeArchive(client: HarnessClient, profile: HarnessProfile, id: string, options: OperationOptions): Promise<void> {
    if (!client.delete || !client.inspect) throw new FSError('ECAPABILITY', 'Native deletion requires a session summary and a delete command');
    const {session} = await client.inspect(profile.id, id, options);
    if (session.id !== id || session.archived !== true) throw new FSError('ECONFLICT', 'Native session is no longer archived');
    if (nativeSessionDeletion(profile.kind, session) !== 'available') throw new FSError('EBUSY', 'Native session cannot be deleted now');
}

export function createArchivedNativeDeletion(fs: IFileSystem, projects: ProjectService,
    publish: (id: string, event: ApplicationEventFact) => Promise<unknown>) {
    const queue = new ArchivedSessionDeletion(fs, '/var/lib/sessions/native-deletions.seq', {
        admit: (item: NativeSessionBatchTarget) => admitNativeDeletion(projects, item),
        binding: projectId => nativeDeletionBinding(nativeDeletionMount(projects, projectId)),
        open: target => nativeDeletionDriver(projects, target),
        publish: work => publishNativeDeletion(projects, publish, work),
        diagnostic(result, fields) {
            const output = {...fields, result};
            if (result === 'success') log.info('native.sessions.delete', output);
            else log.warn('native.sessions.delete', output);
        },
    });
    return {
        request: (items: NativeSessionBatchTarget[], operationId: string) => queue.request(normalizeDeletionItems(items), operationId),
        pending: (projectId: string) => queue.pending(projectId),
        start: () => queue.start(),
        close: () => queue.close(),
    };
}

function normalizeDeletionItems(items: NativeSessionBatchTarget[]): NativeSessionBatchTarget[] {
    if (!Array.isArray(items) || items.length > 100
        || items.some(item => ![item?.id, item?.folder, item?.profileId, item?.sessionId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 4096))
        || new Set(items.map(item => item.id)).size !== items.length) throw new FSError('EINVAL', 'Invalid native deletion targets');
    return items.map(({id, folder, profileId, sessionId}) => ({id, folder, profileId, sessionId}));
}

async function nativeDeletionDriver(projects: ProjectService, target: ArchivedDeletionTarget) {
    const client = await openNativeDeletionTarget(projects, target);
    return {
        async prepare() {
            const {profiles, epoch} = await client.profiles(nativeDeletionOptions);
            await verifyNativeArchive(client, deletionProfile(profiles, target.profileId), target.sessionId, nativeDeletionOptions);
            return epoch;
        },
        async delete(requestId: string, epoch: string) {
            const result = await client.delete!(target.profileId, target.sessionId, {...nativeDeletionOptions, epoch, requestId});
            return result.deletedSessionIds;
        },
        receipt: (id: string, epoch: string) => client.operation(target.profileId, id, {...nativeDeletionOptions, epoch}),
        close: () => client.close(),
    };
}

async function publishNativeDeletion(projects: ProjectService, publish: (id: string, event: ApplicationEventFact) => Promise<unknown>,
    work: ArchivedSessionDeletionWork<ArchivedDeletionTarget>): Promise<void> {
    const mount = nativeDeletionMount(projects, work.projectId);
    if (work.deleted && mount && nativeDeletionBinding(mount) === work.binding) {
        await projects.favorites.deleteNativeSessions(work.projectId, {kind: 'remote-session',
            connectionId: mount.connectionId!, serverId: mount.serverId!, serverProjectId: mount.serverProjectId!,
            profileId: work.profileId, sessionId: work.sessionId}, work.deleted);
    }
    await publish(work.requestId, {type: work.code ? 'session.native-deletion.failed' : 'session.native-deletion.completed',
        resourceId: remoteSessionPath(work.folder, work.profileId, work.sessionId, true), operationId: work.operationId,
        nativeDeletion: {code: work.code, deletedSessionIds: work.deleted}});
}

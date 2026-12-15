import {FSError} from '@nestos/vfs-core';
import {randomUUID, sha256HexSync} from '@nestos/common';
import type {PendingConfirmationRecord, ResourceRef, SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';
import type {SuperadminService, SuperadminServiceDeps} from './service';
import type {SuperadminManagedAction} from './action-modules';
import type {SuperadminSessionBinding} from './store';
import type {ResourceDelegation} from '../resource-gateway/contracts';
import {folderSessionSummaries} from '../projects/session-family';
import {isSuperadminSessionFolder} from './session-context';
import {identifyProject} from './project-target';

type Kind = 'session' | 'swarm';
type Dependencies = Pick<SuperadminServiceDeps, 'projects' | 'sessionRepository' | 'localServices' | 'moduleAuthorization'>;
type Host = {service: SuperadminService; deps: Dependencies};
type Item = SuperadminBatchItemRecord;
export interface ArchiveGuard {
    operationId: string;
    verify(): Promise<void>;
    check(current: SuperadminSessionBinding): void;
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const digest = (...fields: unknown[]) => sha256HexSync(JSON.stringify(fields));
function denied(): never {throw new FSError('EACCES', 'Archive target unavailable');}
function changed(): never {throw new FSError('ECONFLICT', 'Archive target changed; preview again');}

async function binding(service: SuperadminService, id: string) {
    if (!validId(id)) denied();
    const row = await service.store.getSession(id);
    if (!row || row.sessionId !== id || row.ownerId !== service.hostPort.actorId || row.analysisOnly) denied();
    return row;
}

async function source(service: SuperadminService, id: string, capability: 'view' | 'operate') {
    const row = await binding(service, id);
    if (row.archivedAt !== undefined) denied();
    await service.authorizer.require({capability, sessionId: id, operation: 'mcp.archive.source'});
}

/** Only display metadata from the account's own management catalog. */
export async function archiveSessions(service: SuperadminService, sourceSessionId: string) {
    await source(service, sourceSessionId, 'view');
    const rows = await service.listSessions();
    return rows.flatMap(row => {
        if (row.ownerId !== service.hostPort.actorId || !validId(row.sessionId) || 'analysisOnly' in row && row.analysisOnly) return [];
        return [{id: row.sessionId, title: row.title.slice(0, 240), updatedAt: row.updatedAt, archived: row.archivedAt !== undefined}];
    });
}

export async function archiveTarget(service: SuperadminService, kind: Kind, sourceSessionId: string, id: string,
    archived: boolean): Promise<ResourceRef> {
    if (!validId(id) || typeof archived !== 'boolean' || !['session', 'swarm'].includes(kind)) denied();
    await source(service, sourceSessionId, 'operate');
    if (kind === 'session') {
        if (id === sourceSessionId) denied();
        const row = await binding(service, id);
        if ((row.archivedAt !== undefined) === archived) changed();
    }
    return {scope: 'user:' + service.hostPort.actorId, kind, id, parentId: sourceSessionId, revision: archived ? 'active' : 'archived'};
}

async function checkTarget({service, deps}: Host, kind: Kind, target: ResourceRef) {
    if (target.scope !== 'user:' + service.hostPort.actorId || target.kind !== kind || !validId(target.id)
        || !validId(target.parentId) || kind === 'session' && target.parentId === target.id) denied();
    await source(service, target.parentId, 'operate');
    const manifest = await deps.sessionRepository.getManifest(target.parentId);
    if (!isSuperadminSessionFolder(manifest.folder) || manifest.archivedAt !== undefined) denied();
    return manifest.folder!;
}

async function sessionState(host: Host, target: ResourceRef) {
    const {service, deps: {sessionRepository: repo}} = host;
    const folder = await checkTarget(host, 'session', target);
    const current = await binding(service, target.id);
    const [manifest, rows, deleting] = await Promise.all([repo.getManifest(target.id),
        folderSessionSummaries(repo, folder), repo.isSessionDeletionPending?.(target.id)
            ?? repo.pendingSessionDeletions().then(list => list.some(row => row.id === target.id))]);
    if (deleting || manifest.id !== target.id || manifest.folder !== folder) denied();
    if (rows.some(row => row.parentSessionId === target.id)) throw new FSError('ECONFLICT', 'Session has descendants');
    const revision = digest(current, manifest.revision, manifest.updatedAt, manifest.currentBranch, manifest.currentHead,
        manifest.parentSessionId, manifest.folder, manifest.title);
    return {current, revision, title: manifest.title.slice(0, 240), archived: current.archivedAt !== undefined};
}

async function swarmState(host: Host, target: ResourceRef, operationId = randomUUID()) {
    const {service, deps} = host;
    deps.moduleAuthorization?.('swarms.use');
    const folder = await checkTarget(host, 'swarm', target);
    const [project, writable] = await Promise.all([deps.projects.forFolder(folder), service.listSwarmProjects()]);
    const rooms = deps.localServices().roomBackend;
    if (!project || !rooms?.readRoom || !rooms.changeRoom) denied();
    if (!writable.some(row => row.id === project.project.id)) denied();
    const {binding} = identifyProject(deps.projects, project, service.hostPort.actorId);
    const scope = {projectId: project.project.id, roomId: target.id, operationId};
    const room = await rooms.readRoom(scope);
    if (room.id !== target.id || !room.archiveAvailable) denied();
    const revision = digest(folder, scope.projectId, binding, room.revision, room.archivedAt, room.settings.title);
    return {scope, rooms, revision, title: room.settings.title.slice(0, 240), archived: room.archivedAt !== undefined,
        version: room.revision, accepted: room.operationAccepted};
}

function checkProposal(service: SuperadminService, record: PendingConfirmationRecord, item: Item, kind: Kind) {
    const {archived, mcpDelegation} = record.params;
    const grant = mcpDelegation as ResourceDelegation | undefined;
    if (record.action !== kind + '.archive' || record.initiatorId !== service.hostPort.actorId || !record.sessionId
        || item.target.parentId !== record.sessionId || grant?.scope !== record.action + '.propose'
        || typeof archived !== 'boolean' || item.target.revision !== (archived ? 'active' : 'archived')) denied();
    return {archived, grant, sessionId: record.sessionId};
}

async function verify(host: Host, record: PendingConfirmationRecord, item: Item, kind: Kind) {
    const {service, deps} = host;
    const {grant, archived, sessionId} = checkProposal(service, record, item, kind);
    await service.requireResourceSession(service.hostPort.actorId, sessionId, grant.branch, true);
    deps.moduleAuthorization?.('tools.use', archived ? 'fs_archive' : 'fs_restore');
    if (kind === 'swarm') deps.moduleAuthorization?.('swarms.use');
    await service.confirmation.verifyDelegatedWrite(record);
}

function receipt(item: Item, revision: string): Item {
    return {...item, status: 'succeeded', resultRef: {...item.target, revision}};
}

function sessionReceipt(item: Item, row: SuperadminSessionBinding, archived: boolean) {
    if (row.archiveOperationId === item.operationId && (row.archivedAt !== undefined) === archived)
        return receipt(item, digest(row));
}

async function applySession(host: Host, record: PendingConfirmationRecord, item: Item) {
    const {service} = host;
    const {archived} = checkProposal(service, record, item, 'session');
    const snapshot = await sessionState(host, item.target);
    if (snapshot.archived === archived || snapshot.revision !== item.expectedRevisions.controlRevision) changed();
    const row = await service.archiveResourceSession(item.target.id, archived, {
        operationId: item.operationId,
        async verify() {
            if ((await sessionState(host, item.target)).revision !== snapshot.revision) changed();
            await verify(host, record, item, 'session');
        },
        check(current) {
            if (digest(current) !== digest(snapshot.current)) changed();
            if (service.hostPort.authorizationRevision() !== record.authorizationRevision) denied();
        },
    });
    return sessionReceipt(item, row, archived) ?? changed();
}

async function reconcileSwarm(host: Host, item: Item, archived: boolean) {
    const result = await swarmState(host, item.target, item.operationId);
    if (result.accepted && result.archived === archived) return receipt(item, result.revision);
}

const rejectedChanges = new Set(['ROOM_BUSY', 'ROOM_ARCHIVE_PURGING', 'ROOM_CHAIN_MANAGED', 'ROOM_ARCHIVE_UNAVAILABLE',
    'ROOM_REQUEST_INVALID', 'ROOM_NOT_FOUND', 'EACCES', 'MODULE_ACCESS_DENIED']);

async function applySwarm(host: Host, record: PendingConfirmationRecord, item: Item): Promise<Item> {
    const {archived} = checkProposal(host.service, record, item, 'swarm');
    const state = await swarmState(host, item.target, item.operationId);
    if (state.archived === archived || state.revision !== item.expectedRevisions.controlRevision) changed();
    await verify(host, record, item, 'swarm');
    try {
        await state.rooms.changeRoom!({...state.scope, revision: state.version, kind: archived ? 'archive' : 'unarchive'});
    } catch (error) {
        const code = (error as {code?: string})?.code;
        if (code === 'ROOM_CONFLICT') changed();
        if (code && rejectedChanges.has(code)) return {...item, status: 'failed', code};
        // The commit may have completed before presentation failed. Read the original receipt once.
    }
    return await reconcileSwarm(host, item, archived).catch(() => undefined)
        ?? {...item, status: 'unknown', code: 'ARCHIVE_OUTCOME_UNKNOWN'};
}

function action(host: Host, kind: Kind): SuperadminManagedAction {
    return {
        id: kind === 'session' ? 'session.archive' : 'swarm.archive',
        async inspect(target) {
            const state = kind === 'session' ? await sessionState(host, target) : await swarmState(host, target);
            if (target.revision !== (state.archived ? 'archived' : 'active')) changed();
            return {revision: state.revision, title: state.title};
        },
        apply: (record, item) => kind === 'session' ? applySession(host, record, item) : applySwarm(host, record, item),
        async reconcile(record, item) {
            const {archived} = checkProposal(host.service, record, item, kind);
            if (kind === 'swarm') return reconcileSwarm(host, item, archived).catch(() => undefined);
            await checkTarget(host, kind, item.target);
            return sessionReceipt(item, await binding(host.service, item.target.id), archived);
        },
    };
}

export function archiveActions(service: SuperadminService, deps: Dependencies): SuperadminManagedAction[] {
    return [action({service, deps}, 'session'), action({service, deps}, 'swarm')];
}

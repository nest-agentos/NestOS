import {dump} from 'js-yaml';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {KernelError, KernelErrorCode} from '@nestos/durable-kernel';
import type {ApplicationKernelPort, RoomScope, SessionArchiveFiles} from '@nestos/app-contracts/services';
import type {RoomBranchIO, RoomRecord, RoomStore} from './store';
import {fail} from './rules';
import {roomExecutionSession} from './execution-session';

export interface RoomArchiveRef {
    at: number;
    expiresAt: number;
    digest: string;
}

const log = createModuleLogger('room-archive');
const identity = (scope: RoomScope) => ['room', scope.projectId, scope.roomId];
const date = (value?: number) => value === undefined ? undefined : new Date(value).toISOString();

export function archiveExpiry(at: number): number {
    const value = new Date(at), day = value.getUTCDate();
    value.setUTCDate(1);
    value.setUTCMonth(value.getUTCMonth() + 3);
    const last = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
    value.setUTCDate(Math.min(day, last));
    return value.getTime();
}

export function roomArchiveSettled(room: RoomRecord): boolean {
    return !room.active && !room.next && !room.modelTask && !Object.keys(room.modelTasks ?? {}).length
        && !room.nativeDispatch && !['running', 'stopping', 'unverified', 'interaction'].includes(room.reason);
}

export async function changeRoomArchive(store: RoomStore, scope: RoomScope & {revision?: number}, files: SessionArchiveFiles,
    archived: boolean, now = Date.now): Promise<RoomRecord> {
    return store.update(scope, async (room, io) => {
        if (!room) return fail('ROOM_NOT_FOUND');
        if (room.receipts.includes(scope.operationId)) return room;
        if (scope.revision !== undefined && room.revision !== scope.revision) return fail('ROOM_CONFLICT');
        if (Boolean(room.archive) === archived) return room;
        if (archived && !roomArchiveSettled(room)) return fail('ROOM_BUSY');
        const started = Date.now();
        const archive = archived ? await writeRoomArchive(scope, room, io, files, now()) : undefined;
        log.info('room.archive', {operationId: scope.operationId, stage: archived ? 'yaml.persist' : 'restore',
            result: 'success', durationMs: Date.now() - started});
        return {...room, archive, receipts: [...room.receipts.slice(-127), scope.operationId]};
    }, false, true);
}

async function writeRoomArchive(scope: RoomScope, room: RoomRecord, io: RoomBranchIO,
    files: SessionArchiveFiles, at: number): Promise<RoomArchiveRef> {
    const expiresAt = archiveExpiry(at);
    const branches = await archiveBranches(room, io);
    const markdown = dump({format: 'nestos-session-summary', version: 1, kind: 'room', id: room.id,
        projectId: scope.projectId, title: room.settings.title, createdAt: date(room.createdAt), updatedAt: date(room.updatedAt),
        archivedAt: date(at), expiresAt: date(expiresAt), participants: room.settings.members.map(member => ({
            id: member.target.id, kind: member.target.kind, alias: member.alias, name: member.displayName,
            modelId: member.modelId, modelLevel: member.reasoningEffort ?? member.tier,
        })), branches}, {noRefs: true, lineWidth: -1});
    const {digest} = await files.write(identity(scope), markdown);
    return {at, expiresAt, digest};
}

async function archiveBranches(room: RoomRecord, io: RoomBranchIO) {
    const active = room.activeBranchId ?? 'main';
    const summaries = room.branches?.length ? room.branches : [{id: active, name: active}];
    return Promise.all(summaries.map(async ({id, name}) => {
        const branch = id === active ? room : await io.read(id);
        if (!branch) return fail('ROOM_BRANCH_NOT_FOUND');
        return {id, title: name, turns: branch.turns, messages: branch.messages.map(message => ({
            id: message.id, speaker: message.speaker, text: message.text, createdAt: date(message.createdAt),
        }))};
    }));
}

export async function expireRooms(store: RoomStore, projectIds: string[], files: SessionArchiveFiles, now: number, kernel: ApplicationKernelPort): Promise<void> {
    const operationId = randomUUID();
    for (const projectId of projectIds) {
        for (const room of await store.list(projectId)) {
            if (room.archiveExpiresAt === undefined || room.archiveExpiresAt > now) continue;
            const scope = {projectId, roomId: room.id, operationId};
            const started = Date.now();
            try {
                const deleted = await store.purgeArchived(scope, now, archive => files.verify(identity(scope), archive.digest), () => removeRoomExecution(kernel, scope));
                log.info('room.archive.expire', {operationId, stage: 'commit', result: deleted ? 'success' : 'skipped', durationMs: Date.now() - started});
            } catch (error) {
                const code = (error as {code?: string})?.code ?? 'ROOM_ARCHIVE_EXPIRY_FAILED';
                log.warn('room.archive.expire', {operationId, stage: 'commit', result: 'failure', code, durationMs: Date.now() - started});
            }
        }
    }
}

async function removeRoomExecution(kernel: ApplicationKernelPort, scope: RoomScope): Promise<void> {
    const session = roomExecutionSession(scope);
    try {
        await kernel.closeSession(session, true);
        const status = await kernel.sessionStat(session);
        if (status.phase !== 'closed' || status.blockedBy) return fail('ROOM_BUSY');
        await kernel.removeSession(session);
    } catch (error) {
        if (!(error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND)) throw error;
    }
}

export function roomArchiveWorker(scan: () => Promise<void>) {
    let timer: ReturnType<typeof setInterval> | undefined, pending: Promise<void> | undefined;
    const tick = () => {
        pending ??= scan().catch(error => {
            log.warn('room.archive.scan', {operationId: randomUUID(), stage: 'scan', result: 'failure',
                code: (error as {code?: string})?.code ?? 'ROOM_ARCHIVE_SCAN_FAILED'});
        }).finally(() => {pending = undefined;});
    };
    return {
        start() {
            if (timer) return;
            timer = setInterval(tick, 60 * 60 * 1000);
        },
        async stop() {
            clearInterval(timer);
            timer = undefined;
            await pending;
        },
    };
}

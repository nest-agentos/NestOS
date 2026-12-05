import type {RoomReferencePreview, RoomScope, RoomSettings, RoomSettingsVersion, RoomSummary, RoomView} from '@nestos/app-contracts/services';
import type {IFileSystem, ISeqFileTransaction} from '@nestos/vfs-core';
import {fail} from './rules';
import {roomArchiveSettled, type RoomArchiveRef} from './archive';
import type {RoomTurnResult} from './turn-result';
import {previousSettings, recordSettingsVersion, type SettingsVersion} from './settings-history';

export interface RoomBatchEntry {
    id: string;
    speaker: string;
    budget: number;
}
export interface RoomBatchPlan {
    entries: RoomBatchEntry[];
    terminal?: 'budget' | 'turn-limit';
}
export interface RoomBatch {
    remaining: string[];
    context: string;
    synthesizer?: string;
    plan?: RoomBatchPlan;
    results?: Record<string, RoomTurnResult>;
    active?: string[];
}

export interface RoomRun {
    id: string;
    speaker: string;
    visited: string[];
    deadline: number;
    references?: RoomReferencePreview['items'];
    batch?: RoomBatch;
    synthesizing?: boolean;
}
export interface NativeReceipt {
    profileId: string;
    sessionId: string;
    turnId?: string;
    binding: string;
}
export interface RoomBranchState {
    id: string;
    messages: RoomView['messages'];
    artifacts: RoomView['artifacts'];
    usedTokens: number;
    turns: number;
    reason: RoomView['reason'];
    errorCode?: string;
    nativeSession?: {profileId: string; sessionId: string};
    nativeReceipt?: NativeReceipt;
    updatedAt: number;
}
export interface RoomBranchIO {
    read(branchId: string): Promise<RoomBranchState | undefined>;
    write(branchId: string, state: RoomBranchState): Promise<void>;
    remove(branchId: string): Promise<void>;
}
interface RoomStoreIO extends RoomBranchIO {
    readSettingsVersion(id: string): Promise<RoomSettings>;
    recordSettingsVersion(version: SettingsVersion): Promise<void>;
}
export interface RoomRecord extends RoomView {
    archive?: RoomArchiveRef;
    archivePurging?: boolean;
    active?: RoomRun;
    next?: RoomRun;
    nativeReceipt?: NativeReceipt;
    nativeDispatch?: string;
    modelTask?: {id: string; connectionId: string; reserve: number; startedAt?: number};
    modelTasks?: Record<string, {id: string; connectionId: string; reserve: number; startedAt?: number}>;
    receipts: string[];
}

function decode<T>(raw: string | null | undefined): T | undefined {
    return raw == null ? undefined : JSON.parse(raw) as T;
}

const branchKey = (roomId: string, branchId: string): string => `branch:${roomId}:${branchId}`;
const historyKey = (roomId: string): string => `settings-history:${roomId}`;
const versionKey = (roomId: string, id: string): string => `settings-version:${roomId}:${id}`;

async function readVersions(tx: ISeqFileTransaction, path: string, roomId: string): Promise<RoomSettingsVersion[]> {
    return decode<RoomSettingsVersion[]>(await tx.getEntry(path, historyKey(roomId))) ?? [];
}

async function readVersion(tx: ISeqFileTransaction, path: string, roomId: string, id: string): Promise<RoomSettings> {
    return decode<RoomSettings>(await tx.getEntry(path, versionKey(roomId, id))) ?? fail('ROOM_SETTINGS_VERSION_NOT_FOUND');
}

function roomStoreIO(tx: ISeqFileTransaction, path: string, roomId: string): RoomStoreIO {
    return {
        read: async id => decode<RoomBranchState>(await tx.getEntry(path, branchKey(roomId, id))),
        write: async (id, state) => tx.setEntry(path, branchKey(roomId, id), JSON.stringify(state)),
        remove: async id => tx.deleteEntry(path, branchKey(roomId, id)),
        readSettingsVersion: id => readVersion(tx, path, roomId, id),
        recordSettingsVersion: async version => {
            const {next, expired} = recordSettingsVersion(await readVersions(tx, path, roomId), version);
            await tx.setEntry(path, versionKey(roomId, version.id), JSON.stringify(version.settings));
            for (const id of expired) await tx.deleteEntry(path, versionKey(roomId, id));
            await tx.setEntry(path, historyKey(roomId), JSON.stringify(next));
        },
    };
}

function setRoomTimes(after: RoomRecord, before?: RoomRecord): void {
    after.createdAt = before ? before.createdAt : after.createdAt ?? Date.now();
    if (!before) after.updatedAt = after.createdAt;
    else if (before.settings !== after.settings || before.messages !== after.messages ||
        before.artifacts !== after.artifacts || before.branches !== after.branches || before.activeBranchId !== after.activeBranchId) {
        after.updatedAt = Math.max(Date.now(), before.updatedAt ?? 0);
    }
}

export class RoomStore {
    constructor(private readonly fs: IFileSystem) {}
    private path(projectId: string): string {
        return `/var/lib/projects/${projectId}/rooms.seq`;
    }
    async list(projectId: string): Promise<RoomSummary[]> {
        const path = this.path(projectId);
        if (!await this.fs.driver.exists(path)) return [];
        const index = decode<RoomSummary[]>(await this.fs.meta.seq!.getEntry(path, 'index')) ?? [];
        return index.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
    }
    async read({projectId, roomId}: RoomScope): Promise<RoomRecord> {
        const path = this.path(projectId);
        if (!await this.fs.driver.exists(path)) return fail('ROOM_NOT_FOUND');
        return decode<RoomRecord>(await this.fs.meta.seq!.getEntry(path, roomId)) ?? fail('ROOM_NOT_FOUND');
    }
    async readBranch(scope: RoomScope, branchId: string): Promise<RoomRecord> {
        const room = await this.read(scope);
        const activeId = room.activeBranchId ?? 'main';
        if (branchId === activeId) return room;
        if (!room.branches?.some(branch => branch.id === branchId)) return fail('ROOM_BRANCH_NOT_FOUND');
        const state = decode<RoomBranchState>(await this.fs.meta.seq!.getEntry(
            this.path(scope.projectId), branchKey(scope.roomId, branchId),
        ));
        return state ? branchSnapshot(room, state) : fail('ROOM_BRANCH_NOT_FOUND');
    }
    async readSettingsHistory(scope: RoomScope, versionId?: string) {
        const path = this.path(scope.projectId);
        if (!await this.fs.driver.exists(path)) return fail('ROOM_NOT_FOUND');
        const seq = this.fs.meta.seq;
        if (!seq?.readTransaction) return fail('ROOM_RECOVERY_UNAVAILABLE');
        const index = historyKey(scope.roomId), version = versionId === undefined ? undefined : versionKey(scope.roomId, versionId);
        return seq.readTransaction(async tx => {
            const rows = await tx.getEntries(path, version ? [scope.roomId, index, version] : [scope.roomId, index]);
            const room = decode<RoomRecord>(rows[scope.roomId]) ?? fail('ROOM_NOT_FOUND');
            const versions = decode<RoomSettingsVersion[]>(rows[index]) ?? [];
            const previous = version ? decode<RoomSettings>(rows[version]) ?? fail('ROOM_SETTINGS_VERSION_NOT_FOUND') : undefined;
            return {room, versions, previous};
        }, path);
    }
    async update(scope: RoomScope, mutate: (before: RoomRecord | undefined, branches: RoomStoreIO) => RoomRecord | Promise<RoomRecord>, create = false, preserveArchive = false): Promise<RoomRecord> {
        const path = this.path(scope.projectId);
        if (create && !await this.fs.driver.exists(path)) await this.create(path);
        if (!await this.fs.driver.exists(path)) return fail('ROOM_NOT_FOUND');
        const result = await this.fs.meta.seq!.transaction!(async tx => {
            const before = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            if (before?.archivePurging) return fail('ROOM_ARCHIVE_PURGING');
            const io = roomStoreIO(tx, path, scope.roomId);
            const after = await mutate(before, io);
            if (after === before) return after;
            if (before && before.settings !== after.settings && JSON.stringify(before.settings) !== JSON.stringify(after.settings)) {
                await io.recordSettingsVersion(previousSettings(before));
            }
            if (!preserveArchive) delete after.archive;
            setRoomTimes(after, before);
            if (before?.createdAt !== after.createdAt || before?.updatedAt !== after.updatedAt || before?.settings.title !== after.settings.title || before?.archive !== after.archive) {
                const index = decode<RoomSummary[]>(await tx.getEntry(path, 'index')) ?? [];
                const next = index.filter(item => item.id !== scope.roomId);
                if (next.length >= 100) fail('ROOM_COUNT_LIMIT');
                await tx.setEntry(path, 'index', JSON.stringify([...next, {
                    id: scope.roomId, title: after.settings.title, createdAt: after.createdAt, updatedAt: after.updatedAt,
                    ...(after.archive ? {archivedAt: after.archive.at, archiveExpiresAt: after.archive.expiresAt} : {}),
                }]));
            }
            after.revision = (before?.revision ?? 0) + 1;
            await tx.setEntry(path, scope.roomId, JSON.stringify(after));
            return after;
        });
        return result;
    }
    async purgeArchived(scope: RoomScope, now: number, verify: (archive: RoomArchiveRef) => Promise<boolean>,
        releaseExecution: () => Promise<void>): Promise<boolean> {
        const path = this.path(scope.projectId);
        if (!await this.fs.driver.exists(path)) return false;
        const claimed = await this.fs.meta.seq!.transaction!(async tx => {
            const room = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            if (!room?.archive || room.archive.expiresAt > now || !roomArchiveSettled(room) || !await verify(room.archive)) return;
            await tx.setEntry(path, scope.roomId, JSON.stringify({...room, archivePurging: true}));
            return room.archive.digest;
        });
        if (!claimed) return false;
        await releaseExecution();
        return this.deleteClaimed(scope, claimed, verify);
    }
    private async deleteClaimed(scope: RoomScope, digest: string, verify: (archive: RoomArchiveRef) => Promise<boolean>): Promise<boolean> {
        const path = this.path(scope.projectId);
        return this.fs.meta.seq!.transaction!(async tx => {
            const room = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            if (!room?.archivePurging || room.archive?.digest !== digest || !await verify(room.archive)) return false;
            const branchIds = room.branches?.map(branch => branch.id) ?? [];
            for (const id of branchIds) await tx.deleteEntry(path, branchKey(scope.roomId, id));
            await tx.deleteEntry(path, scope.roomId);
            for (const version of await readVersions(tx, path, scope.roomId)) await tx.deleteEntry(path, versionKey(scope.roomId, version.id));
            await tx.deleteEntry(path, historyKey(scope.roomId));
            const index = decode<RoomSummary[]>(await tx.getEntry(path, 'index')) ?? [];
            await tx.setEntry(path, 'index', JSON.stringify(index.filter(item => item.id !== scope.roomId)));
            return true;
        });
    }
    private async create(path: string): Promise<void> {
        try {
            await this.fs.driver.createFile({parentPath: path.slice(0, path.lastIndexOf('/')), name: 'rooms.seq', type: 'seqfile', recursive: true, overwrite: false});
        } catch (error) {
            if ((error as {code?: string}).code !== 'EEXIST') throw error;
        }
    }
}

function branchSnapshot(room: RoomRecord, state: RoomBranchState): RoomRecord {
    return {...room, activeBranchId: state.id, messages: state.messages, artifacts: state.artifacts,
        usedTokens: state.usedTokens, turns: state.turns, reason: state.reason, updatedAt: state.updatedAt,
        errorCode: state.errorCode, nativeSession: state.nativeSession, nativeReceipt: state.nativeReceipt,
        active: undefined, next: undefined, speaker: undefined, modelTask: undefined, modelTasks: undefined,
        nativeDispatch: undefined};
}

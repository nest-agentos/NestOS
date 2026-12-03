import type {RoomReferencePreview, RoomScope, RoomSummary, RoomView} from '@nestos/app-contracts/services';
import type {IFileSystem} from '@nestos/vfs-core';
import {DEFAULT_BRANCH_ID} from './branches';
import {fail} from './rules';
import type {RoomTurnResult} from './turn-result';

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
export interface RoomRecord extends RoomView {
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

export function roomCreatedAt(room: RoomRecord): number | undefined {
    return room.createdAt ?? room.branches?.find(branch => branch.id === DEFAULT_BRANCH_ID)?.createdAt;
}

function setRoomTimes(after: RoomRecord, before?: RoomRecord): void {
    after.createdAt = before ? roomCreatedAt(before) : roomCreatedAt(after) ?? Date.now();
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
    async update(scope: RoomScope, mutate: (before: RoomRecord | undefined, branches: RoomBranchIO) => RoomRecord | Promise<RoomRecord>, create = false): Promise<RoomRecord> {
        const path = this.path(scope.projectId);
        if (create && !await this.fs.driver.exists(path)) await this.create(path);
        if (!await this.fs.driver.exists(path)) return fail('ROOM_NOT_FOUND');
        const result = await this.fs.meta.seq!.transaction!(async tx => {
            const before = decode<RoomRecord>(await tx.getEntry(path, scope.roomId));
            const io: RoomBranchIO = {
                read: async id => decode<RoomBranchState>(await tx.getEntry(path, branchKey(scope.roomId, id))),
                write: async (id, state) => tx.setEntry(path, branchKey(scope.roomId, id), JSON.stringify(state)),
                remove: async id => tx.deleteEntry(path, branchKey(scope.roomId, id)),
            };
            const after = await mutate(before, io);
            if (after === before) return after;
            setRoomTimes(after, before);
            if (before?.createdAt !== after.createdAt || before?.updatedAt !== after.updatedAt || before?.settings.title !== after.settings.title) {
                const index = decode<RoomSummary[]>(await tx.getEntry(path, 'index')) ?? [];
                const next = index.filter(item => item.id !== scope.roomId);
                if (next.length >= 100) fail('ROOM_COUNT_LIMIT');
                await tx.setEntry(path, 'index', JSON.stringify([...next, {
                    id: scope.roomId, title: after.settings.title, createdAt: after.createdAt, updatedAt: after.updatedAt,
                }]));
            }
            after.revision = (before?.revision ?? 0) + 1;
            await tx.setEntry(path, scope.roomId, JSON.stringify(after));
            return after;
        });
        return result;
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

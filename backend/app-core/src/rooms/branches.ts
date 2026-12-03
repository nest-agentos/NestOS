import {randomUUID} from '@nestos/common';
import type {RoomBranchSummary, RoomChange, RoomReason} from '@nestos/app-contracts/services';
import {fail, textSize} from './rules';
import type {RoomBranchIO, RoomBranchState, RoomRecord} from './store';

export const DEFAULT_BRANCH_ID = 'main';
const MAX_BRANCHES = 24;

export type RoomBranchChange = Extract<RoomChange, {kind: 'branch.create' | 'branch.switch' | 'branch.rename' | 'branch.delete'}>;

export function isBranchChange(change: RoomChange): change is RoomBranchChange {
    return change.kind === 'branch.create' || change.kind === 'branch.switch'
        || change.kind === 'branch.rename' || change.kind === 'branch.delete';
}

export function normalizeBranches(room: RoomRecord, effectiveReason: RoomReason): {
    activeBranchId: string;
    branches: RoomBranchSummary[];
} {
    const activeBranchId = room.activeBranchId || DEFAULT_BRANCH_ID;
    const now = room.updatedAt ?? Date.now();
    const live = {
        updatedAt: now,
        messageCount: room.messages.length,
        artifactCount: room.artifacts.length,
        usedTokens: room.usedTokens,
        reason: effectiveReason,
    };
    const existing = room.branches?.length ? room.branches : [{
        id: activeBranchId, name: DEFAULT_BRANCH_ID, createdAt: now, ...live,
    }];
    const hasActive = existing.some(item => item.id === activeBranchId);
    const synced = existing.map(item => item.id === activeBranchId ? {...item, ...live} : item);
    if (!hasActive) synced.push({id: activeBranchId, name: activeBranchId, createdAt: now, ...live});
    return {activeBranchId, branches: synced};
}

function snapshotActive(room: RoomRecord, branchId: string, effectiveReason: RoomReason): RoomBranchState {
    return {
        id: branchId,
        messages: room.messages,
        artifacts: room.artifacts,
        usedTokens: room.usedTokens,
        turns: room.turns,
        reason: effectiveReason,
        errorCode: room.errorCode,
        nativeSession: room.nativeSession,
        nativeReceipt: room.nativeReceipt,
        updatedAt: room.updatedAt ?? Date.now(),
    };
}

function validateBranchName(raw: unknown, others: RoomBranchSummary[]): string {
    if (typeof raw !== 'string') return fail('ROOM_BRANCH_INVALID');
    const name = raw.trim();
    if (!name || textSize(name) > 64 || /[\u0000-\u001f]/u.test(name)) return fail('ROOM_BRANCH_INVALID');
    if (others.some(item => item.name.toLowerCase() === name.toLowerCase())) return fail('ROOM_BRANCH_INVALID');
    return name;
}

function autoBranchName(existing: RoomBranchSummary[], forked: boolean): string {
    const prefix = forked ? 'fork' : 'branch';
    const names = new Set(existing.map(item => item.name.toLowerCase()));
    let index = existing.length + 1;
    while (names.has(`${prefix}-${index}`)) index++;
    return `${prefix}-${index}`;
}

function applyBranchState(room: RoomRecord, target: RoomBranchState, branches: RoomBranchSummary[]): RoomRecord {
    return {
        ...room,
        activeBranchId: target.id,
        branches,
        messages: target.messages,
        artifacts: target.artifacts,
        usedTokens: target.usedTokens,
        turns: target.turns,
        reason: target.reason,
        errorCode: target.errorCode,
        nativeSession: target.nativeSession,
        nativeReceipt: target.nativeReceipt,
        active: undefined,
        next: undefined,
        speaker: undefined,
        modelTask: undefined,
        modelTasks: undefined,
        nativeDispatch: undefined,
    };
}

export async function applyBranchChange(
    request: RoomBranchChange,
    room: RoomRecord,
    io: RoomBranchIO,
    effectiveReason: RoomReason,
): Promise<RoomRecord> {
    if (room.receipts.includes(request.operationId)) return room;
    if (room.revision !== request.revision) fail('ROOM_CONFLICT');
    if (room.active) fail('ROOM_BUSY');
    if (effectiveReason === 'unverified') fail('ROOM_UNVERIFIED');
    const {activeBranchId, branches} = normalizeBranches(room, effectiveReason);
    let updated: RoomRecord;
    if (request.kind === 'branch.create') updated = await createBranch(request, room, io, activeBranchId, branches, effectiveReason);
    else if (request.kind === 'branch.switch') updated = await switchBranch(request, room, io, activeBranchId, branches, effectiveReason);
    else if (request.kind === 'branch.rename') updated = renameBranch(request, room, activeBranchId, branches);
    else updated = await deleteBranch(request, room, io, activeBranchId, branches, effectiveReason);
    return {...updated, receipts: [...updated.receipts.slice(-127), request.operationId]};
}

async function createBranch(
    request: Extract<RoomBranchChange, {kind: 'branch.create'}>,
    room: RoomRecord,
    io: RoomBranchIO,
    activeBranchId: string,
    branches: RoomBranchSummary[],
    effectiveReason: RoomReason,
): Promise<RoomRecord> {
    if (branches.length >= MAX_BRANCHES) fail('ROOM_BRANCH_LIMIT');
    const forkId = request.forkMessageId;
    let messages: RoomRecord['messages'] = [];
    if (forkId !== undefined) {
        const index = room.messages.findIndex(item => item.id === forkId);
        if (index < 0) fail('ROOM_BRANCH_INVALID');
        messages = room.messages.slice(0, index + 1);
    }
    const inherit = forkId !== undefined ? request.inheritArtifacts !== false : request.inheritArtifacts === true;
    const artifacts = inherit ? room.artifacts.map(item => ({...item})) : [];
    const name = request.name !== undefined
        ? validateBranchName(request.name, branches)
        : autoBranchName(branches, forkId !== undefined);
    const now = Date.now();
    const id = randomUUID();
    await io.write(activeBranchId, snapshotActive(room, activeBranchId, effectiveReason));
    const summary: RoomBranchSummary = {
        id,
        name,
        ...(forkId !== undefined ? {parentBranchId: activeBranchId, forkMessageId: forkId} : {}),
        createdAt: now,
        updatedAt: now,
        messageCount: messages.length,
        artifactCount: artifacts.length,
        usedTokens: 0,
        reason: 'ready',
    };
    const nextState: RoomBranchState = {
        id, messages, artifacts, usedTokens: 0, turns: 0, reason: 'ready', updatedAt: now,
    };
    return applyBranchState(room, nextState, [...branches, summary]);
}

async function switchBranch(
    request: Extract<RoomBranchChange, {kind: 'branch.switch'}>,
    room: RoomRecord,
    io: RoomBranchIO,
    activeBranchId: string,
    branches: RoomBranchSummary[],
    effectiveReason: RoomReason,
): Promise<RoomRecord> {
    if (request.branchId === activeBranchId) return {...room, activeBranchId, branches};
    if (!branches.some(item => item.id === request.branchId)) fail('ROOM_BRANCH_NOT_FOUND');
    const target = await io.read(request.branchId);
    if (!target) return fail('ROOM_BRANCH_NOT_FOUND');
    await io.write(activeBranchId, snapshotActive(room, activeBranchId, effectiveReason));
    return applyBranchState(room, target, branches);
}

function renameBranch(
    request: Extract<RoomBranchChange, {kind: 'branch.rename'}>,
    room: RoomRecord,
    activeBranchId: string,
    branches: RoomBranchSummary[],
): RoomRecord {
    const target = branches.find(item => item.id === request.branchId);
    if (!target) fail('ROOM_BRANCH_NOT_FOUND');
    const name = validateBranchName(request.name, branches.filter(item => item.id !== request.branchId));
    const next = branches.map(item => item.id === request.branchId ? {...item, name} : item);
    return {...room, activeBranchId, branches: next};
}

async function deleteBranch(
    request: Extract<RoomBranchChange, {kind: 'branch.delete'}>,
    room: RoomRecord,
    io: RoomBranchIO,
    activeBranchId: string,
    branches: RoomBranchSummary[],
    _effectiveReason: RoomReason,
): Promise<RoomRecord> {
    if (branches.length <= 1) fail('ROOM_BRANCH_INVALID');
    if (!branches.some(item => item.id === request.branchId)) fail('ROOM_BRANCH_NOT_FOUND');
    const remaining = branches.filter(item => item.id !== request.branchId);
    await io.remove(request.branchId);
    if (request.branchId !== activeBranchId) return {...room, activeBranchId, branches: remaining};
    const fallback = [...remaining].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const target = await io.read(fallback.id) ?? {
        id: fallback.id, messages: [], artifacts: [], usedTokens: 0, turns: 0, reason: 'ready' as const, updatedAt: Date.now(),
    };
    return applyBranchState(room, target, remaining);
}

import {createModuleLogger} from '@nestos/common';
import type {RoomReason, RoomView} from '@nestos/app-contracts/services';

export interface RoomTurnResult {
    tokens: number;
    text?: string;
    durationMs?: number;
    reason?: RoomReason;
    nativeSession?: RoomView['nativeSession'];
    code?: string;
}
const log = createModuleLogger('room');
export function roomErrorCode(error: unknown): string {
    const value = error as {code?: unknown; name?: unknown; status?: unknown};
    if (typeof value?.code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(value.code)) return value.code;
    if (value?.name === 'TimeoutError') return 'ROOM_TIMEOUT';
    if (typeof value?.status === 'number') return `HTTP_${value.status}`;
    return 'ROOM_FAILED';
}
export function setRoomFailure(error: unknown, reason: RoomReason, tokens: number, stage?: string): RoomTurnResult {
    const code = roomErrorCode(error);
    if (stage) log.warn('room.turn', {stage, code, result: 'failure'});
    return {reason, tokens, code};
}

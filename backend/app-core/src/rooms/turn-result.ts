import {createModuleLogger} from '@nestos/common';
import type {RoomReason, RoomView} from '@nestos/app-contracts/services';

export interface RoomTurnResult {
    tokens: number;
    handoff?: import('@nestos/llm-context').ChatMessage;
    text?: string;
    durationMs?: number;
    reason?: RoomReason;
    nativeSession?: RoomView['nativeSession'];
    code?: string;
}
export const workflowAuthorizationErrors=new Set(['EACCES','EPERM','HTTP_401','HTTP_403','ROOM_TARGET_UNAVAILABLE',
    'ROOM_MODEL_UNAVAILABLE','ROOM_CHAIN_MODEL_UNAVAILABLE','EXTERNAL_CREDENTIAL_MISSING','AUTH_REQUIRED','FORBIDDEN','UNAUTHORIZED','INVALID_API_KEY']);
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

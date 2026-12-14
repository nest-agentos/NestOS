import {createModuleLogger} from '@nestos/common';

const log = createModuleLogger('workbench-room');

export function roomErrorCode(error: unknown, fallback: string): string {
    const failure = error as {details?: {workflowCode?: unknown}; code?: unknown} | undefined;
    const code = failure?.details?.workflowCode ?? failure?.code;
    return typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : fallback;
}

export async function roomOperation<T>(operation: 'room.read' | 'room.change', stage: string, operationId: string,
    execute: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const metadata = () => ({operationId, stage, durationMs: Math.round(performance.now() - started)});
    try {
        const result = await execute();
        log.debug(operation, {...metadata(), result: 'success'});
        return result;
    } catch (error) {
        const code = roomErrorCode(error, operation === 'room.read' ? 'ROOM_READ_FAILED' : 'ROOM_CHANGE_FAILED');
        log.warn(operation, {...metadata(), result: 'failure', code});
        throw error;
    }
}

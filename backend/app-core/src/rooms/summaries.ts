import {createModuleLogger, randomUUID} from '@nestos/common';
import type {LocalApplicationServices, RoomSummary} from '@nestos/app-contracts/services';
import {mapConcurrent} from '../utils/map-concurrent';
import {roomExecutionSession} from './execution-session';
import type {RoomStore} from './store';

const log = createModuleLogger('room');
type ActivityReader = Pick<LocalApplicationServices['kernel']['kernel'], 'sessionActivity'>;

/** Read the activity index of legacy rooms that predate room timestamps. */
export async function roomSummaries(store: Pick<RoomStore, 'list'>, kernel: ActivityReader | undefined, projectId: string): Promise<RoomSummary[]> {
    const rooms = await store.list(projectId);
    const missing = rooms.filter(room => !room.updatedAt && !room.activityAt);
    if (!missing.length || !kernel?.sessionActivity) return rooms;
    const operationId = randomUUID(), started = performance.now();
    const rows = await mapConcurrent(missing, 4, room => readActivity(kernel, projectId, room.id, operationId));
    const dates = new Map(missing.map((room, index) => [room.id, rows[index]]));
    const resolved = rows.filter(Boolean).length;
    log.debug('room.summary.activity', {operationId, stage: 'legacy-activity', source: 'kernel-session-activity',
        result: resolved === missing.length ? 'success' : 'partial',
        requested: missing.length, resolved, durationMs: Math.round(performance.now() - started)});
    return rooms.map(room => {
        const activityAt = dates.get(room.id);
        return activityAt ? {...room, activityAt} : room;
    }).sort((a, b) => (b.updatedAt ?? b.activityAt ?? 0) - (a.updatedAt ?? a.activityAt ?? 0) || a.id.localeCompare(b.id));
}

async function readActivity(kernel: ActivityReader, projectId: string, roomId: string, operationId: string): Promise<number | undefined> {
    const started = performance.now();
    try {
        const activity = await kernel.sessionActivity!(roomExecutionSession({projectId, roomId}));
        const value = activity.lastActivityAt || activity.latestExit?.at;
        if (value && Number.isSafeInteger(value) && value > 0) return value;
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        log.debug('room.summary.activity', {operationId, stage: 'execution-index', result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'ROOM_ACTIVITY_READ_FAILED',
            durationMs: Math.round(performance.now() - started)});
    }
}

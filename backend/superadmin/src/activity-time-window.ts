import {FSError} from '@nestos/vfs-core';

const DAY_MS = 86_400_000;

export interface ActivityWindowQuery {days?: number; endUtc?: string}
export interface ActivityWindow {start: number; end: number}

export function parseActivityUtc(value: string): number {
    const time = Date.parse(value);
    const canonical = value.replace(/(\d{2}:\d{2}:\d{2})Z$/, '$1.000Z');
    return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : NaN;
}

export function activityWindow({days = 7, endUtc}: ActivityWindowQuery, now: number): ActivityWindow {
    if (!Number.isSafeInteger(days) || days < 1 || days > 31) throw new FSError('EINVAL', 'Days must be an integer from 1 to 31');
    const end = endUtc === undefined ? now : parseActivityUtc(endUtc);
    if (!Number.isFinite(end) || end > now) {
        throw new FSError('EINVAL', 'Provide an ISO UTC end time at or before the host clock');
    }
    return {start: end - days * DAY_MS, end};
}

export function within(interval: ActivityWindow, at?: number): boolean {
    return at !== undefined && at >= interval.start && at < interval.end;
}

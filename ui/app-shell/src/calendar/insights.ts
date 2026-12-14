import {dateKey, eventSpanOnDay, onDay, shiftDate, type CalendarEvent} from './model';

export interface FreeSlot {startMin: number; endMin: number; durationMin: number}

export interface DaySummary {
    day: string;
    totalCount: number;
    allDayCount: number;
    timedCount: number;
    busyMinutes: number;
    freeMinutes: number;
    conflictCount: number;
    conflictKeys: Set<string>;
    freeSlots: FreeSlot[];
}

export interface PositionedEvent {
    event: CalendarEvent;
    startMin: number;
    endMin: number;
    column: number;
    columns: number;
    conflict: boolean;
}

export interface NextUpItem {
    kind: 'ongoing' | 'upcoming';
    event: CalendarEvent;
    minutes: number;
}

interface Interval {event: CalendarEvent; startMin: number; endMin: number}

function dayIntervals(events: CalendarEvent[], day: string): Interval[] {
    const items: Interval[] = [];
    for (const event of events) {
        const span = eventSpanOnDay(event, day);
        if (span) items.push({event, startMin: span.startMin, endMin: span.endMin});
    }
    return items.sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);
}

/** Merge overlapping minute ranges into sorted disjoint busy spans. */
function mergeRanges(ranges: Array<{startMin: number; endMin: number}>): Array<{startMin: number; endMin: number}> {
    if (!ranges.length) return [];
    const sorted = [...ranges].sort((a, b) => a.startMin - b.startMin);
    const merged = [{...sorted[0]!}];
    for (const current of sorted.slice(1)) {
        const last = merged[merged.length - 1]!;
        if (current.startMin <= last.endMin) last.endMin = Math.max(last.endMin, current.endMin);
        else merged.push({...current});
    }
    return merged;
}

export function detectDayConflicts(events: CalendarEvent[], day: string): {keys: Set<string>; pairs: number} {
    const items = dayIntervals(events, day), keys = new Set<string>();
    let pairs = 0;
    for (let i = 0; i < items.length; i++) {
        const current = items[i]!;
        for (let j = i + 1; j < items.length && items[j]!.startMin < current.endMin; j++) {
            keys.add(current.event.key);
            keys.add(items[j]!.event.key);
            pairs++;
        }
    }
    return {keys, pairs};
}

export function findFreeSlots(events: CalendarEvent[], day: string, workStart = 540, workEnd = 1080, minSlot = 30): FreeSlot[] {
    const clamped = dayIntervals(events, day)
        .map(item => ({startMin: Math.max(workStart, item.startMin), endMin: Math.min(workEnd, item.endMin)}))
        .filter(item => item.endMin > item.startMin);
    const busy = mergeRanges(clamped);
    const slots: FreeSlot[] = [];
    let cursor = workStart;
    for (const span of busy) {
        if (span.startMin - cursor >= minSlot) slots.push({startMin: cursor, endMin: span.startMin, durationMin: span.startMin - cursor});
        cursor = Math.max(cursor, span.endMin);
    }
    if (workEnd - cursor >= minSlot) slots.push({startMin: cursor, endMin: workEnd, durationMin: workEnd - cursor});
    return slots;
}

export function summarizeDay(events: CalendarEvent[], day: string): DaySummary {
    const matches = events.filter(event => onDay(event, day));
    const allDayCount = matches.filter(event => event.allDay).length;
    const intervals = dayIntervals(matches, day);
    const busyMinutes = mergeRanges(intervals).reduce((sum, span) => sum + (span.endMin - span.startMin), 0);
    const {keys, pairs} = detectDayConflicts(matches, day);
    const freeSlots = findFreeSlots(matches, day);
    const freeMinutes = freeSlots.reduce((sum, slot) => sum + slot.durationMin, 0);
    return {day, totalCount: matches.length, allDayCount, timedCount: intervals.length,
        busyMinutes, freeMinutes, conflictCount: pairs, conflictKeys: keys, freeSlots};
}

/** Assign overlapping timed events into side-by-side timeline columns. */
export function layoutDayEvents(events: CalendarEvent[], day: string): PositionedEvent[] {
    const items = dayIntervals(events, day);
    const {keys} = detectDayConflicts(events, day);
    const clusters = buildClusters(items);
    return clusters.flatMap(cluster => packCluster(cluster, keys));
}

function buildClusters(items: Interval[]): Interval[][] {
    const clusters: Interval[][] = [];
    let current: Interval[] = [], maxEnd = -1;
    for (const item of items) {
        if (!current.length || item.startMin < maxEnd) {
            current.push(item);
            maxEnd = Math.max(maxEnd, item.endMin);
        } else {
            clusters.push(current);
            current = [item];
            maxEnd = item.endMin;
        }
    }
    if (current.length) clusters.push(current);
    return clusters;
}

function packCluster(cluster: Interval[], conflictKeys: Set<string>): PositionedEvent[] {
    const columnEnds: number[] = [];
    const placed = cluster.map(item => {
        let col = columnEnds.findIndex(end => end <= item.startMin);
        if (col === -1) {col = columnEnds.length; columnEnds.push(item.endMin);}
        else columnEnds[col] = item.endMin;
        return {...item, column: col};
    });
    const columns = Math.max(1, columnEnds.length);
    return placed.map(item => ({
        event: item.event, startMin: item.startMin, endMin: item.endMin,
        column: item.column, columns, conflict: conflictKeys.has(item.event.key),
    }));
}

export function findNextUp(events: CalendarEvent[], now = new Date()): NextUpItem | undefined {
    const nowMs = now.getTime(), today = dateKey(now), tomorrow = shiftDate(today, 1);
    const timed = events.filter(event => !event.allDay && (onDay(event, today) || onDay(event, tomorrow)))
        .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    const ongoing = timed.find(event => Date.parse(event.start) <= nowMs && Date.parse(event.end) > nowMs);
    if (ongoing) return {kind: 'ongoing', event: ongoing, minutes: Math.max(1, Math.ceil((Date.parse(ongoing.end) - nowMs) / 60000))};
    const upcoming = timed.find(event => Date.parse(event.start) > nowMs && Date.parse(event.start) - nowMs <= 86400000);
    if (upcoming) return {kind: 'upcoming', event: upcoming, minutes: Math.max(1, Math.ceil((Date.parse(upcoming.start) - nowMs) / 60000))};
    return undefined;
}

export function groupEventsByDay(events: CalendarEvent[], startDay: string, daysCount: number): Array<{day: string; events: CalendarEvent[]}> {
    const groups: Array<{day: string; events: CalendarEvent[]}> = [];
    for (let i = 0; i < daysCount; i++) {
        const day = shiftDate(startDay, i);
        const matches = sortDayEvents(events.filter(event => onDay(event, day)));
        if (matches.length) groups.push({day, events: matches});
    }
    return groups;
}

export function groupMatchingEvents(events: CalendarEvent[]): Array<{day: string; events: CalendarEvent[]}> {
    const byDay = new Map<string, CalendarEvent[]>();
    for (const event of events) {
        const day = event.allDay ? event.start : dateKey(new Date(event.start));
        const list = byDay.get(day) ?? [];
        list.push(event);
        byDay.set(day, list);
    }
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([day, list]) => ({day, events: sortDayEvents(list)}));
}

export function sortDayEvents(events: CalendarEvent[]): CalendarEvent[] {
    return [...events].sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
}

export function formatMinuteClock(minutes: number): string {
    const clamped = Math.max(0, Math.min(1440, Math.round(minutes)));
    const h = Math.floor(clamped / 60), m = clamped % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

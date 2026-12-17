import type {CalendarEvent} from '@nestos/app-contracts/calendar';
export type {CalendarEvent, CalendarSource, CalendarPerson, CalendarAttendee, AttendeeResponse} from '@nestos/app-contracts/calendar';
export {parseCalendarEvent} from '@nestos/app-contracts/calendar';

export type CalendarViewMode = 'month' | 'week' | 'day' | 'agenda';

export function dateKey(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function parseDateKey(day: string): Date {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date, 12, 0, 0);
}

export function shiftDate(day: string, days: number): string {
    const date = parseDateKey(day);
    date.setDate(date.getDate() + days);
    return dateKey(date);
}

export function onDay(event: CalendarEvent, date: string): boolean {
    if (event.allDay) return event.start <= date && event.end > date;
    const start = new Date(date + 'T00:00:00'), end = new Date(start);
    end.setDate(end.getDate() + 1);
    return Date.parse(event.start) < end.getTime() && Date.parse(event.end) > start.getTime();
}

export function monthDays(month: Date): string[] {
    const start = new Date(month.getFullYear(), month.getMonth(), 1);
    start.setDate(start.getDate() - (start.getDay() + 6) % 7);
    return Array.from({length: 42}, (_, index) => {
        const day = new Date(start);
        day.setDate(day.getDate() + index);
        return dateKey(day);
    });
}

export function weekDays(day: string): string[] {
    const base = parseDateKey(day);
    base.setDate(base.getDate() - (base.getDay() + 6) % 7);
    return Array.from({length: 7}, (_, index) => {
        const item = new Date(base);
        item.setDate(item.getDate() + index);
        return dateKey(item);
    });
}

export function eventSpanOnDay(event: CalendarEvent, day: string): {startMin: number; endMin: number} | undefined {
    if (event.allDay) return undefined;
    const dayStart = new Date(day + 'T00:00:00').getTime(), dayEnd = dayStart + 86400000;
    const startMs = Math.max(dayStart, Date.parse(event.start)), endMs = Math.min(dayEnd, Date.parse(event.end));
    if (endMs <= startMs) return undefined;
    return {startMin: Math.floor((startMs - dayStart) / 60000), endMin: Math.ceil((endMs - dayStart) / 60000)};
}

export function durationMinutes(event: CalendarEvent): number {
    if (event.allDay) return Math.max(1, Math.round((Date.parse(event.end + 'T00:00:00Z') - Date.parse(event.start + 'T00:00:00Z')) / 86400000)) * 1440;
    return Math.max(1, Math.round((Date.parse(event.end) - Date.parse(event.start)) / 60000));
}

export function matchesCalendarQuery(event: CalendarEvent, query: string): boolean {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return true;
    const fields = [event.title, event.location, event.description, event.sourceName,
        event.organizer?.name ?? '', event.organizer?.email ?? '',
        ...event.attendees.flatMap(item => [item.name ?? '', item.email ?? ''])];
    return fields.some(value => value.toLocaleLowerCase().includes(needle));
}

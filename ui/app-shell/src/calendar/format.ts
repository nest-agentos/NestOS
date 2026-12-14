import {formatCalendarDate, formatClockTime} from '@nestos/ui-common';
import {getLocale, t} from '@nestos/common';
import {dateKey, shiftDate, type CalendarEvent, type CalendarPerson, type CalendarSource} from './model';

const PALETTE = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899', '#06b6d4', '#ef4444', '#6366f1'];

export const label = (key: string, params?: Record<string, string | number>) =>
    t(`calendar.${key}` as Parameters<typeof t>[0], params);

export function sourceColor(index: number): string {
    if (index < 0) return PALETTE[0]!;
    return index < PALETTE.length ? PALETTE[index]! : `hsl(${Math.round((index * 137.5) % 360)} 62% 46%)`;
}

export function eventColor(event: CalendarEvent, sources: CalendarSource[]): string {
    return sourceColor(sources.findIndex(source => source.id === event.sourceId));
}

export function timeRangeLabel(event: CalendarEvent): string {
    if (event.allDay) return label('allDay');
    const locale = getLocale();
    return `${formatClockTime(new Date(event.start), locale, {hour: '2-digit', minute: '2-digit'})} – ${formatClockTime(new Date(event.end), locale, {hour: '2-digit', minute: '2-digit'})}`;
}

export function startClockLabel(event: CalendarEvent): string {
    if (event.allDay) return label('allDay');
    return formatClockTime(new Date(event.start), getLocale(), {hour: '2-digit', minute: '2-digit'});
}

export function formatDuration(minutes: number): string {
    const rounded = Math.max(0, Math.round(minutes));
    const hours = Math.floor(rounded / 60), mins = rounded % 60;
    if (hours === 0) return label('durationMinutes', {minutes: mins});
    if (mins === 0) return label('durationHours', {hours});
    return label('durationHoursMinutes', {hours, minutes: mins});
}

export function formatCountdown(minutes: number): string {
    if (minutes < 60) return label('inMinutes', {minutes: Math.max(1, minutes)});
    const hours = Math.round(minutes / 6) / 10;
    return label('inHours', {hours});
}

export function personLabel(person: CalendarPerson): string {
    if (person.name && person.email && person.name !== person.email) return `${person.name} (${person.email})`;
    return person.name || person.email || '';
}

export function weekdayNames(style: 'short' | 'narrow' = 'short'): string[] {
    const monday = new Date(2024, 0, 1), locale = getLocale();
    return Array.from({length: 7}, (_, index) => {
        const day = new Date(monday);
        day.setDate(day.getDate() + index);
        return formatCalendarDate(day, locale, {weekday: style});
    });
}

export function relativeDayTag(day: string, today = dateKey(new Date())): string | undefined {
    if (day === today) return label('today');
    if (day === shiftDate(today, 1)) return label('tomorrow');
    return undefined;
}

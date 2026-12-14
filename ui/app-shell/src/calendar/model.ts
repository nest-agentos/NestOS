export type CalendarViewMode = 'month' | 'week' | 'day' | 'agenda';

export interface CalendarSource {id: string; name: string; account?: string; archivedAt?: number}

export interface CalendarPerson {name?: string; email?: string; self?: boolean}

export type AttendeeResponse = 'accepted' | 'tentative' | 'declined' | 'needsAction';

export interface CalendarAttendee extends CalendarPerson {
    status?: AttendeeResponse;
    optional?: boolean;
    organizer?: boolean;
}

export interface CalendarEvent {
    key: string; id: string; sourceId: string; sourceName: string; title: string;
    start: string; end: string; allDay: boolean; location: string; description: string; timeZone: string;
    status?: string;
    organizer?: CalendarPerson;
    attendees: CalendarAttendee[];
    recurring: boolean;
    updated?: string;
    meetingUrl?: string;
    htmlLink?: string;
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const RESPONSES = new Set<AttendeeResponse>(['accepted', 'tentative', 'declined', 'needsAction']);
const MEETING_URL_RE = /https:\/\/(?:meet\.google\.com|[\w-]*\.?zoom\.us|teams\.microsoft\.com|vc\.feishu\.cn|meetings\.feishu\.cn|meeting\.tencent\.com|meet\.jit\.si|whereby\.com|webex\.com|[\w.-]+\.webex\.com)\/[^\s<>"')\]}]+/i;

/** Archive paths scope identities to an account/calendar, including legacy source strings. */
export function parseCalendarEvent(content: string, path: string): CalendarEvent | undefined {
    const data = object(JSON.parse(content));
    if (!text(data.id)) throw new Error('CALENDAR_EVENT_ID_REQUIRED');
    if (data.status === 'cancelled') return;
    const begin = object(data.start), finish = object(data.end), allDay = !!text(begin.date);
    const start = text(allDay ? begin.date : begin.dateTime ?? data.start);
    const end = text(allDay ? finish.date : finish.dateTime ?? data.end);
    if (!validDate(start, allDay) || !validDate(end, allDay) || endValue(end, allDay) <= endValue(start, allDay))
        throw new Error('CALENDAR_EVENT_DATES_INVALID');
    const sourceId = path.slice(0, path.lastIndexOf('/')) || '/', source = object(data.source), calendar = object(data.calendar);
    const sourceName = [text(source.name) || text(calendar.account), text(calendar.name) || text(calendar.id)].filter(Boolean).join(' · ')
        || sourceId.split('/').filter(Boolean).slice(-3).join(' / ') || text(data.source);
    const location = text(data.location), description = text(data.description);
    return {
        key: path, id: text(data.id), sourceId, sourceName, title: text(data.summary) || text(data.title),
        start, end, allDay, location, description, timeZone: text(begin.timeZone),
        status: text(data.status) || undefined, organizer: parsePerson(data.organizer),
        attendees: parseAttendees(data.attendees), recurring: isRecurring(data),
        updated: text(data.updated) || undefined, meetingUrl: extractMeetingUrl(data, location, description),
        htmlLink: safeHttpsUrl(text(data.htmlLink)),
    };
}

function parsePerson(value: unknown): CalendarPerson | undefined {
    const item = object(value);
    const name = text(item.displayName) || text(item.name) || undefined;
    const email = text(item.email) || undefined;
    if (!name && !email) return undefined;
    return {name, email, self: item.self === true || undefined};
}

function parseAttendees(value: unknown): CalendarAttendee[] {
    if (!Array.isArray(value)) return [];
    const list: CalendarAttendee[] = [];
    for (const raw of value) {
        const person = parsePerson(raw);
        if (!person) continue;
        const item = object(raw), status = text(item.responseStatus) as AttendeeResponse;
        list.push({...person, status: RESPONSES.has(status) ? status : undefined,
            optional: item.optional === true || undefined, organizer: item.organizer === true || undefined});
    }
    return list;
}

function isRecurring(data: RecordValue): boolean {
    return (Array.isArray(data.recurrence) && data.recurrence.length > 0) || !!text(data.recurringEventId);
}

function safeHttpsUrl(raw: string): string | undefined {
    if (!raw) return undefined;
    try {
        const parsed = new URL(raw.replace(/[.,;!?]+$/, ''));
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : undefined;
    } catch {return undefined;}
}

function extractMeetingUrl(data: RecordValue, location: string, description: string): string | undefined {
    const direct = safeHttpsUrl(text(data.hangoutLink)) ?? safeHttpsUrl(text(data.meetingUrl));
    if (direct) return direct;
    const entries = object(data.conferenceData).entryPoints;
    if (Array.isArray(entries)) {
        for (const entry of entries) {
            const url = safeHttpsUrl(text(object(entry).uri));
            if (url) return url;
        }
    }
    const match = (location + '\n' + description).match(MEETING_URL_RE);
    return match ? safeHttpsUrl(match[0]) : undefined;
}

function validDate(value: string, allDay: boolean): boolean {
    if (allDay) return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
    return /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
}

const endValue = (value: string, allDay: boolean) => Date.parse(value + (allDay ? 'T00:00:00Z' : ''));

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

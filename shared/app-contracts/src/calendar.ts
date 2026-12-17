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

export interface CalendarSnapshot {events: CalendarEvent[]; sources: CalendarSource[]; warnings: string[]}

/** One authorized workspace lifetime. Changes since the initial read cause a catch-up invalidation. */
export interface CalendarView {
    readonly initial: CalendarSnapshot;
    readCalendar(): Promise<CalendarSnapshot>;
    onCalendarChange(listener: () => void): () => void;
    dispose(): Promise<void>;
}

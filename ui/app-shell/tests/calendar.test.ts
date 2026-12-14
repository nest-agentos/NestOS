// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {parseCalendarEvent, onDay, monthDays, weekDays, matchesCalendarQuery} from '../src/calendar/model';
import {detectDayConflicts, findFreeSlots, layoutDayEvents, summarizeDay, findNextUp} from '../src/calendar/insights';
import {readCalendar} from '../src/calendar/read';
import {CalendarWorkbench, type CalendarAiRequest} from '../src/calendar';

const event = (title = 'Meeting') => ({id: 'same-id', source: {name: 'Other provider'}, summary: title,
    start: {date: '2026-11-01'}, end: {date: '2026-11-03'}});

const timedEvent = (id: string, title: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
    id, source: {name: 'Work'}, summary: title, start: {dateTime: start}, end: {dateTime: end}, ...extra,
});

async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const files = await manager.openFileSystem('/home/admin/calendar');
    for (const account of ['account-one', 'account-two']) {
        await files.driver.createDirectory({name: account, recursive: true});
        await files.driver.createFile({name: 'event.json', parentPath: '/' + account, content: JSON.stringify(event(account))});
    }
    return {files, manager};
}

it('scopes equal event IDs to separate sources and respects exclusive all-day ends', () => {
    const one = parseCalendarEvent(JSON.stringify(event()), '/one/a.json')!;
    const two = parseCalendarEvent(JSON.stringify(event()), '/two/a.json')!;
    expect(one.id).toBe(two.id); expect(one.key).not.toBe(two.key); expect(one.sourceId).not.toBe(two.sourceId);
    expect(onDay(one, '2026-11-01')).toBe(true); expect(onDay(one, '2026-11-02')).toBe(true); expect(onDay(one, '2026-11-03')).toBe(false);
    expect(monthDays(new Date(2026, 10, 1))).toHaveLength(42);
    expect(monthDays(new Date(2026, 10, 1))[0]).toBe('2026-10-26');
    expect(weekDays('2026-12-13')).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
});

it('validates dates and cancelled events without interpreting untrusted HTML', () => {
    expect(parseCalendarEvent(JSON.stringify({id: 'cancelled', status: 'cancelled'}), '/one/a.json')).toBeUndefined();
    expect(() => parseCalendarEvent(JSON.stringify({...event(), start: {date: '2026-02-30'}}), '/a.json')).toThrow('CALENDAR_EVENT_DATES_INVALID');
    expect(() => parseCalendarEvent(JSON.stringify({...event(), start: {dateTime: '2026-11-01T10:00:00'}, end: {dateTime: '2026-11-01T11:00:00'}}), '/a.json')).toThrow();
    const timed = parseCalendarEvent(JSON.stringify({...event(), start: {dateTime: '2026-11-01T00:30:00+08:00'}, end: {dateTime: '2026-11-01T01:00:00+08:00'}}), '/one/a.json')!;
    expect(timed.allDay).toBe(false);
    expect(onDay(timed, new Date(timed.start).toLocaleDateString('sv-SE'))).toBe(true);
});

it('parses organizer, attendees, recurrence, and only safe HTTPS meeting URLs', () => {
    const rich = parseCalendarEvent(JSON.stringify(timedEvent('rich-1', 'Design Sync', '2026-12-13T10:00:00Z', '2026-12-13T11:00:00Z', {
        organizer: {displayName: 'Alice', email: 'alice@example.com'},
        attendees: [
            {displayName: 'Bob', email: 'bob@example.com', responseStatus: 'accepted'},
            {email: 'carol@example.com', responseStatus: 'tentative', optional: true},
        ],
        recurrence: ['RRULE:FREQ=WEEKLY'],
        description: 'Join at https://meet.google.com/abc-defg-hij for review.',
        htmlLink: 'javascript:alert(1)',
    })), '/work/rich.json')!;
    expect(rich.organizer?.name).toBe('Alice');
    expect(rich.attendees).toHaveLength(2);
    expect(rich.attendees[0]?.status).toBe('accepted');
    expect(rich.recurring).toBe(true);
    expect(rich.meetingUrl).toBe('https://meet.google.com/abc-defg-hij');
    expect(rich.htmlLink).toBeUndefined();
    expect(matchesCalendarQuery(rich, 'bob@example.com')).toBe(true);
    expect(matchesCalendarQuery(rich, 'nobody')).toBe(false);
});

it('computes conflicts, free focus slots, column packing, and next-up status', () => {
    const tz = '2026-12-13';
    const localIso = (h: number, m = 0) => {
        const d = new Date(2026, 11, 13, h, m, 0);
        const off = -d.getTimezoneOffset();
        const sign = off >= 0 ? '+' : '-';
        const abs = Math.abs(off);
        return `${tz}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    };
    const e1 = parseCalendarEvent(JSON.stringify(timedEvent('e1', 'Standup', localIso(9, 30), localIso(10, 30))), '/work/e1.json')!;
    const e2 = parseCalendarEvent(JSON.stringify(timedEvent('e2', 'Overlap', localIso(10, 0), localIso(11, 0))), '/work/e2.json')!;
    const e3 = parseCalendarEvent(JSON.stringify(timedEvent('e3', 'Afternoon', localIso(14, 0), localIso(15, 0))), '/work/e3.json')!;
    const events = [e1, e2, e3];
    const conflicts = detectDayConflicts(events, tz);
    expect(conflicts.pairs).toBe(1);
    expect(conflicts.keys.has(e1.key)).toBe(true);
    expect(conflicts.keys.has(e2.key)).toBe(true);
    expect(conflicts.keys.has(e3.key)).toBe(false);
    const free = findFreeSlots(events, tz);
    expect(free).toEqual([
        {startMin: 540, endMin: 570, durationMin: 30},
        {startMin: 660, endMin: 840, durationMin: 180},
        {startMin: 900, endMin: 1080, durationMin: 180},
    ]);
    const summary = summarizeDay(events, tz);
    expect(summary.busyMinutes).toBe(150);
    expect(summary.freeMinutes).toBe(390);
    expect(summary.conflictCount).toBe(1);
    const layout = layoutDayEvents(events, tz);
    const p1 = layout.find(item => item.event.key === e1.key)!;
    const p2 = layout.find(item => item.event.key === e2.key)!;
    expect(p1.columns).toBe(2);
    expect(p2.columns).toBe(2);
    expect(p1.column).not.toBe(p2.column);
    const ongoing = findNextUp(events, new Date(2026, 11, 13, 9, 45, 0));
    expect(ongoing?.kind).toBe('ongoing');
    expect(ongoing?.event.id).toBe('e1');
    const upcoming = findNextUp(events, new Date(2026, 11, 13, 12, 0, 0));
    expect(upcoming?.kind).toBe('upcoming');
    expect(upcoming?.event.id).toBe('e3');
});

it('reads multiple providers, preserves empty sources and surfaces invalid material without reading checkpoints', async () => {
    const {files, manager} = await fixture();
    try {
        await files.driver.createFile({name: '.sync.json', parentPath: '/account-one', content: '{private-checkpoint'});
        await files.driver.createDirectory({name: 'empty', recursive: true});
        await files.driver.createFile({name: '.calendar-source.json', parentPath: '/empty', content: JSON.stringify({format: 'nestos.calendar-source', version: 1, name: 'Empty calendar', archivedAt: 1})});
        await files.driver.createFile({name: 'bad.json', parentPath: '/account-two', content: 'private invalid data'});
        const snapshot = await readCalendar(files, new AbortController().signal);
        expect(snapshot.events).toHaveLength(2); expect(snapshot.sources).toHaveLength(3);
        expect(snapshot.warnings).toEqual(['CALENDAR_EVENT_JSON_INVALID']);
        expect(snapshot.sources.some(source => source.name === 'Empty calendar')).toBe(true);
    } finally {await manager.dispose();}
});

it('filters sources independently, restores the date route and releases subscriptions', async () => {
    const {files, manager} = await fixture();
    const sidebar = document.createElement('aside'), editor = document.createElement('main');
    document.body.append(sidebar, editor);
    const selected = vi.fn(), scanners = vi.fn(async () => {}), unsubscribe = vi.fn();
    const observer = vi.spyOn(files, 'onAny').mockReturnValue(unsubscribe);
    const workbench = new CalendarWorkbench({files, sidebar, editor, selected, scanners});
    try {
        await workbench.start(); await workbench.openResource('/2026-11-01');
        expect(editor.querySelectorAll('.calendar__event')).toHaveLength(2);
        const checkbox = sidebar.querySelector<HTMLInputElement>('[data-calendar-source]')!;
        checkbox.checked = false; checkbox.dispatchEvent(new Event('change', {bubbles: true}));
        expect(editor.querySelectorAll('.calendar__event')).toHaveLength(1);
        editor.querySelector<HTMLButtonElement>('.calendar__event')!.click();
        expect(editor.querySelector('.calendar__detail')).not.toBeNull();
        expect(workbench.getActiveResourceId()).toContain('account-two');
        const search = sidebar.querySelector<HTMLInputElement>('[data-calendar-search]')!;
        search.value = 'missing'; search.dispatchEvent(new Event('input', {bubbles: true}));
        expect(editor.querySelectorAll('.calendar__event')).toHaveLength(0);
        const manage = sidebar.querySelector<HTMLButtonElement>('[data-calendar-action=scanners]')!;
        manage.click();
        workbench.suspendForRecovery(); await workbench.destroy();
        manage.click();
        expect(scanners).toHaveBeenCalledOnce();
        expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {observer.mockRestore(); await workbench.destroy(); await manager.dispose(); sidebar.remove(); editor.remove();}
});

it('switches views, persists view recovery, and invokes AI only on explicit user actions with error handling', async () => {
    const {files, manager} = await fixture();
    const sidebar = document.createElement('aside'), editor = document.createElement('main');
    document.body.append(sidebar, editor);
    const requests: CalendarAiRequest[] = [];
    const askAI = vi.fn(async (req: CalendarAiRequest) => {
        requests.push(req);
        if (req.action === 'conflicts') throw Object.assign(new Error('CALL_TARGET_UNAVAILABLE'), {code: 'CALL_TARGET_UNAVAILABLE'});
    });
    const workbench = new CalendarWorkbench({files, sidebar, editor, selected: vi.fn(), scanners: vi.fn(async () => {}), askAI});
    try {
        await workbench.start();
        await workbench.openResource('/2026-11-01');
        expect(askAI).not.toHaveBeenCalled();

        // Switch to Week, Day, and Agenda views
        editor.querySelector<HTMLButtonElement>('[data-calendar-view=week]')!.click();
        expect(editor.querySelector('.calendar__timeline[data-timeline-cols="7"]')).not.toBeNull();
        expect((workbench.captureRecovery() as {viewMode: string}).viewMode).toBe('week');

        editor.querySelector<HTMLButtonElement>('[data-calendar-view=day]')!.click();
        expect(editor.querySelector('.calendar__timeline[data-timeline-cols="1"]')).not.toBeNull();

        editor.querySelector<HTMLButtonElement>('[data-calendar-view=agenda]')!.click();
        expect(editor.querySelector('.calendar__schedule')).not.toBeNull();

        // Open AI bar and trigger briefing + custom question + error path
        editor.querySelector<HTMLButtonElement>('[data-calendar-action=toggle-ai]')!.click();
        expect(editor.querySelector('.calendar__ai-bar')).not.toBeNull();
        editor.querySelector<HTMLButtonElement>('[data-calendar-ai=briefing]')!.click();
        await vi.waitFor(() => expect(askAI).toHaveBeenCalledTimes(1));
        expect(requests[0]?.action).toBe('briefing');
        expect(requests[0]?.operationId).toMatch(/^[0-9a-f-]{36}$/);
        expect(requests[0]?.context).toContain('2026-11-01');

        const aiInput = editor.querySelector<HTMLInputElement>('[data-calendar-ai-input]')!;
        aiInput.value = 'When am I free this week?';
        aiInput.dispatchEvent(new Event('input', {bubbles: true}));
        editor.querySelector<HTMLFormElement>('[data-calendar-ai-form]')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
        await vi.waitFor(() => expect(askAI).toHaveBeenCalledTimes(2));
        expect(requests[1]?.action).toBe('ask');
        expect(requests[1]?.prompt).toBe('When am I free this week?');

        editor.querySelector<HTMLButtonElement>('[data-calendar-ai=conflicts]')!.click();
        await vi.waitFor(() => expect(editor.querySelector('.calendar__ai-error')?.textContent).toContain('CALL_TARGET_UNAVAILABLE'));
    } finally {await workbench.destroy(); await manager.dispose(); sidebar.remove(); editor.remove();}
});

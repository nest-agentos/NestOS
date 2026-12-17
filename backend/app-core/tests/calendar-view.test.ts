import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {openCalendarView} from '../src/calendar/view';
import {restrictApplicationFiles} from '../src/host/application-access';

const event = (title = 'Meeting') => ({id: 'same-id', source: {name: 'Other provider'}, summary: title,
    start: {date: '2026-11-01'}, end: {date: '2026-11-03'}});

async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const files = await manager.openFileSystem('/home/admin/calendar');
    for (const account of ['account-one', 'account-two']) {
        await files.driver.createDirectory({name: account, recursive: true});
        await files.driver.createFile({name: 'event.json', parentPath: '/' + account, content: JSON.stringify(event(account))});
    }
    return {files, manager};
}

it('reads multiple providers, preserves empty sources and surfaces invalid material without reading checkpoints', async () => {
    const {files, manager} = await fixture();
    try {
        await files.driver.createFile({name: '.sync.json', parentPath: '/account-one', content: '{private-checkpoint'});
        await files.driver.createDirectory({name: 'empty', recursive: true});
        await files.driver.createFile({name: '.calendar-source.json', parentPath: '/empty', content: JSON.stringify({format: 'nestos.calendar-source', version: 1, name: 'Empty calendar', archivedAt: 1})});
        await files.driver.createFile({name: 'bad.json', parentPath: '/account-two', content: 'private invalid data'});
        const snapshotNames = vi.fn();
        const view = await openCalendarView(manager, {snapshot: snapshotNames});
        const snapshot = view.initial;
        await view.dispose();
        expect(snapshotNames).not.toHaveBeenCalled();
        expect(snapshot.events).toHaveLength(2); expect(snapshot.sources).toHaveLength(3);
        expect(snapshot.warnings).toEqual(['CALENDAR_EVENT_JSON_INVALID']);
        expect(snapshot.sources.some(source => source.name === 'Empty calendar')).toBe(true);
    } finally {await manager.dispose();}
});

it('captures invalidations between snapshot and subscription and releases the observer on close', async () => {
    const {files, manager} = await fixture();
    const view = await openCalendarView(manager);
    try {
        await files.driver.createFile({name: 'late.json', parentPath: '/', content: JSON.stringify(event('Late'))});
        const invalidate = vi.fn();
        const off = view.onCalendarChange(invalidate);
        expect(invalidate).toHaveBeenCalledOnce();
        expect(view.initial.events).toHaveLength(2);
        expect((await view.readCalendar()).events).toHaveLength(3);
        off();
        await files.driver.createDirectory({name: 'silent', recursive: true});
        expect(invalidate).toHaveBeenCalledOnce();
        await view.dispose();
        await expect(view.readCalendar()).rejects.toMatchObject({name: 'AbortError'});
    } finally {await view.dispose(); await manager.dispose();}
});

it('includes only display names of connected calendar sources and tolerates unavailable names', async () => {
    const {files, manager} = await fixture();
    try {
        await files.driver.createFile({name: '.calendar-source.json', parentPath: '/account-one',
            content: JSON.stringify({format: 'nestos.calendar-source', version: 1, account: 'acc1', name: 'Mine'})});
        const snapshot = vi.fn().mockResolvedValueOnce({connections: [
            {id: 'acc1', name: 'Work', token: 'secret'}, {id: 'acc2', name: 'Unrelated'},
        ]}).mockRejectedValueOnce(new Error('secret'));
        const view = await openCalendarView(manager, {snapshot});
        expect(view.initial.events.find(item => item.sourceId === '/account-one')?.sourceName).toBe('Work · Mine');
        expect(JSON.stringify(view.initial)).not.toMatch(/secret|Unrelated/);
        expect((await view.readCalendar()).warnings).toEqual(['CALENDAR_SOURCE_NAMES_UNAVAILABLE']);
        await view.dispose();
    } finally {await manager.dispose();}
});

it('checks the root before calling the calendar reader', async () => {
    const calendarView = vi.fn();
    const client = {services: {vfs: {}, sessionRepository: {}, sessionManager: {}}, backend: {calendarView}};
    const restricted = restrictApplicationFiles(client as never, ['/home/admin/notes']);
    await expect(restricted.backend.calendarView()).rejects.toMatchObject({code: 'EACCES'});
    expect(calendarView).not.toHaveBeenCalled();
});

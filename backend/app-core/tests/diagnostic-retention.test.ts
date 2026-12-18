import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend, type IFileSystem} from '@nestos/vfs-core';
import type {DiagnosticEvent} from '@nestos/app-contracts/services';
import {DiagnosticJournal} from '../src/diagnostics/journal';
import {initial} from '../src/diagnostics/series';
import {maxBytes} from '../src/diagnostics/store';

const path = '/var/log/application-diagnostics.seq', budget = 512 * 1024;
const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of releases.splice(0).reverse()) await close();
    vi.restoreAllMocks();
});

async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    releases.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({parentPath: '/var/log', name: 'application-diagnostics.seq', type: 'seqfile', recursive: true});
    return fs;
}
async function open(fs: IFileSystem) {
    const journal = new DiagnosticJournal();
    releases.push(() => journal.dispose());
    await journal.attach(fs);
    await journal.flush();
    return journal;
}
function input(index: number) {
    return {module: 'application', operation: 'diagnostic.fixture', stage: 'close', result: 'success', level: 'info',
        projectId: 'fixture', connectionId: 'node-' + String(index).padStart(3, '0'), operationId: 'o'.repeat(100),
        requestId: 'r'.repeat(140), causeCodes: Array(8).fill('X'.repeat(70))} as const;
}
function previousEvent(index: number): DiagnosticEvent {
    const event: DiagnosticEvent = {...input(index), id: 'event-' + String(index).padStart(3, '0'), timestamp: 1700000000000 + index};
    return {...event, series: {...initial(event), endedAt: event.timestamp, ending: 'restarted'}};
}
async function writeHistory(fs: IFileSystem, format: string, events: {id: string}[]) {
    if (format === 'legacy') return fs.meta.seq!.setEntry(path, 'events', JSON.stringify(events));
    const rows = Object.fromEntries(events.map(event => ['event:' + event.id, JSON.stringify(event)]));
    const index = JSON.stringify({version: 2, revision: 7, ids: events.map(event => event.id)});
    await fs.meta.seq!.setEntries(path, {index, ...rows});
}
async function seed(fs: IFileSystem, format = 'v2') {
    const events = Array.from({length: 148}, (_, index) => previousEvent(index));
    expect(events.reduce((size, event) => size + JSON.stringify(event).length * 2, 0)).toBeGreaterThan(budget);
    expect(JSON.stringify(events.slice(1)).length * 2).toBeLessThanOrEqual(budget);
    await writeHistory(fs, format, events);
    return events;
}
async function persisted(fs: IFileSystem) {
    const seq = fs.meta.seq!;
    const index = JSON.parse((await seq.getEntry(path, 'index'))!) as {ids: string[]; revision: number};
    const rows = await seq.getEntries(path, index.ids.map(id => 'event:' + id));
    const events = index.ids.map(id => JSON.parse(rows['event:' + id]) as DiagnosticEvent);
    expect(events.map(item => item.id)).toEqual(index.ids);
    expect(JSON.stringify(events).length * 2).toBeLessThanOrEqual(budget);
    return {index, events};
}
async function verifyRestart(fs: IFileSystem, last: string) {
    const reopened = await open(fs);
    expect((await reopened.query()).persistence).toBe('ready');
    expect((await reopened.query()).events[0].id).toBe(last);
    const next = reopened.record(input(999));
    await reopened.dispose();
    const again = await open(fs);
    expect((await again.query()).persistence).toBe('ready');
    expect((await again.query()).events[0].id).toBe(next.id);
}

it.each(['endSource', 'dispose'])('bounds the stored journal when %s expands near-limit series and remains writable after restart', async action => {
    expect(maxBytes).toBe(budget);
    const fs = await fixture(), journal = await open(fs);
    for (let i = 0; i < 190; i++) journal.record(input(i));
    await journal.flush();
    const before = await persisted(fs);
    const nextSize = (JSON.stringify(before.events.at(-1)).length + 1) * 2;
    expect(JSON.stringify(before.events).length * 2).toBeGreaterThan(budget - nextSize);
    if (action === 'dispose') await journal.dispose();
    else {journal.endSource({projectId: 'fixture'}, 'recovered'); await journal.flush();}
    const {events} = await persisted(fs);
    expect(events.length).toBeLessThan(before.events.length);
    expect(events.map(item => item.id)).toEqual(before.index.ids.slice(-events.length));
    expect(events.every(item => item.series?.ending === (action === 'dispose' ? 'restarted' : 'recovered'))).toBe(true);
    expect(await fs.meta.seq!.getEntry(path, 'event:' + before.index.ids[0])).toBeNull();
    await journal.dispose();
    await verifyRestart(fs, before.index.ids.at(-1)!);
});

it.each(['legacy', 'v2'])('atomically retains the latest complete events in a slightly oversized %s journal', async format => {
    const fs = await fixture(), events = await seed(fs, format);
    const commits: string[][] = [];
    const stop = fs.on('seq:committed', event => commits.push((event.payload.changes ?? []).map(change => change.type + ':' + change.key)));
    const journal = await open(fs);
    stop();
    expect((await journal.query()).persistence).toBe('ready');
    const {index, events: retained} = await persisted(fs);
    expect(index.revision).toBeGreaterThan(format === 'v2' ? 7 : 0);
    expect(retained).toEqual(events.slice(1));
    expect(await fs.meta.seq!.getEntry(path, 'event:event-000')).toBeNull();
    expect(await fs.meta.seq!.getEntry(path, 'events')).toBeNull();
    const deleted = format === 'legacy' ? 'delete:events' : 'delete:event:event-000';
    expect(commits).toContainEqual(expect.arrayContaining(['set:index', deleted]));
    await journal.dispose();
    await verifyRestart(fs, events.at(-1)!.id);
});

it.each(['legacy', 'v2'])('migrates the historical nestos-node module from %s without retaining unrecognized data', async format => {
    const fs = await fixture(), regular = previousEvent(1), renamed = previousEvent(2);
    const historical = {...renamed, module: 'nestos-node', body: 'PRIVATE_FIXTURE', token: 'PRIVATE_FIXTURE'};
    await writeHistory(fs, format, [regular, historical]);
    const journal = await open(fs), expected = {...renamed, module: 'cells'};
    const page = await journal.query({module: 'cells'});
    expect(page.persistence).toBe('ready');
    expect(page.events).toEqual([expected]);
    expect((await persisted(fs)).events).toEqual([regular, expected]);
    expect(await fs.meta.seq!.getEntry(path, 'events')).toBeNull();
    await journal.dispose();
    await verifyRestart(fs, renamed.id);
});

async function expectReadOnlyFailure(fs: IFileSystem, key: string, privateValue: string) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seq = fs.meta.seq!, keys = ['events', 'index', key], saved = await seq.getEntries(path, keys);
    const writes = vi.fn(), stop = fs.on('seq:committed', writes);
    const journal = await open(fs);
    expect(await journal.query()).toMatchObject({persistence: 'unavailable', persistenceError: {stage: 'load'}});
    journal.record(input(100));
    await journal.dispose();
    stop();
    expect(writes).not.toHaveBeenCalled();
    expect(await seq.getEntries(path, keys)).toEqual(saved);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(privateValue);
}

it.each(['legacy', 'v2'])('leaves %s data with an unknown module untouched', async format => {
    const fs = await fixture(), event = {...previousEvent(8), module: 'nestos-node-unknown'};
    await writeHistory(fs, format, [event]);
    await expectReadOnlyFailure(fs, 'event:' + event.id, event.module);
});

it.each(['missing', 'identity', 'syntax'])('rejects %s corruption even on a row due for eviction and never rewrites it', async damage => {
    const fs = await fixture(), events = await seed(fs), seq = fs.meta.seq!;
    const key = 'event:' + events[0].id;
    if (damage === 'missing') await seq.deleteEntry(path, key);
    else await seq.setEntry(path, key, damage === 'syntax' ? '{PRIVATE_FIXTURE' : JSON.stringify(events[1]));
    await expectReadOnlyFailure(fs, key, 'PRIVATE_FIXTURE');
});

it('persists the first success immediately and commits repeats at a fixed 250 ms deadline', async () => {
    const fs = await fixture(), journal = await open(fs), event = input(1);
    const writes = vi.fn(), stop = fs.on('seq:committed', writes);
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
    try {
        const first = journal.record(event);
        await vi.advanceTimersByTimeAsync(0);
        expect(writes).toHaveBeenCalledOnce();
        journal.record(event);
        await vi.advanceTimersByTimeAsync(150);
        journal.record(event);
        await vi.advanceTimersByTimeAsync(99);
        expect((await journal.query()).totalOccurrences).toBe(3);
        expect(writes).toHaveBeenCalledOnce();
        expect((await persisted(fs)).events[0].series?.count).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(writes).toHaveBeenCalledTimes(2);
        expect((await persisted(fs)).events).toMatchObject([{id: first.id, series: {count: 3}}]);
        await vi.advanceTimersByTimeAsync(250);
        expect(writes).toHaveBeenCalledTimes(2);
    } finally {stop(); vi.useRealTimers();}
});

it.each(['failure', 'flush', 'dispose'])('persists pending successes immediately on %s without a late extra commit', async action => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fs = await fixture(), journal = await open(fs), event = input(2);
    journal.record(event);
    await journal.flush();
    const writes = vi.fn(), stop = fs.on('seq:committed', writes);
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
    try {
        journal.record(event);
        await vi.advanceTimersByTimeAsync(20);
        expect(writes).not.toHaveBeenCalled();
        if (action === 'failure') journal.record({...event, result: 'failure', level: 'warn', code: 'EIO'});
        else if (action === 'dispose') await journal.dispose();
        else await journal.flush();
        await vi.advanceTimersByTimeAsync(0);
        expect(writes).toHaveBeenCalledOnce();
        const {events} = await persisted(fs);
        expect(events[0].series?.count).toBe(2);
        if (action === 'failure') expect(events[1]).toMatchObject({result: 'failure', code: 'EIO'});
        await vi.advanceTimersByTimeAsync(250);
        expect(writes).toHaveBeenCalledOnce();
    } finally {stop(); vi.useRealTimers();}
});

it('coalesces distinct read diagnostics at one fixed deadline and flushes on disposal', async () => {
    const fs = await fixture(), journal = await open(fs);
    const writes = vi.fn(), stop = fs.on('seq:committed', writes);
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
    try {
        journal.record(input(1), 'batch');
        await vi.advanceTimersByTimeAsync(150);
        journal.record(input(2), 'batch');
        expect((await journal.query()).events).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(99);
        expect(writes).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(writes).toHaveBeenCalledOnce();
        journal.record(input(3), 'batch');
        await journal.dispose();
        expect((await persisted(fs)).events).toHaveLength(3);
        await vi.advanceTimersByTimeAsync(250);
        expect(writes).toHaveBeenCalledTimes(2);
    } finally {stop(); vi.useRealTimers();}
});

import {createFileSystemSource, MemoryBackend, type DirectoryPageResult, type IFileSystem, type StoragePageResult} from '@nestos/vfs-core';
import {createDirectoryView, prepareFileDirectory, createVFSBrowser, createVFSUI, type BrowserNode, type BrowserSource} from '@nestos/vfs-ui';

type Metric = {operation: string; ms: number; elements: number; calls: number; producerWrites?: number; reads?: Record<string, number>};
const host = document.querySelector('main')!;
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const metrics: Metric[] = [];
let calls = 0;
let reads: Record<string, number> = {};
function record(key: string, count = 1) { reads[key] = (reads[key] ?? 0) + count; }

function check(condition: unknown, code: string): asserts condition {
    if (!condition) throw Error(code);
}

// Include a layout and a paint opportunity. Seed data is prepared outside the timed operations.
async function measure(operation: string, action: () => unknown) {
    reads = {};
    const previous = calls, started = performance.now();
    await action();
    await frame();
    void host.offsetHeight;
    await frame();
    const ms = Math.round((performance.now() - started) * 10) / 10;
    metrics.push({operation, ms, elements: host.getElementsByTagName('*').length, calls: calls - previous, ...(Object.keys(reads).length && {reads})});
}

const id = (n: number) => 'item-' + String(n).padStart(7, '0');
const mounted = (key: string) => host.querySelector('[data-item-id="' + key + '"]');
function source(size: number, depth: number, wide = false) {
    const groups: BrowserNode[] = Array.from({length: depth}, (_, i) =>
        ({id: 'd' + i, parentId: i ? 'd' + (i - 1) : null, label: 'Group ' + i, kind: 'directory'}));
    const parentId = groups.at(-1)?.id ?? null;
    const files: BrowserNode[] = Array.from({length: size}, (_, i) =>
        ({id: id(i), label: id(i), parentId, kind: wide ? 'directory' : 'file',
            modifiedAt: 1700000000000 + i, tags: ['tag-' + (i % 10)]}));
    const index = new Map([...groups, ...files].map(row => [row.id, row]));
    let notify: (() => void) | undefined;
    const port: BrowserSource = {
        get: async key => {calls++; return index.get(key);},
        children: async key => {calls++; return key === parentId ? files : groups.filter(row => row.parentId === key);},
        subscribe: listener => {calls++; notify = () => listener({parentIds: [parentId]}); return () => {notify = undefined;};},
    };
    return {port, subscribed: () => !!notify, burst(round = 0) {
        for (let i = 0; i < 500; i++) {
            const row = {...files[i]!, label: 'Changed ' + i + ' r' + round};
            files[i] = row;
            index.set(row.id, row);
            notify?.();
        }
    }};
}

async function navigation(size: number, depth: number) {
    const data = source(size, depth);
    const ui = createVFSBrowser({container: host, source: data.port, selection: true, sort: {by: 'title'}});
    const last = id(size - 1);
    try {
        await measure('navigation.cold', () => ui.start());
        check(host.querySelector('[data-item-id]'), 'NO_ROWS');
        await measure('navigation.reveal', () => ui.reveal(last));
        check(ui.getSnapshot().activeId === last && mounted(last), 'REVEAL_MISSING');
        await measure('navigation.search', () => ui.setQuery(last));
        check(mounted(last), 'SEARCH_MISSING');
        await measure('navigation.clear', () => ui.setQuery(''));
        const selected = Array.from({length: Math.min(1000, size)}, (_, i) => id(i));
        await measure('navigation.bulk', () => {
            ui.select(selected);
            check(ui.getSelection().length === selected.length, 'BULK_LOST');
        });
        await measure('navigation.burst', () => data.burst());
        check(metrics.at(-1)!.calls === 1, 'BURST_NOT_COALESCED');
        check(ui.getSnapshot().selectedIds.length === selected.length, 'REFRESH_SELECTION_LOST');
        ui.setQuery('Changed 499');
        await frame();
        check(host.textContent?.includes('Changed 499'), 'STALE_UPDATE');
    } finally {ui.destroy();}
    check(!data.subscribed(), 'OBSERVER_LEAK');
}

function turn(last: boolean) {
    const select = host.querySelector<HTMLSelectElement>('.vfs-pagination select');
    check(select, 'MISSING_PAGER');
    select.selectedIndex = last ? select.length - 1 : 0;
    select.dispatchEvent(new Event('change', {bubbles: true}));
}

async function directory(size: number) {
    const entries = Array.from({length: size}, (_, i) => ({name: id(size - i - 1), id: id(size - i - 1), type: 'file',
        size: i, modified: 1700000000000 + i, created: 1600000000000 + i}));
    let selected: string[] = [], view: ReturnType<typeof createDirectoryView>;
    await measure('directory.cold', () => {
        view = createDirectoryView({title: 'Directory', path: '/', entries, open() {}, select: ids => {selected = ids;}});
        host.append(view.element);
    });
    const search = host.querySelector<HTMLInputElement>('input[type=search]')!;
    const filter = (value: string) => {search.value = value; search.dispatchEvent(new Event('input'));};
    const first = () => host.querySelector('tbody tr')?.getAttribute('data-resource-id');
    try {
        await measure('directory.check', () => host.querySelector<HTMLInputElement>('tbody input[type=checkbox]')!.click());
        check(selected.length === 1, 'ROW_SELECTION_LOST');
        await measure('directory.all', () => host.querySelector<HTMLInputElement>('thead input[type=checkbox]')!.click());
        check(Number(selected.length) === size, 'SELECT_ALL_INCOMPLETE');
        await measure('directory.sort', () => host.querySelector<HTMLElement>('th[data-column=name] button')!.click());
        check(first() === id(size - 1), 'SORT_FAILED');
        await measure('directory.search', () => filter(id(size - 1)));
        check(first() === id(size - 1), 'DIRECTORY_SEARCH_MISSING');
        await measure('directory.clear', () => filter(''));
        check(Number(selected.length) === size, 'FILTER_SELECTION_LOST');
        await measure('directory.lastPage', () => turn(true));
        const last = host.querySelector<HTMLInputElement>('tbody tr:last-child input[type=checkbox]');
        check(last?.checked && last.dataset.selectionId === id(0), 'PAGE_SELECTION_LOST');
    } finally {view!.destroy();}
}

async function wide(size: number) {
    const data = source(size, 0, true);
    const ui = createVFSBrowser({container: host, source: data.port, sort: {by: 'title'}});
    try {
        await measure('wide.cold', () => ui.start());
        await measure('wide.refresh', () => ui.refresh());
        check(metrics.at(-1)!.calls === 1 && mounted(id(0)), 'COLLAPSED_DIRECTORY_READ');
    } finally {ui.destroy();}
    check(!data.subscribed(), 'OBSERVER_LEAK');
}

async function stress(size: number) {
    const data = source(size, 0);
    const ui = createVFSBrowser({container: host, source: data.port, selection: true, sort: {by: 'title'},
        actions: ['pin', 'archive', 'export', 'move'].map(key => ({
            id: key, label: key, placements: ['inline', 'selection'],
            state: ({selection, target}) => ({visible: true, enabled: !!target || selection.length > 0}), async run() {},
        }))});
    try {
        await ui.start();
        for (let n = 0; n < 20; n++) {
            const ids = Array.from({length: Math.min(1000, size)}, (_, i) => id((i + n) % size));
            await measure('stress.round', () => {
                turn(n % 2 === 0);
                ui.select(ids);
                data.burst(n);
            });
            check(metrics.at(-1)!.calls === 1, 'BURST_NOT_COALESCED');
            const selection = ui.getSelection();
            check(selection.length === ids.length && selection[0]?.label === 'Changed ' + n + ' r' + n, 'STALE_SELECTION');
            check(mounted(n % 2 ? id(0) : id(size - 1)), 'WRONG_PAGE');
            check(host.querySelectorAll('[data-item-type]').length <= 100, 'UNBOUNDED_DOM');
        }
    } finally {ui.destroy();}
    check(!data.subscribed(), 'OBSERVER_LEAK');
    return summarizeRounds();
}

function summarizeRounds() {
    const sorted = metrics.map(row => row.ms).sort((a, b) => a - b);
    const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
    return [{operation: 'stress.max', ms: sorted.at(-1), p50: percentile(0.5), p95: percentile(0.95), rounds: metrics.length,
        calls: Math.max(...metrics.map(row => row.calls)), elements: Math.max(...metrics.map(row => row.elements))}];
}

// Count browser-side subscriptions and reads at the driver boundary, excluding the fixture producer.
function instrument(fs: IFileSystem): IFileSystem {
    const driver = new Proxy(fs.driver, {
        get(target, property) {
            const value = Reflect.get(target, property);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
                calls++;
                const result = Reflect.apply(value, target, args);
                if (!['getChildren', 'getChildrenPage', 'readDirectoryWindow', 'getNodes', 'getNode', 'getNodeType', 'readContent'].includes(String(property))) return result;
                record(String(property));
                return Promise.resolve(result).then(data => {
                    if (Array.isArray(data)) record('uiNodes', data.length);
                    if (property === 'getChildrenPage' || property === 'readDirectoryWindow') record('uiNodes', (data as DirectoryPageResult).nodes.length);
                    return data;
                });
            };
        },
    });
    return Object.create(fs, {driver: {value: driver}});
}

function trackStorage(backend: MemoryBackend) {
    return new Proxy(backend, {get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        if (!['list', 'listEntries', 'statMany', 'read', 'listPage'].includes(String(property))) return value.bind(target);
        return async (...args: unknown[]) => {
            const result = await Reflect.apply(value, target, args);
            record(String(property));
            if (Array.isArray(result)) record(String(property) + 'Rows', result.length);
            if (property === 'listPage') record('pageRows', (result as StoragePageResult).nodes.length);
            return result;
        };
    }});
}

async function dataset(size: number) {
    const backend = new MemoryBackend();
    await backend.init();
    const bytes = new Uint8Array(0);
    for (let i = 0; i < size; i++) await backend.write('/' + id(i), bytes);
    return createFileSystemSource({backend: trackStorage(backend), viewId: 'benchmark'});
}

async function engine(size: number) {
    const owner = await dataset(size);
    const ui = createVFSUI({sessionListContainer: host, autoSelectFirst: false, persistence: false,
        sort: {by: 'title'}}, instrument(owner.fs));
    try {
        await measure('engine.cold', () => ui.start());
        check(mounted('/' + id(0)), 'ENGINE_NOT_READY');
        await writeBatch(ui, owner.fs, 'Changed', i => i);
        await writeBatch(ui, owner.fs, 'Distributed', i => Math.floor(i * size / 500));
    } finally {
        ui.destroy();
        await owner.dispose();
    }
}

async function writeBatch(ui: ReturnType<typeof createVFSUI>, fs: IFileSystem, prefix: string, offset: (i: number) => number) {
    const path = (i: number) => '/' + id(offset(i));
    const label = (i: number) => prefix + ' ' + i;
    await measure('engine.' + prefix.toLowerCase(), async () => {
        for (let i = 0; i < 500; i++) await fs.driver.updateMetadata(path(i), {title: label(i)});
        const deadline = performance.now() + 10000;
        while (ui.getNode(path(499))?.metadata.title !== label(499)) {
            check(performance.now() < deadline, 'ENGINE_BATCH_TIMEOUT');
            await frame();
        }
    });
    metrics.at(-1)!.producerWrites = 500;
    check(reads.getNodes === 1 && reads.uiNodes === 500 && reads.statManyRows === 500, 'BATCH_READ_AMPLIFICATION');
    check(!reads.list && !reads.listEntries && !reads.read && !reads.listPage, 'UNEXPECTED_DIRECTORY_OR_CONTENT_READ');
    for (let i = 0; i < 500; i++) check(ui.getNode(path(i))?.metadata.title === label(i), 'ENGINE_STALE_NODE');
    if (prefix === 'Changed') check(mounted(path(0))?.textContent?.includes(label(0)), 'ENGINE_STALE_ROW');
}

async function pageAction(operation: string, action: () => unknown, expected: string, ordered = false) {
    const first = () => host.querySelector('tbody tr')?.getAttribute('data-resource-id');
    await measure('pages.' + operation, async () => {
        await action();
        const deadline = performance.now() + 10000;
        while (first() !== '/' + expected || !reads.uiNodes || (ordered && !host.querySelector('.vfs-pagination select'))) {
            check(performance.now() < deadline, 'PAGE_TIMEOUT_' + operation);
            await frame();
        }
    });
    const rows = host.querySelectorAll('tbody tr').length;
    check(rows <= 100 && reads.uiNodes === rows && !reads.list && !reads.read, 'PAGE_READ_AMPLIFICATION');
    if (ordered) {
        check(reads.getChildrenPage === 1 && reads.listEntries === 1 && reads.statManyRows === rows, 'SORTED_PAGE_IO');
    } else {
        check(reads.readDirectoryWindow === 1 && !reads.listEntries && !reads.statMany, 'UNEXPECTED_WINDOW_IO');
        check(reads.listPage === 1 && reads.pageRows <= rows + 1, 'WINDOW_OVERREAD');
        check(!host.querySelector('.vfs-pagination select'), 'UNEXPECTED_TOTAL');
    }
}

async function pages(size: number) {
    const owner = await dataset(size), fs = instrument(owner.fs);
    const lifetime = new AbortController();
    let view: ReturnType<typeof createDirectoryView> | undefined;
    try {
        await pageAction('cold', async () => {
            const data = await prepareFileDirectory(fs, '/', {signal: lifetime.signal});
            view = createDirectoryView({title: 'Files', path: '/', ...data, open() {}});
            host.append(view.element);
        }, id(0));
        const step = (direction: 'first' | 'last') =>
            host.querySelector<HTMLButtonElement>('.vfs-pagination > button:' + direction + '-child')!.click();
        await pageAction('next', () => step('last'), id(100));
        await pageAction('back', () => step('first'), id(0));
        const search = host.querySelector<HTMLInputElement>('input[type=search]')!;
        const filter = (value: string) => {search.value = value; search.dispatchEvent(new Event('input'));};
        await pageAction('search', () => filter(id(size - 1)), id(size - 1));
        await pageAction('clear', () => filter(''), id(0));
        const sort = () => host.querySelector<HTMLButtonElement>('th[data-column=name] button')!.click();
        await pageAction('ascending', sort, id(0), true);
        await pageAction('descending', sort, id(size - 1), true);
        await pageAction('last', () => turn(true), id((size - 1) % 100), true);
    } finally {
        lifetime.abort(); view?.destroy(); await owner.dispose();
    }
}

export async function run(scenario: string, size: number) {
    metrics.length = 0;
    host.replaceChildren();
    if (scenario === 'stress') return stress(size);
    if (scenario === 'directory') await directory(size);
    else if (scenario === 'pages') await pages(size);
    else if (scenario === 'engine') await engine(size);
    else if (scenario === 'wide') await wide(size);
    else await navigation(size, scenario === 'deep' ? 12 : 0);
    return metrics;
}

import {createDirectoryView, createVFSBrowser, type BrowserNode, type BrowserSource} from '@nestos/vfs-ui';

type Metric = {operation: string; ms: number; elements: number; calls: number};
const host = document.querySelector('main')!;
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const metrics: Metric[] = [];
let calls = 0;

function check(condition: unknown, code: string): asserts condition {
    if (!condition) throw Error(code);
}

// Include a layout and a paint opportunity. Data generation and HTTP are measured separately.
async function measure(operation: string, action: () => unknown) {
    const previous = calls, started = performance.now();
    await action();
    await frame();
    void host.offsetHeight;
    await frame();
    const ms = Math.round((performance.now() - started) * 10) / 10;
    metrics.push({operation, ms, elements: host.getElementsByTagName('*').length, calls: calls - previous});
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
            index.set(row.id, files[i] = row);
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
            state: ({selection, target}) => ({visible: true, enabled: !!target || selection.length > 0}), run() {},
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
    const sorted = metrics.map(row => row.ms).sort((a, b) => a - b);
    return [{operation: 'stress.max', ms: sorted.at(-1), p50: sorted[9], p95: sorted[18], rounds: metrics.length,
        calls: Math.max(...metrics.map(row => row.calls)), elements: Math.max(...metrics.map(row => row.elements))}];
}

export async function run(scenario: string, size: number) {
    metrics.length = 0;
    host.replaceChildren();
    if (scenario === 'stress') return stress(size);
    if (scenario === 'directory') await directory(size);
    else if (scenario === 'wide') await wide(size);
    else await navigation(size, scenario === 'deep' ? 12 : 0);
    return metrics;
}

import {build} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {loadavg} from 'node:os';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright-core';

const workloads = [
    {scenario: 'large', count: 128, bytes: 512 * 1024, limit: 32, inlineLimit: 32},
    {scenario: 'mixed', count: 384, bytes: 128 * 1024, limit: 100, inlineLimit: 300},
    {scenario: 'wide', count: 4096, bytes: 64, limit: 100, inlineLimit: 300},
];
const {values} = parseArgs({options: {scenario: {type: 'string', default: 'all'}}});
const selected = workloads.filter(row => values.scenario === 'all' || row.scenario === values.scenario);
if (!selected.length) throw Error('INVALID_WORKLOAD');
const bundle = await build({
    stdin: {contents: `
        export {createVFS} from './libraries/vfs-core/src/index.ts';
        export {IndexedDBBackend} from './libraries/vfsdriver-indexeddb/src/index.ts';
    `, resolveDir: process.cwd()},
    bundle: true, write: false, format: 'iife', globalName: 'benchmark', platform: 'browser',
});
const source = bundle.outputFiles[0].text;

// Each workload uses a fresh browser context. Only this synthetic origin is served.
async function seed({count, bytes, limit}) {
    const db = new window.benchmark.IndexedDBBackend({dbName: 'vfs-read-benchmark'});
    const {manager} = await window.benchmark.createVFS({rootBackend: db});
    const {driver} = await manager.openFileSystem('/scope');
    const dir = '/scope/files', file = i => dir + '/' + String(i).padStart(5, '0');
    const content = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(content.subarray(i, i + 65536));
    for (let i = 0; i < count; i += 16) {
        await Promise.all(Array.from({length: Math.min(16, count - i)}, (_, k) => db.write(file(i + k), content)));
    }
    await db.write('/scope/unrelated', content);
    const paths = Array.from({length: limit}, (_, i) => file(i));
    window.fixture = {manager, db, dir, paths: new Set(paths), driver};
}

function defineRuns({count, limit, inlineLimit}) {
    const {db, driver, dir} = window.fixture, paths = [...window.fixture.paths];
    let nextCursor;
    window.fixture.runs = {
        window: {length: limit, start: 0, run: async () => {
            const result = await driver.readDirectoryWindow('/files', {limit});
            nextCursor = result.nextCursor;
            return result;
        }},
        nextWindow: {length: limit, start: limit, run: () => driver.readDirectoryWindow('/files', {limit, cursor: nextCursor})},
        search: {length: 1, start: count - 1, run: () => driver.readDirectoryWindow('/files', {
            limit, query: String(count - 1).padStart(5, '0'),
        })},
        full: {length: count, run: () => driver.getChildren('/files', {fields: 'full'})},
        page: {length: limit, run: () => driver.getChildrenPage('/files', {limit, inlineLimit})},
        entries: {length: count, run: () => db.listEntries(dir)},
        statMany: {length: limit * 2, points: true, run: () => db.statMany([...paths, ...paths])},
        individual: {length: limit, points: true, calls: limit, run: () => Promise.all(paths.map(path => db.stat(path)))},
    };
}

// Measure keys and cloned inline records separately. Type-only probes never return a body.
function meter() {
    function count(stats, source, method, result) {
        if (method === 'getAllKeys' || method === 'openKeyCursor') {
            const keys = method === 'getAllKeys' ? result.length : Number(!!result);
            if (source.name === 'parentPath') stats.childKeys += keys;
            if (source.name === 'nodes') stats.primaryKeys += keys;
            return;
        }
        const rows = method === 'getAll' ? result : [method === 'openCursor' ? result?.value : result];
        for (const row of rows) {
            if (!(row?.content instanceof ArrayBuffer)) continue;
            stats.rows++;
            stats.bytes += row.content.byteLength;
            if (stats.points ? !window.fixture.paths.has(row.path) : row.parentPath !== window.fixture.dir) stats.unrelated++;
        }
    }
    function track(proto, method) {
        const original = proto[method];
        proto[method] = function (...args) {
            const request = original.apply(this, args), stats = window.fixture.stats;
            if (!stats) return request;
            if (method === 'transaction') stats.transactions++;
            else request.addEventListener('success', () => count(stats, this, method, request.result));
            return request;
        };
    }
    track(IDBDatabase.prototype, 'transaction');
    for (const proto of [IDBObjectStore.prototype, IDBIndex.prototype])
        for (const method of ['get', 'getAll', 'openCursor', 'getAllKeys', 'openKeyCursor']) track(proto, method);
}

function checks({count, bytes, limit}) {
    const {runs} = window.fixture;
    function checkValues(name, rows, maxRows) {
        if (rows.length !== runs[name].length) throw Error('INVALID_LENGTH_' + name);
        for (const [i, row] of rows.entries()) {
            const expected = String((runs[name].start ?? 0) + i % maxRows).padStart(5, '0');
            const node = row.node ?? row;
            if (node.name !== expected || node.size !== bytes) throw Error('INVALID_NODE_' + name);
        }
    }
    function checkWindow(name, result, stats, maxRows) {
        const {start, length} = runs[name], more = start + length < count;
        if (result.hasMore !== more || !!result.nextCursor !== more || 'total' in result) throw Error('INVALID_WINDOW_' + name);
        const bound = name === 'search' ? count : maxRows + 1;
        if (stats.childKeys + stats.primaryKeys > bound) throw Error('EXCESS_KEY_READS_' + name);
        if (stats.rows < length) throw Error('MISSING_READS_' + name);
    }
    window.fixture.verify = (name, result, stats) => {
        const {start, length} = runs[name];
        const maxRows = start === undefined ? (stats.points ? limit : count) : Math.min(length + 1, count - start);
        if (start !== undefined) checkWindow(name, result, stats, maxRows);
        checkValues(name, result.nodes ?? result, maxRows);
        if (name === 'page' && result.total !== count) throw Error('INVALID_TOTAL');
        if (stats.unrelated || stats.rows > maxRows || stats.bytes > maxRows * bytes) throw Error('EXCESS_READS_' + name);
        if (name === 'statMany' && stats.transactions !== 1) throw Error('SPLIT_SNAPSHOT');
    };
}

async function measure() {
    const {runs, db, verify} = window.fixture;
    const metrics = {};
    for (const [name, {run, length, points = false, calls = 1}] of Object.entries(runs)) {
        await db.close();
        await db.init();
        for (let i = 0; i < 4; i++) {
            const stats = {points, transactions: 0, childKeys: 0, primaryKeys: 0, rows: 0, bytes: 0, unrelated: 0};
            window.fixture.stats = stats;
            const start = performance.now();
            const result = await run();
            const ms = +(performance.now() - start).toFixed(1);
            window.fixture.stats = undefined;
            verify(name, result, stats);
            metrics[name] ??= {...stats, returned: length, calls, firstMs: ms, warmMs: []};
            if (i) metrics[name].warmMs.push(ms);
        }
    }
    return metrics;
}

async function trial(browser, workload) {
    const page = await browser.newPage();
    let http = 0;
    try {
        await page.route('**/*', route => route.request().isNavigationRequest()
            ? route.fulfill({contentType: 'text/html', body: '<!doctype html>'}) : route.abort());
        await page.goto('https://vfs-indexeddb.test/');
        await page.addScriptTag({content: source});
        await page.evaluate(seed, workload);
        await page.evaluate(defineRuns, workload);
        await page.evaluate(meter);
        await page.evaluate(checks, workload);
        page.on('request', request => { if (/^https?:/.test(request.url())) http++; });
        const metrics = await page.evaluate(measure);
        await page.evaluate(() => window.fixture.manager.dispose());
        console.log(JSON.stringify({...workload, http, metrics}));
        const timed = ['page', 'window', 'nextWindow', 'search'].flatMap(name => [metrics[name].firstMs, ...metrics[name].warmMs]);
        if (http || timed.some(ms => ms >= 5000)) process.exitCode = 1;
    } finally { await page.close(); }
}

const browser = await chromium.launch({
    executablePath: process.env.NESTOS_CHROMIUM_EXECUTABLE ?? '/usr/bin/google-chrome',
    headless: true, args: ['--disable-dev-shm-usage'],
});
try {
    const revision = cwd => execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd, encoding: 'utf8'}).trim();
    console.log(JSON.stringify({operation: 'vfs-indexeddb.benchmark', version: revision('.'), core: revision('libraries/vfs-core'),
        driver: revision('libraries/vfsdriver-indexeddb'), browser: browser.version(), load: loadavg(),
        bundleHash: createHash('sha256').update(source).digest('hex').slice(0, 16),
        firstRead: 'reopened connection after seeding, browser and OS caches retained'}));
    for (const workload of selected) await trial(browser, workload);
} finally { await browser.close(); }

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {Dir, promises as fs, writeFileSync, existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {availableParallelism, loadavg} from 'node:os';
import {resolve, join, basename} from 'node:path';
import {parseArgs} from 'node:util';
import {build} from 'esbuild';

const {values} = parseArgs({options: {size: {type: 'string', default: '100000'}}});
const sizes = {rows: Number(values.size), page: 100};
if (!Number.isSafeInteger(sizes.rows) || sizes.rows < 500 || sizes.rows > 1000000) throw Error('INVALID_WORKLOAD');
const require = createRequire(resolve('libraries/vfsdriver-local/package.json'));
const revision = cwd => execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd, encoding: 'utf8'}).trim();

async function loadSource(dir) {
    const outfile = join(dir, 'source.cjs');
    const sqlite = require.resolve('better-sqlite3');
    await build({stdin: {contents: `
        export {openLocalFSBackend} from './libraries/vfsdriver-local/src/index.ts';
        export {NodeFsOps} from './libraries/vfsdriver-local/src/node.ts';
        export {createFileSystemSource} from './libraries/vfs-core/src/index.ts';
    `, resolveDir: process.cwd()}, platform: 'node', bundle: true, format: 'cjs', outfile,
        plugins: [{name: 'local-sqlite', setup(api) {
            api.onResolve({filter: /^better-sqlite3$/}, () => ({path: sqlite, external: true}));
        }}]});
    return require(outfile);
}

console.log(JSON.stringify({operation: 'vfs-local.benchmark', time: new Date(), version: revision('.'),
    node: process.version, driver: revision('libraries/vfsdriver-local'), core: revision('libraries/vfs-core'),
    ...sizes, cpus: availableParallelism(), load: loadavg(), state: 'fresh source, OS cache not dropped'}));
await fs.mkdir(resolve('_nestos'), {recursive: true});
const scratch = await fs.mkdtemp(resolve('_nestos/vfs-local-'));
const rootDir = join(scratch, 'files');
let owner, backend, metrics;
const data = path => /^item-\d{6}$/.test(basename(path));

function resetCounters() {
    metrics = {names: 0, childStats: 0, otherStats: 0, fullLists: 0, bodyAccesses: 0};
    backend.resetSidecarStats();
}

function sidecarCounts() {
    return Object.fromEntries(Object.entries(backend.sidecarStats).filter(([, n]) => n));
}

// The isolated worker owns these probes until exit.
function instrument() {
    const read = Dir.prototype.read;
    Dir.prototype.read = async function (...args) {
        const row = await read.apply(this, args);
        if (metrics && row) metrics.names++;
        return row;
    };
    for (const op of ['lstat', 'open', 'readFile', 'readdir']) {
        const original = fs[op];
        fs[op] = (...args) => {
            if (metrics) {
                if (op === 'lstat') metrics[data(args[0]) ? 'childStats' : 'otherStats']++;
                else if (op === 'readdir') metrics.fullLists++;
                else if (data(args[0])) metrics.bodyAccesses++;
                else if (basename(args[0]) === '.gitignore') metrics.ruleAccesses = (metrics.ruleAccesses ?? 0) + 1;
            }
            return original(...args);
        };
    }
}

async function sample(run, stage, options, names, stats) {
    resetCounters();
    const start = performance.now();
    const page = await owner.fs.driver.readDirectoryWindow('/', {limit: sizes.page, hideGitignored: true, ...options});
    const elapsedMs = +(performance.now() - start).toFixed(3);
    const sidecar = sidecarCounts();
    console.log(JSON.stringify({run, stage, elapsedMs, api: 1, http: 0, returned: page.nodes.length,
        hasMore: page.hasMore, ...metrics, sidecar, load: loadavg()}));
    assert.equal(metrics.names, names);
    assert.equal(metrics.childStats, stats);
    assert.equal(metrics.bodyAccesses + metrics.fullLists, 0);
    assert.equal(sidecar.getMetaExtMany, Math.ceil(stats / 64));
    assert.equal('total' in page, false);
    assert.equal(page.hasMore, !!page.nextCursor);
    assert.equal(page.nodes.length, Math.min(sizes.page, stats));
    metrics = undefined;
    return page;
}

async function burst(first, next, last) {
    const calls = 32;
    const options = Array.from({length: calls}, (_, i) => !i ? {query: last} : i % 2 ? {} : {cursor: first.nextCursor});
    resetCounters();
    const start = performance.now();
    const times = await Promise.all(options.map(async option => {
        const page = await owner.fs.driver.readDirectoryWindow('/', {limit: sizes.page, hideGitignored: true, ...option});
        const expected = option.query ? [last] : (option.cursor ? next : first).nodes.map(node => node.name);
        assert.deepEqual(page.nodes.map(node => node.name), expected);
        return +(performance.now() - start).toFixed(3);
    }));
    const sorted = times.sort((a, b) => a - b);
    const sidecar = sidecarCounts();
    console.log(JSON.stringify({stage: 'concurrent', api: calls, http: 0, first: 16, second: 15, last: 1,
        p50Ms: sorted[15], p95Ms: sorted[30], maxMs: sorted.at(-1), ...metrics, sidecar, load: loadavg()}));
    assert.equal(metrics.names, sizes.rows + 101 * 16 + 201 * 15);
    assert.equal(metrics.childStats, 101 * 31 + 1);
    assert.equal(metrics.bodyAccesses + metrics.fullLists, 0);
    assert.equal(sidecar.getMetaExtMany, 63);
    metrics = undefined;
}

async function lastName() {
    let name;
    const dir = await fs.opendir(rootDir);
    try {
        for (let row; (row = await dir.read()); ) if (data(row.name)) name = row.name;
    } finally { await dir.close(); }
    return name;
}

async function ignored() {
    const rules = join(rootDir, '.gitignore');
    writeFileSync(rules, '');
    const last = await lastName();
    writeFileSync(rules, 'item-*\n!' + last + '\n');
    resetCounters();
    const start = performance.now();
    const page = await owner.fs.driver.readDirectoryWindow('/', {limit: sizes.page, hideGitignored: true});
    const elapsedMs = +(performance.now() - start).toFixed(3);
    const sidecar = sidecarCounts();
    console.log(JSON.stringify({stage: 'ignored', elapsedMs, api: 1, http: 0, returned: page.nodes.length,
        hasMore: page.hasMore, ...metrics, sidecar, load: loadavg()}));
    assert.deepEqual(page.nodes.map(node => node.name), [last]);
    assert.equal(page.hasMore, false);
    assert.ok([sizes.rows + 102, sizes.rows + 103].includes(metrics.names));
    assert.equal(metrics.childStats, 102);
    assert.equal(metrics.ruleAccesses, 1);
    assert.equal(metrics.bodyAccesses + metrics.fullLists, 0);
    assert.equal(sidecar.getMetaExtMany, 3);
    metrics = undefined;
}

async function test() {
    let last;
    for (let run = 0; run < 4; run++) {
        const first = await sample(run, 'first', {}, 101, 101);
        const next = await sample(run, 'second', {cursor: first.nextCursor}, 201, 101);
        assert.equal(new Set([...first.nodes, ...next.nodes].map(node => node.name)).size, 200);
        if (!last) last = await lastName();
        const result = await sample(run, 'last', {query: last}, sizes.rows, 1);
        assert.equal(result.nodes[0].name, last);
        assert.equal(result.hasMore, false);
        if (run === 3) await burst(first, next, last);
    }
}

try {
    const {NodeFsOps, openLocalFSBackend, createFileSystemSource} = await loadSource(scratch);
    await fs.mkdir(rootDir);
    const start = performance.now();
    for (let i = 0; i < sizes.rows; i++) writeFileSync(join(rootDir, 'item-' + String(i).padStart(6, '0')), 'x');
    console.log(JSON.stringify({creationMs: +(performance.now() - start).toFixed(2)}));
    backend = await openLocalFSBackend({rootDir, sidecarDir: join(scratch, 'db'), createFs: () => new NodeFsOps()});
    owner = await createFileSystemSource({backend, viewId: 'files'});
    instrument();
    await test();
    await ignored();
} finally {
    try {if (owner) await owner.dispose(); else await backend?.close();}
    finally {
        await fs.rm(scratch, {recursive: true, force: true});
        console.log(JSON.stringify({removed: !existsSync(scratch)}));
    }
}

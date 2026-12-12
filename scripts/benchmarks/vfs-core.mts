import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { createVFS, FSError, SEQ_FIELD_PREFIX, type IFileSystem } from '@nestos/vfs-core';
import { LocalFSBackend } from '@nestos/vfsdriver-local';
import { NodeFsOps } from '@nestos/vfsdriver-local/node';

const files = 12_000, records = 2048, concurrency = 64;
const operationId = randomUUID();
const file = (n: number) => 'item-' + String(n).padStart(5, '0') + '.seq';
const path = (n: number) => '/' + file(n);
const batch = Array.from({length: records}, (_, i) => ({fileIdOrPath: path(i), key: 'index'}));

class CountedFs extends NodeFsOps {
    afterRead?: () => Promise<void>;
    peakBatch = 0;
    statPaths = 0;
    activeReads = 0;
    peakReads = 0;
    activeStages = 0;
    peakStages = 0;
    largeReads = 0;
    override async readFileVersion(path: string, offset?: number, length?: number) {
        const file = await super.readFileVersion(path, offset, length);
        if (file && file.data.byteLength > 1024 * 1024) this.largeReads++;
        if (this.afterRead && path.endsWith('/shared')) await this.afterRead();
        return file;
    }
    override async readFileRange(...args: Parameters<NodeFsOps['readFileRange']>) {
        this.peakReads = Math.max(this.peakReads, ++this.activeReads);
        try { return await super.readFileRange(...args); }
        finally { this.activeReads--; }
    }
    override async stageFilePatch(...args: Parameters<NodeFsOps['stageFilePatch']>) {
        this.peakStages = Math.max(this.peakStages, ++this.activeStages);
        try {
            const staged = await super.stageFilePatch(...args);
            if (this.afterRead && args[0].endsWith('/shared')) await this.afterRead();
            return staged;
        } finally { this.activeStages--; }
    }
    override statMany(paths: string[]) {
        this.peakBatch = Math.max(this.peakBatch, paths.length);
        this.statPaths += paths.length;
        return super.statMany(paths);
    }
}

async function seed(root: string, fs: IFileSystem) {
    for (let start = 0; start < files; start += concurrency) {
        const entries = Array.from({length: Math.min(concurrency, files - start)}, (_, i) => file(start + i));
        await Promise.all(entries.map(name => writeFile(join(root, name), '')));
    }
    await fs.meta.seq!.transaction!(async tx => {
        for (let i = 0; i < records; i++) await tx.setEntry(path(i), 'index', String(i));
    });
}

async function search(fs: IFileSystem) {
    const result = await fs.driver.search({type: 'file', name: {endsWith: '.seq'}, offset: 100, limit: 20});
    if (result.total !== files || !result.hasMore || result.nodes.length !== 20 ||
        result.nodes.some((entry, index) => entry.path !== path(100 + index))) throw new Error('SEARCH_RESULT');
    return {total: result.total, returned: result.nodes.length};
}

async function readMany(fs: IFileSystem) {
    const values = await fs.meta.seq!.getEntriesMany([...batch, ...batch]);
    if (values.length !== 2 * records || values.some((value, i) => value !== String(i % records)))
        throw new Error('BATCH_RESULT');
    return {returned: values.length};
}

async function mergeFields(fs: IFileSystem) {
    const fields = Object.fromEntries(Array.from({length: 4096}, (_, i) => ['k' + i, String(i)]));
    const seq = fs.meta.seq!;
    await seq.setEntries(path(1), fields);
    const sample = await seq.getEntries(path(1), ['index', 'k0', 'k4095']);
    if (sample.index !== '1' || sample.k0 !== '0' || sample.k4095 !== '4095') throw new Error('MERGE_RECEIPT');
    return {fields: 4096};
}

async function append(fs: IFileSystem) {
    const initial = 'x'.repeat(256 * 1024);
    await fs.driver.createFile({name: 'log', parentPath: '/', content: initial});
    const ids = Array.from({length: concurrency}, (_, i) => String(i).padStart(2, '0'));
    const results = await Promise.allSettled(ids.map(id => fs.driver.writeContent('/log', id + '\n', {mode: 'append'})));
    const content = await fs.driver.readContent('/log', {encoding: 'utf-8', representation: 'bytes'});
    const committed = new Set(content.slice(initial.length).trimEnd().split('\n'));
    const accepted = results.filter(r => r.status === 'fulfilled').length;
    if (accepted !== concurrency || ids.some(id => !committed.has(id)) || !content.startsWith(initial) ||
        content.length !== initial.length + 3 * concurrency) throw new Error('APPEND_RECEIPT');
    return {accepted, retained: committed.size};
}

async function increments(fs: IFileSystem) {
    const values = await fs.meta.seq!.transaction!(tx => Promise.all(
        Array.from({length: concurrency}, () => tx.increment(path(0), 'count'))));
    const stored = Number(await fs.meta.seq!.getEntry(path(0), 'count'));
    if (stored !== concurrency || values.some((value, i) => value !== i + 1)) throw new Error('INCREMENT_RECEIPT');
    return {distinct: new Set(values).size, stored};
}

async function largePatch(root: string, fs: IFileSystem, ops: CountedFs) {
    const file = join(root, 'data', 'bench', 'large'), size = 64 * 1024 * 1024;
    await writeFile(file, 'first');
    await truncate(file, size);
    const initial = process.memoryUsage().arrayBuffers;
    let peak = initial;
    const sample = () => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); };
    const timer = setInterval(sample, 1);
    try {
        const start = performance.now();
        await fs.driver.writeContent('/large', 'last', {mode: 'append'});
        const appendMs = Math.round(performance.now() - start);
        sample();
        const text = (offset: number) => fs.driver.readContent('/large', {representation: 'bytes', encoding: 'utf-8', offset, length: 5});
        if (await text(0) !== 'first' || await text(size) !== 'last') throw new Error('FILE_RECEIPT');
        if (ops.largeReads) throw new Error('FULL_READ');
        return {size, appendMs, sampledBufferGrowth: peak - initial};
    } finally { clearInterval(timer); }
}

async function patchSet(root: string, fs: IFileSystem, ops: CountedFs) {
    const names = Array.from({length: 32}, (_, i) => 'log-' + i), size = 4 * 1024 * 1024;
    await Promise.all(names.map(async name => {
        const path = join(root, 'data', 'stages', name);
        await writeFile(path, name);
        await truncate(path, size);
    }));
    ops.peakStages = 0;
    const start = performance.now();
    const writes = await Promise.allSettled(names.map(name => fs.driver.writeContent('/' + name, name, {mode: 'append'})));
    const appendMs = Math.round(performance.now() - start);
    if (writes.some(result => result.status === 'rejected')) throw new Error('APPEND_GROUP');
    const tails = await Promise.all(names.map(name => fs.driver.readContent('/' + name,
        {encoding: 'utf-8', representation: 'bytes', offset: size, length: 16})));
    if (tails.some((value, i) => value !== names[i])) throw new Error('APPEND_RECEIPT');
    if (ops.peakStages < 2 || ops.peakStages > 4) throw new Error('APPEND_CONCURRENCY');
    return {files: names.length, size, appendMs, peakStages: ops.peakStages};
}

async function ranges(fs: IFileSystem, ops: CountedFs) {
    ops.peakReads = 0;
    const reads = await Promise.all(Array.from({length: 4096}, (_, offset) =>
        fs.driver.readContent('/large', {representation: 'bytes', encoding: 'binary', offset, length: 4096})));
    if (ops.peakReads > 16 || !ops.peakReads || reads.some(row => row.byteLength !== 4096)) throw new Error('RANGE_BUDGET');
    return {requests: reads.length, peakReads: ops.peakReads};
}

async function checkPinned(fs: IFileSystem) {
    try { await fs.driver.rename('/bench', 'moved'); }
    catch (error) {
        if (error instanceof FSError && error.code === 'EBUSY') return {blocked: 'EBUSY'};
        throw error;
    }
    throw new Error('PIN_BYPASSED');
}

async function checkLayout(fs: IFileSystem, ops: CountedFs, backend: LocalFSBackend) {
    const pin = '/bench' + path(files - 1);
    await backend.updateMetadata(pin, {vfsFixedLayout: true});
    await measure('pinned', 'first', ops, backend, () => checkPinned(fs));
    await backend.updateMetadata(pin, {vfsFixedLayout: false});
    const moved = '/moved' + path(1);
    await measure('rename', 'first', ops, backend, async () => {
        await fs.driver.rename('/bench', 'moved');
        if (await fs.meta.seq!.getEntry(moved, 'index') !== '1') throw new Error('MOVE_RECEIPT');
        return {records};
    });
    await measure('delete', 'first', ops, backend, async () => {
        await fs.driver.delete(['/moved'], {recursive: true});
        if (await backend.statType('/moved') || await backend.records.getRecordField(moved, SEQ_FIELD_PREFIX + 'index') !== undefined)
            throw new Error('DELETE_RECEIPT');
        return {records};
    });
}

function local(root: string, ops: CountedFs) {
    return new LocalFSBackend({rootDir: join(root, 'data'), sidecarDir: join(root, 'index'), createFs: () => ops});
}

// Force both connections to read the same revision before either may attempt publication.
async function contention(root: string, first: IFileSystem, ops: CountedFs) {
    const peer = new CountedFs();
    const {manager} = await createVFS({rootBackend: local(root, peer)});
    const gate = Promise.withResolvers<void>();
    const timeout = setTimeout(() => gate.resolve(), 5000);
    try {
        const second = await manager.openFileSystem('/bench');
        await first.driver.createFile({name: 'shared', parentPath: '/', content: 'start'});
        let arrivals = 0;
        ops.afterRead = peer.afterRead = () => {
            if (++arrivals === 2) gate.resolve();
            return gate.promise;
        };
        const writes = await Promise.allSettled([first, second].map((fs, i) => fs.driver.writeContent('/shared', String(i), {mode: 'append'})));
        const winner = writes.findIndex(result => result.status === 'fulfilled');
        const failure = writes[1 - winner];
        const actual = await readFile(join(root, 'data', 'bench', 'shared'), 'utf8');
        if (arrivals !== 2 || actual !== 'start' + winner || failure?.status !== 'rejected'
            || failure.reason?.code !== 'ECONFLICT') throw new Error('CONFLICT_RECEIPT');
        return {accepted: 1, conflicts: 1};
    } finally {
        ops.afterRead = undefined;
        clearTimeout(timeout);
        await manager.dispose();
    }
}

function verifyRecords(stage: string, stats: LocalFSBackend['sidecarStats']) {
    if (stage === 'mergeFields' && (stats.setRecordFields !== 16 || stats.setRecordField || stats.commit !== 1))
        throw new Error('MERGE_IO');
    if (stage === 'readMany' && (stats.readTransaction !== 1 || stats.getRecordFieldsMany > Math.ceil(records / 200)
        || stats.getRecordField || stats.getMetaExt)) throw new Error('BATCH_IO');
}

function verify(stage: string, ops: CountedFs, backend: LocalFSBackend) {
    const stats = backend.sidecarStats;
    verifyRecords(stage, stats);
    if (['pinned', 'rename', 'delete'].includes(stage) && stats.readTransaction > 12) throw new Error('STRUCTURE_IO');
    if (ops.peakBatch > 64) throw new Error('STAT_BATCH');
    if (stage === 'search' && (stats.readTransaction > 3 || stats.getMetaExt > 1)) throw new Error('SEARCH_IO');
}

async function measure(stage: string, pass: string, ops: CountedFs, backend: LocalFSBackend, run: () => Promise<object>) {
    const start = performance.now();
    ops.peakBatch = ops.statPaths = 0;
    backend.resetSidecarStats();
    let result;
    try {
        result = {outcome: 'success', ...await run()};
        verify(stage, ops, backend);
    } catch (error) {
        process.exitCode = 1;
        const code = error instanceof FSError ? error.code : error instanceof Error ? error.message : '';
        result = {...result, outcome: 'failure', errorCode: /^[A-Z_]{2,40}$/.test(code) ? code : 'EUNKNOWN'};
    }
    const sidecar = Object.fromEntries(Object.entries(backend.sidecarStats).filter(([, count]) => count));
    console.log(JSON.stringify({operationId, stage, pass, ...result, durationMs: Math.round(performance.now() - start),
        peakBatch: ops.peakBatch, statPaths: ops.statPaths, sidecar, load: loadavg()[0]}));
}

async function run(root: string) {
    const ops = new CountedFs(), backend = local(root, ops), start = performance.now();
    const {manager} = await createVFS({rootBackend: backend});
    try {
        const fs = await manager.openFileSystem('/bench');
        console.log(JSON.stringify({operationId, stage: 'open', pass: 'fresh', outcome: 'success',
            durationMs: Math.round(performance.now() - start), load: loadavg()[0]}));
        await seed(join(root, 'data', 'bench'), fs);
        for (const pass of ['first', 'repeat']) {
            for (const stage of [search, readMany]) await measure(stage.name, pass, ops, backend, () => stage(fs));
        }
        for (const stage of [mergeFields, append, increments]) await measure(stage.name, 'first', ops, backend, () => stage(fs));
        await measure('contention', 'first', ops, backend, () => contention(root, fs, ops));
        await measure('largePatch', 'first', ops, backend, () => largePatch(root, fs, ops));
        for (const pass of ['first', 'repeat']) await measure('ranges', pass, ops, backend, () => ranges(fs, ops));
        await checkLayout(await manager.openFileSystem('/'), ops, backend);
        const stages = await manager.openFileSystem('/stages');
        await measure('patchSet', 'first', ops, backend, () => patchSet(root, stages, ops));
    } finally { await manager.dispose(); }
}

await mkdir('_nestos/tmp', {recursive: true});
const root = await mkdtemp('_nestos/tmp/vfs-core-');
console.log(JSON.stringify({operationId, stage: 'start', node: process.version, files, records, concurrency}));
try { await run(root); } finally { await rm(root, {recursive: true, force: true}); }

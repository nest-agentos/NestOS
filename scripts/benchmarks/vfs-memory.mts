import { randomUUID } from 'node:crypto';
import { loadavg } from 'node:os';
import { createVFS, FSError, MemoryBackend, type IFileSystem, type ISeqFileOperations } from '@nestos/vfs-core';
import { SEQ_FIELD_PREFIX, type SeqKeyPage } from '@nestos/vfs-core/seq';

const operationId = randomUUID();
const fields = 25_000, concurrency = 128, dirs = 400, children = 50, pages = 16, limit = 100;
const file = '/big.seq';
const key = (i: number) => 'a/' + String(i).padStart(6, '0');

async function measure(stage: string, work: () => Promise<number>, expected: number) {
    const start = performance.now();
    try {
        const count = await work();
        if (count !== expected) throw new FSError('EIO', 'Unexpected result count');
        console.log(JSON.stringify({operationId, stage, outcome: 'success', count, durationMs: Math.round(performance.now() - start),
            rssMiB: Math.round(process.memoryUsage().rss / 1048576), load: loadavg()[0]}));
    } catch (error) {
        process.exitCode = 1;
        console.log(JSON.stringify({operationId, stage, outcome: 'failure', durationMs: Math.round(performance.now() - start),
            errorCode: error instanceof FSError ? error.code : 'EUNKNOWN'}));
    }
}

async function changes(seq: ISeqFileOperations) {
    const values = await Promise.all(Array.from({length: concurrency},
        () => seq.transaction!(tx => tx.increment(file, 'counter'))));
    if (new Set(values).size !== concurrency) throw new FSError('EIO', 'Duplicate increments');
    return Number(await seq.getEntry(file, 'counter'));
}

async function keyPages(seq: ISeqFileOperations) {
    let after: string | undefined, index = 0;
    for (let i = 0; i < pages; i++) {
        const page = await seq.ioctl!(file, 'seq.keys.page.v1', {keyPrefix: 'a/', after, limit}) as SeqKeyPage;
        for (const item of page.keys) if (item !== key(index++)) throw new FSError('EIO', 'Key order mismatch');
        after = page.next;
    }
    return index;
}

async function entryPages(seq: ISeqFileOperations) {
    let count = 0;
    for (let i = 0; i < pages; i++) {
        const page = await seq.walkEntries(file, () => true, {keyPrefix: 'a/', order: 'key', offset: i * limit, limit});
        count += page.processed;
    }
    return count;
}

async function list(fs: IFileSystem) {
    let count = 0;
    for (let i = 0; i < dirs; i++) count += (await fs.driver.getChildren('/d' + i, {fields: 'entry'})).length;
    return count;
}

async function seedDirs(backend: MemoryBackend) {
    for (let i = 0; i < dirs; i++) {
        const path = '/bench/d' + i;
        await backend.mkdir(path);
        for (let j = 0; j < children; j++) await backend.write(path + '/' + j, new Uint8Array(2));
    }
}

async function sampleAssets(fs: IFileSystem) {
    manager.resetIOStats();
    const handle = fs.openFile('/note.md');
    try {
        for (let i = 0; i < assetReads; i++) {
            const bytes = await handle.asset(String(i * 61)).read();
            if (!bytes || new Uint8Array(bytes)[0] !== i * 61 % 256) throw new FSError('EIO', 'Unexpected attachment');
        }
        if (manager.ioStats.list) throw new FSError('EIO', 'Unexpected directory scan');
        return manager.ioStats.read;
    } finally { await handle.close?.(); }
}

const assets = 4096, assetReads = 64;
const backend = new MemoryBackend();
const {manager} = await createVFS({rootBackend: backend});
try {
    console.log(JSON.stringify({operationId, stage: 'start', node: process.version, fields, concurrency, dirs, children, assets, assetReads}));
    const fs = await manager.openFileSystem('/bench');
    const seq = fs.meta.seq!;
    await fs.driver.createFile({parentPath: '/', name: 'big.seq', type: 'seqfile'});
    const data = Object.fromEntries(Array.from({length: fields}, (_, i) => [SEQ_FIELD_PREFIX + key(i), 'a'.repeat(128)]));
    await backend.records.setAllRecordFields('/bench' + file, data);
    await backend.records.setAllRecordFields('/bench/unrelated.seq', data);
    await measure('changes', () => changes(seq), concurrency);
    await measure('keyPages', () => keyPages(seq), pages * limit);
    await measure('entryPages', () => entryPages(seq), pages * limit);
    await seedDirs(backend);
    await measure('list', () => list(fs), dirs * children);
    await fs.driver.createFile({parentPath: '/', name: 'note.md'});
    await fs.meta.assets.ensureAssetDir('/note.md');
    for (let i = 0; i < assets; i++) await backend.write('/bench/_note.md/' + i, new Uint8Array([i]));
    for (const pass of ['first', 'repeat']) await measure('assets-' + pass, () => sampleAssets(fs), assetReads);
} finally { await manager.dispose(); }

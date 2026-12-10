import {createHash, randomUUID} from 'node:crypto';
import {lstat, open, readFile, rename, rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {zstdDecompressSync} from 'node:zlib';

export const maxBinarySize = 32 * 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const validBinary = entry => entry && Number.isSafeInteger(entry.size) && entry.size > 0
    && entry.size <= maxBinarySize && typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256);

async function checkedFile(file) {
    const info = await lstat(file).catch(error => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
    });
    if (info && (!info.isFile() || info.uid !== process.getuid())) throw new Error('CELLS_BOOTSTRAP_UNTRUSTED_FILE');
    return info;
}

async function readManifest(directory) {
    const file = path.join(directory, 'cells.bootstrap.json');
    const info = await checkedFile(file);
    if (!info || info.size > 1024) throw new Error('CELLS_BOOTSTRAP_MANIFEST_INVALID');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    if (manifest?.schema !== 1 || !validBinary(manifest) || (manifest.replace !== undefined && !validBinary(manifest.replace))) {
        throw new Error('CELLS_BOOTSTRAP_MANIFEST_INVALID');
    }
    return manifest;
}

async function decode(directory, manifest) {
    const archive = path.join(directory, 'cells.zst');
    const info = await checkedFile(archive);
    if (!info || info.size > maxBinarySize) throw new Error('CELLS_BOOTSTRAP_ARCHIVE_INVALID');
    const bytes = zstdDecompressSync(await readFile(archive), {maxOutputLength: manifest.size});
    if (bytes.length !== manifest.size || digest(bytes) !== manifest.sha256) throw new Error('CELLS_BOOTSTRAP_HASH_MISMATCH');
    return bytes;
}

async function install(runtime, binary, bytes) {
    const temporary = path.join(runtime, '.cells-seed-' + randomUUID());
    try {
        const output = await open(temporary, 'wx', 0o755);
        try {
            await output.writeFile(bytes);
            await output.chmod(0o755);
            await output.sync();
        } finally {
            await output.close();
        }
        await rename(temporary, binary);
        const directory = await open(runtime, 'r');
        try { await directory.sync(); } finally { await directory.close(); }
    } finally {
        await rm(temporary, {force: true});
    }
}

export async function seedCells(directory, runtime) {
    const info = await lstat(runtime);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
        throw new Error('CELLS_BOOTSTRAP_UNTRUSTED_RUNTIME');
    }
    const manifest = await readManifest(directory);
    const binary = path.join(runtime, 'cells');
    const current = await checkedFile(binary);
    const previous = manifest.replace;
    if (current && (!previous || current.size !== previous.size || digest(await readFile(binary)) !== previous.sha256)) {
        return false;
    }
    await install(runtime, binary, await decode(directory, manifest));
    return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const started = performance.now();
    try {
        const installed = await seedCells(process.argv[2], process.argv[3]);
        console.log(JSON.stringify({operation: 'cells.bootstrap', stage: 'seed', result: installed ? 'installed' : 'preserved', elapsedMs: Math.round(performance.now() - started)}));
    } catch (error) {
        const code = /^[A-Z0-9_]+$/.test(error.code ?? error.message) ? error.code ?? error.message : 'CELLS_BOOTSTRAP_FAILED';
        console.error(JSON.stringify({operation: 'cells.bootstrap', stage: 'seed', result: 'failure', code, elapsedMs: Math.round(performance.now() - started)}));
        process.exitCode = 1;
    }
}

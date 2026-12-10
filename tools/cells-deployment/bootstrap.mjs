import {copyFile, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {constants, zstdCompressSync} from 'node:zlib';
import {artifact, digest, fail, packageStrippedArtifact} from './artifact.mjs';
import {maxBinarySize} from './seed-cells.mjs';

export async function packWorkload(root, version, destination) {
    if (typeof destination !== 'string' || !destination) throw fail('CELLS_PACK_DESTINATION_REQUIRED');
    const source = await artifact(root, version);
    const bytes = await verifiedBinary(source);
    const release = await packageStrippedArtifact(root, source.value.commit, bytes);
    const stripped = await verifiedBinary(release);
    const compressed = zstdCompressSync(stripped, {params: {[constants.ZSTD_c_compressionLevel]: 3}});
    if (compressed.length > maxBinarySize) throw fail('CELLS_BOOTSTRAP_TOO_LARGE');
    const original = {size: source.value.size, sha256: source.value.sha256};
    const replacement = original.sha256 === release.value.sha256 ? {} : {replace: original};
    const manifest = {schema: 1, size: stripped.length, sha256: release.value.sha256, ...replacement};
    const output = path.resolve(destination);
    await mkdir(output, {mode: 0o700});
    try {
        await writeFile(path.join(output, 'cells.zst'), compressed, {mode: 0o600});
        await writeFile(path.join(output, 'cells.bootstrap.json'), JSON.stringify(manifest) + '\n', {mode: 0o600});
        await copyFile(new URL('./launch-cells.sh', import.meta.url), path.join(output, 'launch.sh'));
        await copyFile(new URL('./seed-cells.mjs', import.meta.url), path.join(output, 'seed-cells.mjs'));
    } catch (error) {
        await rm(output, {recursive: true, force: true});
        throw error;
    }
    return {version: release.value.id, sha256: manifest.sha256, bytes: stripped.length, compressedBytes: compressed.length};
}

async function verifiedBinary(release) {
    if (release.value.size > maxBinarySize) throw fail('CELLS_BOOTSTRAP_TOO_LARGE');
    const bytes = await readFile(release.binary);
    if (bytes.length !== release.value.size || digest(bytes) !== release.value.sha256) throw fail('SERVICE_ARTIFACT_INVALID');
    return bytes;
}

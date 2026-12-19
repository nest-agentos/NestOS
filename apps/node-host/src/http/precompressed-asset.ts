import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createBrotliDecompress } from 'node:zlib';

const maxSourceBytes = 4 * 1024 * 1024;
const maxEncodedBytes = 2 * 1024 * 1024;
const hashedScriptOrStyle = /^[\w.-]+-[\w-]{8,}\.(?:m?js|css)$/;

/** Only a sibling of a hashed build output is eligible. Never follow a sidecar symlink. */
async function readVariant(name: string, sourceBytes: number): Promise<Buffer | undefined> {
    if (await realpath(name) !== name) return;
    const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await file.stat();
        if (!info.isFile() || !info.size || info.size > maxEncodedBytes || info.size >= sourceBytes) return;
        const bytes = Buffer.alloc(info.size + 1);
        const {bytesRead} = await file.read(bytes);
        if (bytesRead === info.size) return bytes.subarray(0, bytesRead);
    } finally { await file.close(); }
}

/** Compare one chunk at a time. Stop at the source length and reject trailing compressed data. */
async function matchesSource(encoded: Buffer, source: Buffer): Promise<boolean> {
    const decoder = createBrotliDecompress();
    decoder.end(encoded);
    let offset = 0;
    for await (const chunk of decoder) {
        const end = offset + chunk.length;
        if (end > source.length || !source.subarray(offset, end).equals(chunk)) return false;
        offset = end;
    }
    return offset === source.length && decoder.bytesWritten === encoded.length;
}

export async function precompressedAsset(root: string, file: string, source: Buffer): Promise<Buffer | undefined> {
    if (source.length <= 4096 || source.length > maxSourceBytes) return;
    if (path.dirname(file) !== path.join(root, 'assets') || !hashedScriptOrStyle.test(path.basename(file))) return;
    try {
        const encoded = await readVariant(file + '.br', source.length);
        if (encoded && await matchesSource(encoded, source)) return encoded;
    } catch {
        // Optional build output. Absent, unreadable or corrupt variants use runtime compression.
    }
}

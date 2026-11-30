import {open, rename, unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

export async function writePrivateJSON(file: string, value: unknown): Promise<void> {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        const handle = await open(temporary, 'wx', 0o600);
        try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, file);
        const directory = await open(path.dirname(file), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
    } finally { await unlink(temporary).catch(() => {}); }
}

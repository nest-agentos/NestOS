import type { IFileSystem } from '@nestos/vfs-core';

/** Let the authorized read distinguish a missing file from access and storage failures. */
export async function readConfigText(fs: IFileSystem, path: string, representation: 'bytes' | 'auto' = 'bytes'): Promise<string | null> {
    try {
        const raw = await fs.driver.readContent(path, { representation });
        return typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') return null;
        throw error;
    }
}

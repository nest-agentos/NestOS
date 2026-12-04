import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open, rename, unlink} from 'node:fs/promises';
import path from 'node:path';
import type {SessionArchiveFiles} from '@nestos/app-contracts/services';
import {FSError} from '@nestos/vfs-core';
import {privateDirectory} from '../runtime/paths';

const maxBytes = 16 * 1024 * 1024;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const filename = (identity: readonly string[]) => {
    const kind = identity[0];
    if (!['room', 'harness', 'session'].includes(kind) || identity.length < 2)
        throw new FSError('EINVAL', 'Invalid session archive identity');
    return `${kind}-${hash(JSON.stringify(identity))}.yaml`;
};

export function sessionArchiveFiles(home: string): SessionArchiveFiles {
    const directory = () => privateDirectory(path.join(home, 'sessions'));
    return {
        async write(identity, yaml) {
            if (Buffer.byteLength(yaml) > maxBytes) throw new FSError('EFBIG', 'Session archive exceeds the file size limit');
            const root = await directory(), name = filename(identity);
            await writeDurably(root, name, yaml);
            return {filename: name, digest: hash(yaml)};
        },
        async verify(identity, expected) {
            const root = await directory();
            try {
                const file = await open(path.join(root, filename(identity)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                try {
                    const info = await file.stat();
                    return info.isFile() && info.size <= maxBytes && hash(await file.readFile()) === expected;
                } finally {await file.close();}
            } catch (error) {
                if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
                throw error;
            }
        },
    };
}

async function writeDurably(root: string, name: string, yaml: string): Promise<void> {
    const temporary = path.join(root, `.${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', 0o600);
    try {
        try {await file.writeFile(yaml); await file.sync();} finally {await file.close();}
        await rename(temporary, path.join(root, name));
        const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {await directory.sync();} finally {await directory.close();}
    } finally {
        await unlink(temporary).catch(error => {if (error.code !== 'ENOENT') throw error;});
    }
}

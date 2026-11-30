import {lstat, readFile} from 'node:fs/promises';
import path from 'node:path';
import {FSError} from '@nestos/vfs-core';
import type {PersonalModelRecord, PersonalModelStorage} from '@nestos/kernel-adapters/llm/core';
import {z} from 'zod';
import {writePrivateJSON} from './private-json';

export const personalConnectionId = z.string().regex(/^personal-[a-f0-9-]{36}$/);
const name = z.string().trim().min(1).max(128);
const target = z.string().min(1).max(256);
const apiKey = z.string().trim().min(1).max(4096).regex(/^[^\r\n\x00]+$/);
export const personalModelInput = z.strictObject({id: personalConnectionId.optional(), name, templateId: target, model: target, apiKey});
const records = z.array(personalModelInput.extend({id: personalConnectionId, endpoint: z.string().min(1).max(65536)})).max(100);
const catalog = z.strictObject({version: z.literal(1), records});

export function personalModelStorage(directory: string, ownerId: string): PersonalModelStorage {
    const file = path.join(directory, 'model-connections.json');
    return {ownerId, read: () => readPersonalModels(file),
        write: rows => writePrivateJSON(file, {version: 1, records: catalog.shape.records.parse(rows)})};
}

async function readPersonalModels(file: string): Promise<PersonalModelRecord[]> {
    try {
        const info = await lstat(file);
        if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())))
            throw new FSError('EACCES', 'Personal model credentials must be private');
        const parsed = catalog.safeParse(parseJSON(await readFile(file, 'utf8')));
        if (!parsed.success) throw new FSError('EINVAL', 'Invalid personal model connection storage');
        const rows = parsed.data.records;
        if (new Set(rows.map(row => row.id)).size !== rows.length) throw new FSError('EINVAL', 'Duplicate personal model connection');
        return rows;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
}

function parseJSON(text: string): unknown {
    try {return JSON.parse(text);}
    catch {throw new FSError('EINVAL', 'Invalid personal model connection storage');}
}

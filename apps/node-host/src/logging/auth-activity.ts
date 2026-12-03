import {open} from 'node:fs/promises';
import type {AuthActivity} from '@nestos/app-contracts/user-permissions';

const limit = 100, scanBytes = 512 * 1024;
const fields = ['time', 'event', 'stage', 'result', 'userId', 'policyTargetId', 'remoteAddress', 'certificate', 'code',
    'connectionId', 'operationId', 'requestId', 'operation'] as const;

/** Project only authentication and account events from a bounded tail of the rotating audit files. */
export async function readAuthActivity(file: string, filter: {failuresOnly?: boolean; userId?: string}): Promise<AuthActivity[]> {
    return readRecentAudit(file, line => {
        const value = project(line);
        if (!value || filter.userId && value.userId !== filter.userId && value.policyTargetId !== filter.userId) return;
        return filter.failuresOnly && value.result !== 'failure' ? undefined : value;
    }, limit);
}

export async function readRecentAudit<T>(file: string, select: (line: string) => T | undefined, maximum: number): Promise<T[]> {
    const result: T[] = [];
    for (const name of [file, file + '.1', file + '.2', file + '.3']) {
        const rows = await recentLines(name);
        for (const line of rows) {
            const value = select(line);
            if (value === undefined) continue;
            result.push(value);
            if (result.length === maximum) return result;
        }
    }
    return result;
}

async function recentLines(file: string) {
    const handle = await open(file, 'r').catch(error => {if (error.code !== 'ENOENT') throw error;});
    if (!handle) return [];
    try {
        const {size} = await handle.stat(), start = Math.max(0, size - scanBytes);
        const bytes = Buffer.alloc(size - start);
        const {bytesRead} = await handle.read(bytes, 0, bytes.length, start);
        return bytes.subarray(0, bytesRead).toString('utf8').split('\n').slice(start ? 1 : 0).reverse();
    } finally {await handle.close();}
}

function project(line: string): AuthActivity | undefined {
    if (!line || line.length > 8192) return;
    try {
        const row = JSON.parse(line);
        if (typeof row?.time !== 'string' || typeof row.event !== 'string'
            || !['auth.accepted', 'auth.rejected', 'auth.account.change'].includes(row.event)) return;
        const values = Object.fromEntries(fields.flatMap(key => typeof row[key] === 'string' && row[key].length <= 128 ? [[key, row[key]]] : []));
        return {...values, durationMs: Number.isFinite(row.durationMs) ? row.durationMs : undefined} as AuthActivity;
    } catch {return;}
}

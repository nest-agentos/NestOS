import {randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import {join} from 'node:path';
import {createVFS, SeqEventJournal} from '@nestos/vfs-core';
import {openLocalFSBackend} from '@nestos/vfsdriver-local';
import {z} from 'zod';
import {NodeSqliteSidecarDb} from '../storage/sqlite-sidecar';
import {ExtensionError} from './bundle';

const retention = 4000, lifetime = 14 * 86_400_000;
const tag = z.string().regex(/^[A-Za-z0-9_.-]{0,96}$/);
const operation = z.string().regex(/^[A-Za-z0-9_./-]{1,96}$/);
const ip = z.string().max(64).refine(value => value === 'unknown' || isIP(value) > 0);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const event = z.strictObject({ip, userId: tag, projectId: tag, operation, stage: tag.min(1),
    result: z.enum(['accepted', 'success', 'error', 'unknown', 'aborted']), code: tag.min(1), durationMs: counter, requestId: z.uuid(), operationId: z.uuid().optional()});
const query = z.strictObject({ip: ip.optional(), projectId: tag.optional(), result: event.shape.result.optional(),
    from: counter.optional(), to: counter.optional(), before: counter.optional(), water: counter.optional()});
type Row = z.infer<typeof event> & {sequence: number; time: number};
type Filter = z.infer<typeof query>;

export class ExtensionAudit {
    private constructor(private readonly journal: SeqEventJournal<z.infer<typeof event>>, private readonly release: () => Promise<void>) {}
    static async open(directory: string) {
        const dir = join(directory, 'audit');
        const backend = await openLocalFSBackend({rootDir: join(dir, 'files'), sidecarDir: join(dir, 'records'), durability: 'full', createDb: NodeSqliteSidecarDb.open});
        const {manager} = await createVFS({rootBackend: backend});
        try {
            const fs = await manager.openFileSystem('/');
            return new ExtensionAudit(await SeqEventJournal.open(fs, '/audit.seq', randomUUID(), retention), () => manager.dispose());
        } catch (error) {await manager.dispose(); throw error;}
    }
    async close() {this.journal.close(); await this.release();}
    async append(id: string, raw: unknown, time?: number) {
        const parsed = event.safeParse(raw);
        if (!z.uuid().safeParse(id).success || !parsed.success || time !== undefined && !counter.safeParse(time).success)
            throw new ExtensionError(400, 'EXTENSION_AUDIT_EVENT_INVALID');
        await this.journal.append(id, parsed.data, time);
    }
    recent(raw: unknown) {
        const parsed = query.safeParse(raw);
        if (!parsed.success) throw new ExtensionError(400, 'EXTENSION_AUDIT_QUERY_INVALID');
        return this.journal.readSnapshot(async snapshot => {
            const head = snapshot.baseline();
            const water = Math.min(parsed.data.water ?? head.sequence, head.sequence), rows: Row[] = [];
            for (let sequence = Math.max(0, head.sequence - retention); sequence < water;) {
                const page = await snapshot.read({...head, sequence}, Math.min(200, water - sequence));
                for (const row of page.events) rows.push({...row.value, sequence: row.sequence, time: row.occurredAt});
                sequence = page.cursor.sequence;
            }
            return summarize(rows.reverse(), parsed.data, water);
        });
    }
}
function summarize(rows: Row[], filter: Filter, water: number) {
    const matches = rows.filter(row => matchesFilter(row, filter));
    const before = filter.before ?? water + 1;
    if (filter.ip) {
        const recent = matches.filter(row => row.sequence < before).slice(0, 21);
        const next = recent.length === 21 ? recent[19].sequence : undefined;
        return {water, next, groups: recent.length ? [{ip: filter.ip, recent: recent.slice(0, 20)}] : []};
    }
    const groups = [...groupByIp(matches)].filter(([, recent]) => recent[0].sequence < before).slice(0, 21);
    const next = groups.length === 21 ? groups[19][1][0].sequence : undefined;
    return {water, next, groups: groups.slice(0, 20).map(([ip, recent]) => ({ip, recent: recent.slice(0, 5)}))};
}
function matchesFilter(row: Row, filter: Filter) {
    return (!filter.ip || row.ip === filter.ip) && (!filter.projectId || row.projectId === filter.projectId)
        && (!filter.result || row.result === filter.result) && row.time >= Math.max(Date.now() - lifetime, filter.from ?? 0) && row.time <= (filter.to ?? Infinity);
}

function groupByIp(rows: Row[]) {
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
        const group = groups.get(row.ip);
        if (group) group.push(row); else groups.set(row.ip, [row]);
    }
    return groups;
}

import {randomUUID} from 'node:crypto';
import {lstat, open} from 'node:fs/promises';
import {join} from 'node:path';
import {BusError, parseWireError, type OperationRecord, type WireErrorEnvelope} from '@nestos/appbus/core';
import type {OperationCreateInput, OperationStore} from '@nestos/appbus/server';
import {storageStartupError} from './startup-error';

type SqlValue = string;
type SqlStatement = {get(...values: SqlValue[]): unknown; run(...values: SqlValue[]): {changes: number | bigint}};
type SqlDatabase = {exec(sql: string): void; prepare(sql: string): SqlStatement; close(): void};

const schema = `CREATE TABLE IF NOT EXISTS appbus_operation (
    user_id TEXT NOT NULL, operation_id TEXT NOT NULL, epoch TEXT NOT NULL, receipt TEXT NOT NULL,
    PRIMARY KEY (user_id, operation_id)
) WITHOUT ROWID;`;

/** One private database per runtime. The runtime's host lock excludes other process owners. */
export class SqliteOperationStore implements OperationStore {
    readonly durable = true;
    private readonly epoch = randomUUID();
    private readonly find;
    private readonly insert;
    private readonly replace;

    private constructor(private readonly db: SqlDatabase) {
        this.find = db.prepare('SELECT epoch, receipt FROM appbus_operation WHERE user_id=? AND operation_id=?');
        this.insert = db.prepare('INSERT INTO appbus_operation VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
        this.replace = db.prepare('UPDATE appbus_operation SET receipt=? WHERE user_id=? AND operation_id=? AND epoch=?');
    }

    static async open(directory: string) {
        const path = join(directory, 'appbus-operations.sqlite'), started = performance.now();
        let db: SqlDatabase | undefined;
        try {
            const sqlite = 'node:sqlite';
            const {DatabaseSync} = await import(sqlite) as {DatabaseSync: new (file: string) => SqlDatabase};
            await ensurePrivate(path);
            db = new DatabaseSync(path);
            db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=500;');
            db.exec(schema);
            return new SqliteOperationStore(db);
        } catch (error) {db?.close(); throw await storageStartupError(error, path, 'storage.appbus-operations.initialize', started);}
    }

    close(): void {this.db.close();}

    async get(userId: string, operationId: string): Promise<OperationRecord | null> {
        return this.load(userId, operationId);
    }

    async createOrGet(input: OperationCreateInput) {
        const {userId, operationId} = input, now = Date.now();
        const record: OperationRecord = {...input, status: 'accepted', createdAt: now, updatedAt: now};
        const {changes} = this.insert.run(userId, operationId, this.epoch, encode(record));
        if (changes) return {created: true, record};
        const existing = this.load(userId, operationId)!;
        if (existing.operationType !== input.operationType || existing.requestHash !== input.requestHash)
            throw new BusError({code: 'IDEMPOTENCY_MISMATCH', message: 'Operation already exists with different parameters', operationId});
        return {created: false, record: existing};
    }

    async update(userId: string, operationId: string, patch: Parameters<OperationStore['update']>[2]) {
        const record = this.load(userId, operationId);
        if (!record) throw new BusError({code: 'NOT_FOUND', message: 'Operation not found', operationId});
        const updated = {...record, ...patch, updatedAt: Date.now()};
        if (!this.replace.run(encode(updated), userId, operationId, this.epoch).changes)
            throw new BusError({code: 'CONFLICT', message: 'Operation belongs to a previous host instance', operationId});
        return updated;
    }

    private load(userId: string, operationId: string): OperationRecord | null {
        const row = this.find.get(userId, operationId) as {receipt: string; epoch: string} | undefined;
        if (!row) return null;
        const {error, ...record}: StoredReceipt = JSON.parse(row.receipt);
        if (row.epoch !== this.epoch && (record.status === 'running' || record.status === 'accepted' && !record.taskId)) {
            return {...record, status: 'unknown', error: new BusError({code: 'CONNECTION_LOST', outcome: 'unknown',
                message: 'Host restarted before recording the outcome', operationId})};
        }
        return error ? {...record, error: parseWireError(error) ?? undefined} : record;
    }
}

type StoredReceipt = Omit<OperationRecord, 'error'> & {error?: WireErrorEnvelope};

function encode({error, ...record}: OperationRecord): string {
    return JSON.stringify({...record, error: error?.toWire()});
}

async function ensurePrivate(path: string): Promise<void> {
    try {await (await open(path, 'wx', 0o600)).close();}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
    const info = await lstat(path);
    if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())))
        throw Object.assign(new Error('AppBus operation storage must be private'), {code: 'EACCES'});
}

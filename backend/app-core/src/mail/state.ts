import {sha256HexSync} from '@nestos/common';
import {FSError, pathUtils, type IFileSystem} from '@nestos/vfs-core';

const file = '/mail/state.seq';
const hash = sha256HexSync;
const pendingCount = 'pending-count';
const hiddenKey = (path: string) => 'hidden/' + hash(path);
const detail = (operationId: string) => 'delete/' + operationId;
const pending = (operationId: string) => 'pending/' + operationId;
const expiry = (time: number, operationId: string) => `expiry/${String(time).padStart(15, '0')}/${operationId}`;
const refreshPrefix = (directory: string) => 'refresh/pending/' + hash(directory) + '/';
const refreshKey = (path: string) => refreshPrefix(pathUtils.dirname(path)) + hash(path);
const refreshReceipt = (id: string) => 'refresh/receipt/' + id;
export interface MailRefresh {path: string; version: string; operationId: string; source: string; attemptedDigest?: string}
export interface MailDeletion {operationId: string; confirmationId: string; sessionId: string; batch: boolean; path: string; revision: string; suppression: string; completedAt?: number}

export class MailState {
    private creating?: Promise<void>;
    constructor(private readonly storage: IFileSystem) {}

    async hidden(paths: string[]): Promise<ReadonlySet<string>> {
        if (!paths.length || !await this.storage.driver.exists(file)) return new Set();
        const seq = this.seq();
        if (Number(await seq.getEntry(file, pendingCount) ?? 0) < 1) return new Set();
        const found = new Set<string>();
        for (let offset = 0; offset < paths.length; offset += 512) {
            const batch = paths.slice(offset, offset + 512), keys = batch.map(hiddenKey);
            const hidden = await seq.getEntries(file, keys);
            batch.forEach((path, index) => {if (Object.hasOwn(hidden, keys[index])) found.add(path);});
        }
        return found;
    }

    async blocks(key: string): Promise<boolean> {
        return await this.storage.driver.exists(file) && await this.seq().hasEntry(file, key);
    }

    async refreshReceipt(id: string): Promise<Pick<MailRefresh, 'path' | 'version'> | undefined> {
        if (!await this.storage.driver.exists(file)) return;
        const value = await this.seq().getEntry(file, refreshReceipt(id));
        return value ? JSON.parse(value) : undefined;
    }

    async enqueueRefresh(row: MailRefresh): Promise<void> {
        await (this.creating ??= this.create().catch(error => {this.creating = undefined; throw error;}));
        await this.transaction(async tx => {
            const recorded = await tx.getEntry(file, refreshReceipt(row.operationId));
            if (recorded) {
                const receipt = JSON.parse(recorded) as MailRefresh;
                if (receipt.path !== row.path || receipt.version !== row.version) throw new FSError('ECONFLICT', 'Mail refresh operation changed');
                return;
            }
            await tx.setEntry(file, refreshKey(row.path), JSON.stringify(row));
            await tx.setEntry(file, refreshReceipt(row.operationId), JSON.stringify({path: row.path, version: row.version}));
        });
    }

    async refreshes(paths: string[]): Promise<Map<string, MailRefresh>> {
        if (!paths.length || !await this.storage.driver.exists(file)) return new Map();
        const values = await this.seq().getEntries(file, paths.map(refreshKey));
        return new Map(Object.values(values).map(value => {
            const row = JSON.parse(value) as MailRefresh;
            return [row.path, row];
        }));
    }

    async pendingRefresh(directory: string, limit: number): Promise<MailRefresh[]> {
        if (!await this.storage.driver.exists(file)) return [];
        const rows: MailRefresh[] = [];
        await this.seq().walkEntries(file, row => {rows.push(JSON.parse(row.value)); return true;},
            {keyPrefix: refreshPrefix(directory), order: 'key', limit});
        return rows;
    }

    async saveRefresh(row: MailRefresh, attemptedDigest?: string): Promise<void> {
        await this.transaction(async tx => {
            const key = refreshKey(row.path), current = await tx.getEntry(file, key);
            if (!current || (JSON.parse(current) as MailRefresh).operationId !== row.operationId) return;
            if (attemptedDigest) await tx.setEntry(file, key, JSON.stringify({...row, attemptedDigest}));
            else await tx.deleteEntry(file, key);
        });
    }

    async archived(key: string): Promise<void> {
        await (this.creating ??= this.create().catch(error => {this.creating = undefined; throw error;}));
        await this.transaction(async tx => {
            if (!await tx.getEntry(file, key)) await tx.setEntry(file, archivedKey(key), '1');
        });
    }

    async get(operationId: string): Promise<MailDeletion | undefined> {
        if (!await this.storage.driver.exists(file)) return;
        const row = await this.seq().getEntry(file, detail(operationId));
        return row ? JSON.parse(row) as MailDeletion : undefined;
    }

    async admit(row: MailDeletion): Promise<void> {
        await this.admitBatch([row]);
    }

    async admitBatch(rows: readonly MailDeletion[]): Promise<void> {
        await (this.creating ??= this.create().catch(error => {this.creating = undefined; throw error;}));
        await this.transaction(async tx => {
            for (const row of rows) {
                const current = await tx.getEntry(file, hiddenKey(row.path));
                if (current && current !== row.operationId) throw new FSError('ECONFLICT', 'A deletion already owns this mail');
                if (current) continue;
                await tx.setEntry(file, detail(row.operationId), JSON.stringify(row));
                await tx.increment(file, pendingCount, 1);
                await tx.setEntry(file, pending(row.operationId), '1');
                await tx.deleteEntry(file, archivedKey(row.suppression));
                await tx.setEntry(file, hiddenKey(row.path), row.operationId);
                await tx.setEntry(file, row.suppression, '1');
                await tx.deleteEntry(file, refreshKey(row.path));
            }
        });
    }

    async settle(row: MailDeletion, now: number): Promise<void> {
        await this.transaction(async tx => {
            if (!await tx.getEntry(file, pending(row.operationId))) return;
            await tx.setEntry(file, detail(row.operationId), JSON.stringify({...row, completedAt: now}));
            await tx.increment(file, pendingCount, -1);
            await tx.setEntry(file, expiry(retainUntil(now), row.operationId), '1');
            await tx.deleteEntry(file, pending(row.operationId));
            await tx.deleteEntry(file, hiddenKey(row.path));
        });
    }

    async pending(after?: string): Promise<string[]> {
        if (!await this.storage.driver.exists(file)) return [];
        const operations: string[] = [];
        await this.seq().walkEntries(file, row => {operations.push(row.key); return true;}, {keyPrefix: 'pending/', order: 'key', after, limit: 100});
        return operations;
    }

    async expired(now: number, after?: string): Promise<string[]> {
        if (!await this.storage.driver.exists(file)) return [];
        const keys: string[] = [];
        await this.seq().walkEntries(file, row => {
            if (row.key >= expiry(now + 1, '')) return false;
            keys.push(row.key); return true;
        }, {keyPrefix: 'expiry/', order: 'key', after, limit: 200});
        return keys;
    }

    async forget(key: string, row: MailDeletion): Promise<void> {
        await this.transaction(async tx => {
            await tx.deleteEntry(file, detail(row.operationId));
            await tx.deleteEntry(file, key);
        });
    }

    private seq() {
        const seq = this.storage.meta.seq;
        if (!seq?.transaction) throw new FSError('ECAPABILITY', 'Mail state requires SeqFile transactions');
        return seq;
    }

    private transaction<T>(run: (tx: import('@nestos/vfs-core').ISeqFileTransaction) => Promise<T>): Promise<T> {
        const seq = this.seq();
        return seq.transaction!(run);
    }

    private async create(): Promise<void> {
        try {await this.storage.driver.createFile({parentPath: '/mail', name: 'state.seq', type: 'seqfile', recursive: true});}
        catch (error) {if (!(error instanceof FSError && error.code === 'EEXIST')) throw error;}
    }
}

function archivedKey(suppression: string): string {return 'archived/' + suppression.slice('suppress/'.length);}

function retainUntil(timestamp: number): number {
    const deadline = new Date(timestamp), day = deadline.getUTCDate();
    deadline.setUTCDate(1);
    deadline.setUTCMonth(deadline.getUTCMonth() + 3);
    const endOfMonth = new Date(Date.UTC(deadline.getUTCFullYear(), deadline.getUTCMonth() + 1, 0)).getUTCDate();
    deadline.setUTCDate(Math.min(day, endOfMonth));
    return deadline.getTime();
}

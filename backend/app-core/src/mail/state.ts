import {sha256HexSync} from '@nestos/common';
import {FSError, pathUtils, type IFileSystem} from '@nestos/vfs-core';
import type {MailBatchFailure, MailBatchResult} from '@nestos/mail/contracts';

const file = '/mail/state.seq';
const hash = sha256HexSync;
const pendingCount = 'pending-count';
const hiddenKey = (path: string) => 'hidden/' + hash(path);
const detail = (operationId: string) => 'delete/' + operationId;
const pending = (operationId: string) => 'pending/' + operationId;
const expiry = (time: number, operationId: string) => `expiry/${String(time).padStart(15, '0')}/${operationId}`;
const archiveReceiptPrefix = 'archive-deletion/';
const archiveReceiptKey = (id: string) => archiveReceiptPrefix + id;
const refreshPrefix = (directory: string) => 'refresh/pending/' + hash(directory) + '/';
const refreshKey = (path: string) => refreshPrefix(pathUtils.dirname(path)) + hash(path);
const refreshReceipt = (id: string) => 'refresh/receipt/' + id;
export interface MailRefresh {path: string; version: string; operationId: string; source: string; attemptedDigest?: string}
export interface MailDeletion {
    operationId: string; confirmationId: string; sessionId: string; batch: boolean; path: string; revision: string;
    suppression: string; completedAt?: number; origin?: 'mail-ui'; delegated?: boolean;
}
export type MailAdmissionGroup = {id: string; rows: MailDeletion[]} | MailBatchFailure;
type ArchiveReceipt = {requestHash: string; result: MailBatchResult};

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

    async replacement(path: string): Promise<{previous: string; next: string} | undefined> {
        if (!await this.storage.driver.exists(file)) return;
        const value = await this.seq().getEntry(file, 'replacement/' + hash(path));
        return value ? JSON.parse(value) : undefined;
    }

    async archived(key: string, restore = false, replacement?: {path: string; previous: string; next: string}): Promise<void> {
        await (this.creating ??= this.create().catch(error => {this.creating = undefined; throw error;}));
        await this.transaction(async tx => {
            if (replacement) await tx.setEntry(file, 'replacement/' + hash(replacement.path), JSON.stringify(replacement));
            if (restore) await tx.deleteEntry(file, key);
            if (restore || !await tx.getEntry(file, key)) await tx.setEntry(file, archivedKey(key), '1');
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
            if (!await this.admitGroup(tx, rows)) throw new FSError('ECONFLICT', 'A deletion already owns this mail');
        });
    }

    async archiveReceipt(id: string, requestHash: string): Promise<MailBatchResult | undefined> {
        if (!await this.storage.driver.exists(file)) return;
        return readArchiveReceipt(await this.seq().getEntry(file, archiveReceiptKey(id)), requestHash);
    }

    async admitArchiveGroups(id: string, requestHash: string, groups: readonly MailAdmissionGroup[]): Promise<MailBatchResult> {
        await (this.creating ??= this.create().catch(error => {this.creating = undefined; throw error;}));
        return this.transaction(async tx => {
            const key = archiveReceiptKey(id);
            const existing = readArchiveReceipt(await tx.getEntry(file, key), requestHash);
            if (existing) return existing;
            const result: MailBatchResult = {succeeded: [], failed: []};
            for (const group of groups) {
                if ('code' in group) result.failed.push(group);
                else if (await this.admitGroup(tx, group.rows)) result.succeeded.push(group.id);
                else result.failed.push({id: group.id, code: 'ECONFLICT'});
            }
            await tx.setEntry(file, key, JSON.stringify({requestHash, result}));
            await tx.setEntry(file, expiry(retainUntil(Date.now()), key), '1');
            return result;
        });
    }

    private async admitGroup(tx: import('@nestos/vfs-core').ISeqFileTransaction, rows: readonly MailDeletion[]): Promise<boolean> {
        const owners = await tx.getEntries(file, rows.map(row => hiddenKey(row.path)));
        if (rows.some(row => owners[hiddenKey(row.path)] && owners[hiddenKey(row.path)] !== row.operationId)) return false;
        for (const row of rows.filter(item => !owners[hiddenKey(item.path)])) {
            await tx.setEntry(file, detail(row.operationId), JSON.stringify(row));
            await tx.increment(file, pendingCount, 1);
            await tx.setEntry(file, pending(row.operationId), '1');
            await tx.setEntry(file, hiddenKey(row.path), row.operationId);
            if (!row.delegated) await this.suppress(tx, row);
            else if (!await tx.getEntry(file, row.suppression)) await tx.setEntry(file, row.suppression, row.operationId);
        }
        return true;
    }

    private async suppress(tx: import('@nestos/vfs-core').ISeqFileTransaction, row: MailDeletion) {
        await tx.deleteEntry(file, archivedKey(row.suppression));
        await tx.setEntry(file, row.suppression, '1');
        await tx.deleteEntry(file, refreshKey(row.path));
    }

    // Only release this operation's provisional reservation. The source file still exists.
    async withdraw(row: MailDeletion): Promise<void> {
        if (!row.delegated) throw new FSError('EINVAL', 'Only delegated mail reservations can be withdrawn');
        await this.transaction(async tx => {
            if (await tx.getEntry(file, hiddenKey(row.path)) !== row.operationId) return;
            if (await tx.getEntry(file, row.suppression) === row.operationId) await tx.deleteEntry(file, row.suppression);
            await tx.increment(file, pendingCount, -1);
            await tx.deleteEntry(file, detail(row.operationId));
            await tx.deleteEntry(file, pending(row.operationId));
            await tx.deleteEntry(file, hiddenKey(row.path));
        });
    }

    async settle(row: MailDeletion, now: number): Promise<void> {
        await this.transaction(async tx => {
            if (!await tx.getEntry(file, pending(row.operationId))) return;
            if (row.delegated) await this.suppress(tx, row);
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

    async forgetArchiveReceipt(key: string): Promise<boolean> {
        const receipt = key.split('/').slice(2).join('/');
        if (!receipt.startsWith(archiveReceiptPrefix)) return false;
        await this.transaction(async tx => {
            let unfinished = false;
            await tx.walkEntries(file, () => {unfinished = true; return false;}, {keyPrefix: pending(receipt.slice(archiveReceiptPrefix.length) + ':')});
            if (unfinished) return;
            await tx.deleteEntry(file, receipt);
            await tx.deleteEntry(file, key);
        });
        return true;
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

function readArchiveReceipt(raw: string | null, requestHash: string): MailBatchResult | undefined {
    if (!raw) return;
    const receipt: ArchiveReceipt = JSON.parse(raw);
    if (receipt.requestHash !== requestHash) throw new FSError('ECONFLICT', 'Mail deletion operation changed');
    return receipt.result;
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

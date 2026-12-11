import {sha256HexSync} from '@nestos/llm-context/digest';
import {FSError, type IFileSystem, type ISeqFileTransaction} from '@nestos/vfs-core';

const retryMs = 15_000;
const validId = /^[A-Za-z0-9_-]{1,128}$/;
export interface ArchivedSessionDeletionTarget {projectId: string; profileId: string; sessionId: string; binding: string}
export type ArchivedSessionDeletionWork<T> = T & {requestId: string; operationId: string; epoch?: string; code?: string; deleted?: string[]};
type Entry<T> = {key: string; raw: string; work: ArchivedSessionDeletionWork<T>};
type Receipt = {outcome: 'committed' | 'not-committed' | 'unknown'; code?: string; result?: unknown};
interface SessionDeletionDriver {
    prepare(): Promise<string>;
    delete(requestId: string, epoch: string): Promise<string[]>;
    receipt(requestId: string, epoch: string): Promise<Receipt>;
    close(): Promise<void>;
}
type Diagnostic = (result: 'success' | 'failure' | 'deferred', fields: {
    operationId: string; stage: string; durationMs: number; code?: string; requestId?: string; projectId?: string; count?: number;
}) => void;
interface ArchivedSessionDeletionPorts<I, T> {
    admit(item: I): Promise<T>;
    binding(projectId: string): string | undefined;
    open(target: T): Promise<SessionDeletionDriver>;
    publish(work: ArchivedSessionDeletionWork<T>): Promise<void>;
    diagnostic?: Diagnostic;
}

/** Persist intent before sending a mutation. A recorded epoch only permits receipt lookup. */
export class ArchivedSessionDeletion<I, T extends ArchivedSessionDeletionTarget> {
    private active?: Promise<void>;
    private timer?: ReturnType<typeof setTimeout>;
    private closed = false;
    private scanAfter?: string;
    private wakeRequested = false;
    private readonly admissions = new Set<Promise<unknown>>();
    constructor(private readonly fs: IFileSystem, private readonly path: string,
        private readonly ports: ArchivedSessionDeletionPorts<I, T>) {}

    request(items: I[], operationId: string): Promise<{operationId: string; state: 'accepted'}> {
        if (!Array.isArray(items) || !items.length || items.length > 100 || typeof operationId !== 'string' || !validId.test(operationId))
            throw new FSError('EINVAL', 'Invalid archived session deletion request');
        if (this.closed) throw new FSError('EBUSY', 'Session deletion worker is stopping');
        const work = this.accept(items, operationId).finally(() => this.admissions.delete(work));
        this.admissions.add(work);
        return work;
    }

    private async accept(items: I[], operationId: string): Promise<{operationId: string; state: 'accepted'}> {
        const started = Date.now();
        const fingerprint = sha256HexSync(JSON.stringify(items));
        try {
            await this.ensure();
            const previous = await this.fs.meta.seq!.getEntry(this.path, 'batch/' + operationId);
            if (!previous) {
                const targets = await inGroups(items, item => this.ports.admit(item));
                if (this.closed) throw new FSError('EBUSY', 'Session deletion worker is stopping');
                await this.persist(targets, operationId, fingerprint);
            } else checkFingerprint(previous, fingerprint);
            this.start();
            this.diagnostic('success', {operationId, stage: 'accept', count: items.length, durationMs: Date.now() - started});
            return {operationId, state: 'accepted'};
        } catch (error) {
            this.diagnostic('failure', {operationId, stage: 'accept', code: failureCode(error), durationMs: Date.now() - started});
            throw error;
        }
    }

    async pending(projectId: string): Promise<ReadonlySet<string>> {
        const binding = this.ports.binding(projectId), ids = new Set<string>();
        if (!binding || !await this.fs.driver.exists(this.path)) return ids;
        await this.fs.meta.seq!.walkEntries(this.path, ({value}) => {
            const work = JSON.parse(value) as ArchivedSessionDeletionWork<T>;
            if (!work.code && work.binding === binding) ids.add(archivedSessionDeletionKey(work.profileId, work.sessionId));
            return true;
        }, {keyPrefix: projectPrefix(projectId)});
        return ids;
    }

    start(): void {
        if (this.closed) return;
        if (this.active) {this.wakeRequested = true; return;}
        this.schedule(0);
    }

    private schedule(delay: number): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.active = this.drain().catch(error => {
                this.diagnostic('failure', {operationId: 'worker', stage: 'scan', code: failureCode(error), durationMs: 0});
                return true;
            }).then(more => {
                this.active = undefined;
                const wake = this.wakeRequested;
                this.wakeRequested = false;
                if (!this.closed && (wake || more)) this.schedule(wake ? 0 : retryMs);
            });
        }, delay);
    }

    async close(): Promise<void> {
        this.closed = true;
        clearTimeout(this.timer);
        await Promise.allSettled([this.active, ...this.admissions]);
    }

    private diagnostic(result: Parameters<Diagnostic>[0], fields: Parameters<Diagnostic>[1]): void {
        try {this.ports.diagnostic?.(result, fields);}
        catch { /* Diagnostics cannot change an acceptance receipt. */ }
    }

    private async ensure(): Promise<void> {
        if (!this.fs.meta.seq?.transaction) throw new FSError('ECAPABILITY', 'Native deletion requires transactional storage');
        if (await this.fs.driver.exists(this.path)) return;
        const separator = this.path.lastIndexOf('/');
        try {await this.fs.driver.createFile({parentPath: this.path.slice(0, separator) || '/', name: this.path.slice(separator + 1), type: 'seqfile', recursive: true});}
        catch (error) {if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error;}
    }

    private persist(targets: T[], operationId: string, fingerprint: string): Promise<void> {
        return this.transaction(async tx => {
            const requestKey = 'batch/' + operationId, previous = await tx.getEntry(this.path, requestKey);
            if (previous) return checkFingerprint(previous, fingerprint);
            const unique = new Map(targets.map(target => [workKey(target), target]));
            for (const [key, target] of unique) {
                const current = await tx.getEntry(this.path, key);
                if (current) throw new FSError('EBUSY', 'Native session deletion is already queued');
                const work: ArchivedSessionDeletionWork<T> = {...target, operationId, requestId: 'nd_' + sha256HexSync(operationId + '/' + key)};
                await tx.setEntry(this.path, key, JSON.stringify(work));
            }
            await tx.setEntry(this.path, requestKey, fingerprint);
        });
    }

    private async drain(): Promise<boolean> {
        if (!await this.fs.driver.exists(this.path)) return false;
        const entries: Entry<T>[] = [];
        await this.fs.meta.seq!.walkEntries(this.path, ({key, value}) => {
            entries.push({key, raw: value, work: JSON.parse(value) as ArchivedSessionDeletionWork<T>});
            return entries.length < 100;
        }, {keyPrefix: 'work/', limit: 100, order: 'key', after: this.scanAfter});
        const cycle = this.scanAfter !== undefined;
        this.scanAfter = entries.length === 100 ? entries.at(-1)?.key : undefined;
        await inGroups(entries, async entry => {if (!this.closed) await this.process(entry);});
        return entries.length > 0 || cycle;
    }

    private async process(entry: Entry<T>): Promise<void> {
        const started = Date.now(), {operationId, requestId, projectId} = entry.work;
        try {
            if (!entry.work.code && !entry.work.deleted) await this.run(entry);
            if (!entry.work.code && !entry.work.deleted) return;
            await this.reportResult(entry);
            this.diagnostic(entry.work.code ? 'failure' : 'success', {operationId, requestId, projectId, stage: 'settle',
                code: entry.work.code, durationMs: Date.now() - started});
        } catch (error) {
            this.diagnostic('deferred', {operationId, requestId, projectId, stage: 'reconcile',
                code: failureCode(error), durationMs: Date.now() - started});
        }
    }

    private async run(entry: Entry<T>): Promise<void> {
        const work = entry.work;
        let driver: SessionDeletionDriver | undefined;
        try {
            driver = await this.ports.open(work);
            if (work.epoch) await this.reconcile(entry, await driver.receipt(work.requestId, work.epoch));
            else await this.dispatch(entry, driver);
        } catch (error) {
            if (!entry.work.epoch || (error as {outcome?: string})?.outcome === 'not-committed')
                await this.change(entry, {...entry.work, code: failureCode(error)});
            else throw error;
        } finally {await driver?.close();}
    }

    private async dispatch(entry: Entry<T>, driver: SessionDeletionDriver): Promise<void> {
        const work = entry.work, epoch = await driver.prepare();
        if (this.closed || !await this.change(entry, {...work, epoch})) return;
        await this.commit(entry, await driver.delete(work.requestId, epoch));
    }

    private async reconcile(entry: Entry<T>, receipt: Receipt): Promise<void> {
        if (receipt.outcome === 'not-committed') await this.change(entry, {...entry.work, code: failureCode(receipt)});
        else if (receipt.outcome === 'committed') await this.commit(entry, (receipt.result as {deletedSessionIds?: string[]})?.deletedSessionIds);
    }

    private async commit(entry: Entry<T>, ids?: string[]): Promise<void> {
        if (!Array.isArray(ids) || !ids.includes(entry.work.sessionId) || ids.some(id => typeof id !== 'string'))
            throw new FSError('EIO', 'Deletion receipt does not identify the session');
        await this.change(entry, {...entry.work, deleted: ids});
    }

    private async reportResult(entry: Entry<T>): Promise<void> {
        await this.ports.publish(entry.work);
        await this.transaction(tx => tx.compareAndSet(this.path, entry.key, {expected: entry.raw, value: null}));
    }

    private async change(entry: Entry<T>, work: ArchivedSessionDeletionWork<T>): Promise<boolean> {
        const value = JSON.stringify(work);
        if (!await this.transaction(tx => tx.compareAndSet(this.path, entry.key, {expected: entry.raw, value}))) return false;
        entry.work = work; entry.raw = value;
        return true;
    }

    private transaction<T>(run: (tx: ISeqFileTransaction) => Promise<T>): Promise<T> {
        return this.fs.meta.seq!.transaction!(run);
    }
}

const projectPrefix = (projectId: string) => 'work/' + encodeURIComponent(projectId) + '/';
export const archivedSessionDeletionKey = (profile: string, id: string) => JSON.stringify([profile, id]);
const workKey = (target: ArchivedSessionDeletionTarget) => projectPrefix(target.projectId) + sha256HexSync(archivedSessionDeletionKey(target.profileId, target.sessionId));
function checkFingerprint(previous: string, requested: string): void {
    if (previous !== requested) throw new FSError('ECONFLICT', 'Deletion operation was already used with different sessions');
}
function failureCode(error: unknown): string {
    const row = error as {code?: string; remoteCode?: string};
    const code = row?.remoteCode ?? row?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'ARCHIVED_SESSION_DELETION_FAILED';
}

async function inGroups<T, R>(items: T[], apply: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    for (let offset = 0; offset < items.length; offset += 4) {
        const group = await Promise.allSettled(items.slice(offset, offset + 4).map(apply));
        for (const item of group) {
            if (item.status === 'rejected') throw item.reason;
            results.push(item.value);
        }
    }
    return results;
}

import {createModuleLogger, randomUUID, sha256HexSync} from '@nestos/common';
import {workspaceRoot} from '@nestos/app-contracts';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {mailStamp, matchesStamp, safeCode} from '@nestos/mail';
import type {MailBatchResult, MailSelectedMessage} from '@nestos/mail/contracts';
import {FSError, pathUtils, type IFileSystem} from '@nestos/vfs-core';
import {MailState, type MailAdmissionGroup, type MailDeletion, type MailRefresh} from './state';
import {mapConcurrent} from '../utils/map-concurrent';

const log = createModuleLogger('mail-lifecycle');
const sourceFile = '.mail-archive-id';
const services = new WeakMap<FileSystemsPort, Promise<MailLifecycle>>();
const identity = /^[a-f0-9-]{36}$/u;
const hash = sha256HexSync;
type DeletionInput = Omit<MailDeletion, 'suppression' | 'completedAt'>;
export interface MailPublishOptions {replaceExisting?: boolean; restoreOperationId?: string}

export function mailLifecycle(vfs: FileSystemsPort): Promise<MailLifecycle> {
    let opening = services.get(vfs);
    if (!opening) {
        opening = Promise.all([vfs.openFileSystem(workspaceRoot('emails')), vfs.openFileSystem('/var/lib')])
            .then(([files, storage]) => new MailLifecycle(files, new MailState(storage)))
            .catch(error => {services.delete(vfs); throw error;});
        services.set(vfs, opening);
    }
    return opening;
}

export async function stopMailArchiveCleanup(vfs: FileSystemsPort): Promise<void> {
    const service = await services.get(vfs)?.catch(() => undefined);
    await service?.stopArchiveCleanup();
}

export class MailLifecycle {
    private readonly queues = new Map<string, Promise<unknown>>();
    private readonly listeners = new Set<() => void>();
    private maintenance?: Promise<void>;
    private archiveTimer?: ReturnType<typeof setTimeout>;
    private archiveCleanup?: Promise<void>;
    private archiveDirty = false;
    private archiveStopped = false;
    private readonly archiveAdmissions = new Set<Promise<MailBatchResult>>();
    private readonly hiddenDeleting = new Set<string>();

    constructor(private readonly files: IFileSystem, private readonly state: MailState) {}

    hidden(paths: string[]) {return this.state.hidden(paths);}
    refreshPending(paths: string[]) {return this.state.refreshes(paths);}
    pendingRefresh(directory: string, limit: number) {return this.state.pendingRefresh(directory, limit);}
    readOperation(operationId: string) {return this.state.get(operationId);}
    archiveDeletionReceipt(operationId: string, requestHash: string) {return this.state.archiveReceipt(operationId, requestHash);}
    isHiddenMessageCleanup(path: string): boolean {return this.hiddenDeleting.has(path);}
    observe(listener: () => void) {
        this.listeners.add(listener);
        return () => {this.listeners.delete(listener);};
    }

    async suppressed(path: string): Promise<boolean> {
        const source = await this.sourceId(path, false);
        return source !== undefined && await this.state.blocks(suppressionKey(source, path));
    }

    async publish(path: string, write: () => Promise<void>, options: MailPublishOptions = {}): Promise<'published' | 'suppressed'> {
        return this.serial(path, async () => {
            const source = await this.sourceId(path, false);
            const suppressed = source !== undefined && await this.state.blocks(suppressionKey(source, path));
            const publish = () => this.finishPublish(path, source, write, options, suppressed);
            if (suppressed) {
                if (!options.restoreOperationId) return 'suppressed';
                await this.report('download.restore', options.restoreOperationId, publish);
            } else await publish();
            return 'published';
        });
    }

    private readonly publishing = new Map<string, Promise<void>>();

    async isReplacement(path: string, previous: string, next: string): Promise<boolean> {
        await this.publishing.get(path)?.catch(() => undefined);
        const receipt = await this.state.replacement(path);
        return receipt?.previous === previous && receipt.next === next;
    }

    private async versionAt(path: string) {
        const node = await this.files.driver.getNode(path);
        return node?.type === 'file' ? mailStamp(node) : undefined;
    }

    private async finishPublish(path: string, source: string | undefined, write: () => Promise<void>, options: MailPublishOptions, restore: boolean) {
        if (restore && (await this.state.hidden([path])).has(path)) throw new FSError('ECONFLICT', 'Mail deletion is still pending');
        const previous = options.replaceExisting && !restore ? await this.versionAt(path) : undefined;
        const publishing = this.publishVersion(path, source, write, restore, previous);
        if (previous) this.publishing.set(path, publishing);
        try {await publishing;}
        finally {this.publishing.delete(path);}
        if (options.replaceExisting) {
            const pending = (await this.state.refreshes([path])).get(path);
            if (pending) await this.state.saveRefresh(pending);
        }
    }

    private async publishVersion(path: string, source: string | undefined, write: () => Promise<void>, restore: boolean, previous?: string) {
        await write();
        const next = previous && await this.versionAt(path);
        const replacement = previous && next && previous !== next ? {path, previous, next} : undefined;
        await this.state.archived(suppressionKey(source ?? (await this.sourceId(path, true))!, path), restore, replacement);
    }

    async requestRefresh(input: Pick<MailRefresh, 'path' | 'version' | 'operationId'>, inspect: () => Promise<void>): Promise<void> {
        const {path, version, operationId} = input;
        assertMailPath(path);
        if (!identity.test(operationId)) throw new FSError('EINVAL', 'Invalid mail refresh operation');
        return this.serial(path, () => this.report('refresh.enqueue', operationId, async () => {
            const receipt = await this.state.refreshReceipt(operationId);
            if (receipt) {
                if (receipt.path !== path || receipt.version !== version) throw new FSError('ECONFLICT', 'Mail refresh operation changed');
                return;
            }
            await inspect();
            await this.checkRevision(path, version);
            const source = (await this.sourceId(path, true))!;
            if (await this.state.blocks(suppressionKey(source, path))) throw new FSError('ENOENT', 'Mail archive is unavailable');
            await this.state.enqueueRefresh({...input, source});
        }));
    }

    async publishRefresh(path: string, operationId: string, content: string, write: () => Promise<void>): Promise<'published' | 'obsolete'> {
        assertMailPath(path);
        return this.serial(path, () => this.report('refresh.publish', operationId, async () => {
            if (new TextEncoder().encode(content).byteLength > 512 * 1024) throw new FSError('EINVAL', 'Mail refresh content exceeds archive limit');
            const row = (await this.state.refreshes([path])).get(path);
            if (!row || row.operationId !== operationId) return 'obsolete';
            const source = await this.sourceId(path, false);
            if (source !== row.source || await this.state.blocks(suppressionKey(row.source, path))) return 'obsolete';
            const node = await this.files.driver.getNode(path);
            if (!node || node.type !== 'file') throw new FSError('ENOENT', 'Archived mail is unavailable');
            if (matchesStamp(node, row.version)) {
                await this.state.saveRefresh(row, hash(content));
                await write();
            } else {
                await this.verifyRefreshWrite(row);
            }
            await this.state.saveRefresh(row);
            return 'published';
        }));
    }

    private async verifyRefreshWrite(row: MailRefresh): Promise<void> {
        if (row.attemptedDigest) {
            const content = await this.files.driver.readContent(row.path, {encoding: 'utf-8', length: 512 * 1024 + 1});
            if (hash(content) === row.attemptedDigest) return;
        }
        throw new FSError('ECONFLICT', 'Archived mail changed while refresh was pending');
    }

    async remove(input: DeletionInput, authorize: () => Promise<void>): Promise<void> {
        const {path, revision, operationId} = input;
        assertMailPath(path);
        return this.serial(path, () => this.report('remove', operationId, async () => {
            const recorded = await this.state.get(operationId);
            if (recorded && (recorded.path !== path || recorded.revision !== revision || recorded.sessionId !== input.sessionId ||
                recorded.confirmationId !== input.confirmationId || recorded.batch !== input.batch))
                throw new FSError('ECONFLICT', 'Mail operation changed');
            if (recorded?.completedAt !== undefined) return;
            if (!recorded) await authorize();
            const row = recorded ?? await this.admit(input, authorize);
            await this.finish(row, authorize);
        }));
    }

    async admitBatch(inputs: readonly DeletionInput[], operationId: string, authorize: () => Promise<void>): Promise<void> {
        if (!inputs.length) return;
        const paths = [...new Set(inputs.map(input => input.path))].sort();
        if (paths.length !== inputs.length) throw new FSError('EINVAL', 'Duplicate mail deletion paths');
        paths.forEach(assertMailPath);
        const admit = async () => {
            await authorize();
            const rows = await Promise.all(inputs.map(input => this.prepareAdmission(input, authorize)));
            await authorize();
            await this.state.admitBatch(rows);
            this.notify(operationId);
        };
        await this.report('admit.batch', operationId, () => this.withPathLocks(paths, admit));
    }

    admitArchiveThreads(operationId: string, requestHash: string, threads: ReadonlyMap<string, MailSelectedMessage[]>): Promise<MailBatchResult> {
        if (this.archiveStopped) throw new FSError('EBUSY', 'Mail deletion is stopping');
        const work = this.report('archive.admit', operationId, () => this.admitArchiveBatch(operationId, requestHash, threads))
            .finally(() => this.archiveAdmissions.delete(work));
        this.archiveAdmissions.add(work);
        return work;
    }

    private async admitArchiveBatch(operationId: string, requestHash: string, threads: ReadonlyMap<string, MailSelectedMessage[]>): Promise<MailBatchResult> {
        const paths = [...threads.values()].flatMap(messages => messages.map(message => message.id)).sort();
        paths.forEach(assertMailPath);
        if (new Set(paths).size !== paths.length) throw new FSError('ECONFLICT', 'Duplicate mail deletion paths');
        return this.withPathLocks(paths, async () => {
            const current = await this.state.archiveReceipt(operationId, requestHash);
            if (current) return current;
            const sources = new Map<string, Promise<string | undefined>>();
            const groups = await mapConcurrent([...threads], 8, ([id, messages]) => this.prepareArchiveThread(operationId, id, messages, sources));
            const result = await this.state.admitArchiveGroups(operationId, requestHash, groups);
            if (result.succeeded.length) {
                this.notify(operationId);
                this.scheduleArchiveCleanup();
            }
            return result;
        });
    }

    private async prepareArchiveThread(batchId: string, id: string, messages: MailSelectedMessage[],
        sources: Map<string, Promise<string | undefined>>): Promise<MailAdmissionGroup> {
        if (!messages.length) return {id, code: 'MAIL_MESSAGE_UNAVAILABLE'};
        try {
            const rows: MailDeletion[] = [];
            for (const message of messages) {
                const {id: path, version: revision} = message;
                await this.checkRevision(path, revision);
                const parent = pathUtils.dirname(path);
                if (!sources.has(parent)) sources.set(parent, this.sourceId(path, true));
                const source = (await sources.get(parent))!;
                rows.push({path, revision, sessionId: 'mail-ui', origin: 'mail-ui', batch: true,
                    operationId: batchId + ':' + hash(path), confirmationId: batchId, suppression: suppressionKey(source, path)});
            }
            return {id, rows};
        } catch (error) {return {id, code: safeCode(error)};}
    }

    scheduleArchiveCleanup(): void {
        if (this.archiveStopped) return;
        this.archiveDirty = true;
        if (this.archiveTimer || this.archiveCleanup) return;
        this.archiveTimer = setTimeout(() => {
            this.archiveTimer = undefined;
            this.archiveDirty = false;
            this.archiveCleanup = this.report('archive.cleanup', randomUUID(), () => this.recover(undefined, isArchiveDeletion, () => !this.archiveStopped))
                .catch(() => {}).finally(() => {this.archiveCleanup = undefined; if (this.archiveDirty) this.scheduleArchiveCleanup();});
        }, 0);
    }

    async stopArchiveCleanup(): Promise<void> {
        this.archiveStopped = true;
        clearTimeout(this.archiveTimer);
        await Promise.allSettled([this.archiveCleanup, ...this.archiveAdmissions]);
    }

    maintain(authorize: (row: MailDeletion) => Promise<void>, retire?: (row: MailDeletion) => Promise<void>): Promise<void> {
        this.scheduleArchiveCleanup();
        return this.maintenance ??= this.report('maintenance', randomUUID(), async () => {
            await this.recover(authorize, row => !isArchiveDeletion(row)); await this.prune(retire);
        })
            .finally(() => {this.maintenance = undefined;});
    }

    private async recover(authorize: ((row: MailDeletion) => Promise<void>) | undefined,
        matches: (row: MailDeletion) => boolean, running = () => true): Promise<void> {
        let after: string | undefined, batch: string[];
        do {
            batch = await this.state.pending(after);
            for (const key of batch) {
                if (!running()) return;
                const row = await this.state.get(key.slice('pending/'.length));
                if (!row || row.completedAt !== undefined || !matches(row)) continue;
                await this.serial(row.path, async () => {
                    const current = await this.state.get(row.operationId);
                    if (running() && current && current.completedAt === undefined)
                        await this.finish(current, authorize && (() => authorize(current)));
                }).catch(error => this.logFailure('recover', row.operationId, error, 0));
            }
            after = batch.at(-1);
        } while (batch.length === 100);

    }

    private async prune(retire?: (row: MailDeletion) => Promise<void>): Promise<void> {
        const now = Date.now();
        let after: string | undefined, batch: string[];
        do {
            batch = await this.state.expired(now, after);
            for (const key of batch) {
                if (await this.state.forgetArchiveReceipt(key)) continue;
                const row = await this.state.get(key.split('/')[2]);
                if (row?.completedAt === undefined) continue;
                if (!isArchiveDeletion(row)) await retire?.(row);
                await this.state.forget(key, row);
            }
            after = batch.at(-1);
        } while (batch.length === 200);
    }

    private async prepareAdmission(input: DeletionInput, authorize: () => Promise<void>): Promise<MailDeletion> {
        const {path, revision} = input;
        await this.checkRevision(path, revision);
        const source = (await this.sourceId(path, true, input.delegated ? authorize : undefined))!;
        return {...input, suppression: suppressionKey(source, path)};
    }

    private async checkRevision(path: string, revision: string): Promise<void> {
        const node = await this.files.driver.getNode(path);
        if (!node || node.type !== 'file' || !matchesStamp(node, revision)) throw new FSError('ECONFLICT', 'Mail changed; preview again');
    }

    private async admit(input: DeletionInput, authorize: () => Promise<void>): Promise<MailDeletion> {
        const row = await this.prepareAdmission(input, authorize);
        await authorize();
        await this.state.admit(row);
        this.notify(row.operationId);
        return row;
    }

    private async finish(row: MailDeletion, authorize?: () => Promise<void>): Promise<void> {
        assertMailPath(row.path);
        // Admission already hid this row and invalidated the index.
        this.hiddenDeleting.add(row.path);
        try {await this.finishRemoval(row, authorize);}
        finally {this.hiddenDeleting.delete(row.path);}
    }

    private async finishRemoval(row: MailDeletion, authorize?: () => Promise<void>): Promise<void> {
        const node = await this.files.driver.getNode(row.path);
        if (node) {
            if (node.type !== 'file' || !matchesStamp(node, row.revision)) throw new FSError('ECONFLICT', 'Mail changed while deletion was pending');
            try {await authorize?.();}
            catch (error) {
                if (row.delegated) {
                    await this.state.withdraw(row);
                    this.notify(row.operationId);
                }
                throw error;
            }
            await this.files.driver.delete([row.path], {assetDirStrategy: 'keep'});
            if (await this.files.driver.getNode(row.path)) throw new FSError('EIO', 'Mail removal could not be verified');
        }
        await this.state.settle(row, Date.now());
    }

    private notify(operationId: string): void {
        for (const listener of this.listeners) {
            try {listener();} catch (error) {this.logFailure('notify', operationId, error, 0);}
        }
    }

    private async sourceId(path: string, create: boolean, authorize?: () => Promise<void>): Promise<string | undefined> {
        const parent = pathUtils.dirname(path), marker = pathUtils.join(parent, sourceFile);
        if (!await this.files.driver.exists(marker)) {
            if (!create) return;
            await authorize?.();
            try {await this.files.driver.createFile({parentPath: parent, name: sourceFile, content: randomUUID(), overwrite: false});}
            catch (error) {if (!(error instanceof FSError && error.code === 'EEXIST')) throw error;}
        }
        const value = await this.files.driver.readContent(marker, {encoding: 'utf-8', length: 80});
        if (!identity.test(value)) throw new FSError('EIO', 'Invalid mail archive source identity');
        return value;
    }

    private async serial<T>(path: string, work: () => Promise<T>): Promise<T> {
        const next = (this.queues.get(path) ?? Promise.resolve()).catch(() => undefined).then(work);
        this.queues.set(path, next);
        try {return await next;}
        finally {if (this.queues.get(path) === next) this.queues.delete(path);}
    }

    private withPathLocks<T>(paths: string[], work: () => Promise<T>): Promise<T> {
        return paths.reduceRight<() => Promise<T>>((next, path) => () => this.serial(path, next), work)();
    }

    private async report<T>(stage: string, operationId: string, work: () => Promise<T>): Promise<T> {
        const started = Date.now();
        try {
            const result = await work();
            log.info('mail.lifecycle', {operation: 'mail.lifecycle', stage, operationId, result: 'success', durationMs: Date.now() - started});
            return result;
        } catch (error) {this.logFailure(stage, operationId, error, Date.now() - started); throw error;}
    }

    private logFailure(stage: string, operationId: string, error: unknown, durationMs: number) {
        const safeId = /^[a-zA-Z0-9_:-]{1,200}$/.test(operationId) ? operationId : hash(operationId);
        log.warn('mail.lifecycle', {operation: 'mail.lifecycle', stage, operationId: safeId, result: 'failure', code: safeCode(error), durationMs});
    }
}

function isArchiveDeletion(row: MailDeletion): boolean {
    // Management confirmation item IDs are UUIDs. Older archive UI rows used a thread ID suffix.
    return row.origin === 'mail-ui' || row.sessionId === 'mail-ui' && row.operationId.startsWith(row.confirmationId + ':/threads/');
}

export const isMailSourceMarker = (path: string) => pathUtils.basename(path) === sourceFile;

function assertMailPath(path: string): void {
    if (!/^\/(?:[^/.][^/]*\/)*[^/.][^/]*\.email$/u.test(path) || /[\\\0]/u.test(path))
        throw new FSError('EINVAL', 'Invalid archived mail path');
}

function suppressionKey(source: string, path: string): string {
    return `suppress/${source}/${hash(pathUtils.basename(path))}`;
}

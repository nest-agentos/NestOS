import {createModuleLogger, randomUUID, sha256HexSync} from '@nestos/common';
import {workspaceRoot} from '@nestos/app-contracts';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {matchesStamp, safeCode} from '@nestos/mail';
import {FSError, pathUtils, type IFileSystem} from '@nestos/vfs-core';
import {MailState, type MailDeletion, type MailRefresh} from './state';

const log = createModuleLogger('mail-lifecycle');
const sourceFile = '.mail-archive-id';
const services = new WeakMap<FileSystemsPort, Promise<MailLifecycle>>();
const identity = /^[a-f0-9-]{36}$/u;
const hash = sha256HexSync;
type DeletionInput = Omit<MailDeletion, 'suppression' | 'completedAt'>;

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

export class MailLifecycle {
    private readonly queues = new Map<string, Promise<unknown>>();
    private readonly listeners = new Set<() => void>();
    private maintenance?: Promise<void>;

    constructor(private readonly files: IFileSystem, private readonly state: MailState) {}

    hidden(paths: string[]) {return this.state.hidden(paths);}
    refreshPending(paths: string[]) {return this.state.refreshes(paths);}
    pendingRefresh(directory: string, limit: number) {return this.state.pendingRefresh(directory, limit);}
    readOperation(operationId: string) {return this.state.get(operationId);}
    observe(listener: () => void) {
        this.listeners.add(listener);
        return () => {this.listeners.delete(listener);};
    }

    async suppressed(path: string): Promise<boolean> {
        const source = await this.sourceId(path, false);
        return source !== undefined && await this.state.blocks(suppressionKey(source, path));
    }

    async publish(path: string, write: () => Promise<void>): Promise<'published' | 'suppressed'> {
        return this.serial(path, async () => {
            const source = await this.sourceId(path, false);
            if (source && await this.state.blocks(suppressionKey(source, path))) return 'suppressed';
            await write();
            await this.state.archived(suppressionKey(source ?? (await this.sourceId(path, true))!, path));
            return 'published';
        });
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
            await authorize();
            const recorded = await this.state.get(operationId);
            if (recorded && (recorded.path !== path || recorded.revision !== revision)) throw new FSError('ECONFLICT', 'Mail operation changed');
            if (recorded?.completedAt !== undefined) return;
            const row = recorded ?? await this.admit(input, authorize);
            await this.finish(row);
        }));
    }

    async admitBatch(inputs: readonly DeletionInput[], operationId: string, authorize: () => Promise<void>): Promise<void> {
        if (!inputs.length) return;
        const paths = [...new Set(inputs.map(input => input.path))].sort();
        if (paths.length !== inputs.length) throw new FSError('EINVAL', 'Duplicate mail deletion paths');
        paths.forEach(assertMailPath);
        const admit = async () => {
            await authorize();
            const rows = await Promise.all(inputs.map(input => this.prepareAdmission(input)));
            await authorize();
            await this.state.admitBatch(rows);
            for (const listener of this.listeners) listener();
        };
        const lock = paths.reduceRight<() => Promise<void>>((next, path) => () => this.serial(path, next), admit);
        await this.report('admit.batch', operationId, lock);
    }

    maintain(authorize: (row: MailDeletion) => Promise<void>, retire?: (row: MailDeletion) => Promise<void>): Promise<void> {
        return this.maintenance ??= this.report('maintenance', randomUUID(), async () => {await this.recover(authorize); await this.prune(retire);})
            .finally(() => {this.maintenance = undefined;});
    }

    private async recover(authorize: (row: MailDeletion) => Promise<void>): Promise<void> {
        let after: string | undefined, batch: string[];
        do {
            batch = await this.state.pending(after);
            for (const key of batch) {
                const row = await this.state.get(key.slice('pending/'.length));
                if (!row || row.completedAt !== undefined) continue;
                await this.serial(row.path, async () => {
                    const current = await this.state.get(row.operationId);
                    if (current && current.completedAt === undefined) {await authorize(current); await this.finish(current);}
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
                const row = await this.state.get(key.split('/')[2]);
                if (row?.completedAt === undefined) continue;
                await retire?.(row);
                await this.state.forget(key, row);
            }
            after = batch.at(-1);
        } while (batch.length === 200);
    }

    private async prepareAdmission(input: DeletionInput): Promise<MailDeletion> {
        const {path, revision} = input;
        await this.checkRevision(path, revision);
        const source = (await this.sourceId(path, true))!;
        return {...input, suppression: suppressionKey(source, path)};
    }

    private async checkRevision(path: string, revision: string): Promise<void> {
        const node = await this.files.driver.getNode(path);
        if (!node || node.type !== 'file' || !matchesStamp(node, revision)) throw new FSError('ECONFLICT', 'Mail changed; preview again');
    }

    private async admit(input: DeletionInput, authorize: () => Promise<void>): Promise<MailDeletion> {
        const row = await this.prepareAdmission(input);
        await authorize();
        await this.state.admit(row);
        for (const listener of this.listeners) listener();
        return row;
    }

    private async finish(row: MailDeletion): Promise<void> {
        assertMailPath(row.path);
        const node = await this.files.driver.getNode(row.path);
        if (node) {
            if (node.type !== 'file' || !matchesStamp(node, row.revision)) throw new FSError('ECONFLICT', 'Mail changed while deletion was pending');
            await this.files.driver.delete([row.path], {assetDirStrategy: 'keep'});
            if (await this.files.driver.getNode(row.path)) throw new FSError('EIO', 'Mail removal could not be verified');
        }
        await this.state.settle(row, Date.now());
        for (const listener of this.listeners) listener();
    }

    private async sourceId(path: string, create: boolean): Promise<string | undefined> {
        const parent = pathUtils.dirname(path), marker = pathUtils.join(parent, sourceFile);
        if (!await this.files.driver.exists(marker)) {
            if (!create) return;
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

    private async report<T>(stage: string, operationId: string, work: () => Promise<T>): Promise<T> {
        const started = Date.now();
        try {
            const result = await work();
            log.info('mail.lifecycle', {operation: 'mail.lifecycle', stage, operationId, result: 'success', durationMs: Date.now() - started});
            return result;
        } catch (error) {this.logFailure(stage, operationId, error, Date.now() - started); throw error;}
    }

    private logFailure(stage: string, operationId: string, error: unknown, durationMs: number) {
        log.warn('mail.lifecycle', {operation: 'mail.lifecycle', stage, operationId, result: 'failure', code: safeCode(error), durationMs});
    }
}

export const isMailSourceMarker = (path: string) => pathUtils.basename(path) === sourceFile;

function assertMailPath(path: string): void {
    if (!/^\/(?:[^/.][^/]*\/)*[^/.][^/]*\.email$/u.test(path) || /[\\\0]/u.test(path))
        throw new FSError('EINVAL', 'Invalid archived mail path');
}

function suppressionKey(source: string, path: string): string {
    return `suppress/${source}/${hash(pathUtils.basename(path))}`;
}

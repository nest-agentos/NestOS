import {MailArchive} from '@nestos/mail';
import type {MailClient, MailDeleteBatchResult, MailSource, MailThreadPage} from '@nestos/mail/contracts';
import {createModuleLogger, randomUUID, sha256HexSync} from '@nestos/common';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {workspaceRoot} from '@nestos/app-contracts';
import {mailLifecycle, type MailLifecycle} from '../mail/lifecycle';
import {FSError, type IFileSystem} from '@nestos/vfs-core';

const log = createModuleLogger('mail');
interface Shared {refs: number; archive: Promise<{archive: MailArchive; dispose(): Promise<void>}>}
const archives = new WeakMap<FileSystemsPort, Shared>();

async function resolveDownloadId(files: IFileSystem, id: string) {
    const match = /^\/web\/([a-z0-9][a-z0-9.-]{0,251}[a-z0-9])\/([a-f0-9]{64})\.email$/.exec(id);
    if (!match) return id;
    const directory = '/web/' + match[1];
    try {
        const alias = await files.driver.readContent(directory + '/.aliases/' + match[2], {encoding: 'utf-8', length: 128});
        return /^[a-f0-9]{64}$/.test(alias) ? directory + '/' + alias + '.email' : id;
    } catch (error) {
        if ((error as {code?: string}).code === 'ENOENT') return id;
        throw error;
    }
}

async function openArchive(vfs: FileSystemsPort) {
    const [files, storage, lifecycle] = await Promise.all([vfs.openFileSystem(workspaceRoot('emails')),
        vfs.openFileSystem('/var/lib'), mailLifecycle(vfs)]);
    const archive = new MailArchive({files, storage, indexPath: '/mail/archive.seq', createOperationId: randomUUID,
        resolveDownloadId: id => resolveDownloadId(files, id),
        isReplacement: (id, before, after) => lifecycle.isReplacement(id, before, after),
        hiddenMessages: paths => lifecycle.hidden(paths),
        isHiddenMessageCleanup: path => lifecycle.isHiddenMessageCleanup(path),
        diagnostic: record => {if (record.result === 'failure') log.warn(record.operation, record); else log.info(record.operation, record);}});
    const stop = lifecycle.observe(() => archive.invalidateMessages());
    return {archive, dispose: async () => {stop(); await archive.dispose();}};
}

/** One user-scoped index, with explicit leases for every opened application view. */
async function acquireMailArchive(vfs: FileSystemsPort) {
    const held = archives.get(vfs) ?? {refs: 0, archive: openArchive(vfs)};
    archives.set(vfs, held);
    held.refs++;
    const release = async () => {
        if (--held.refs > 0) return;
        if (archives.get(vfs) === held) archives.delete(vfs);
        await held.archive.then(open => open.dispose(), () => undefined);
    };
    try {return {archive: (await held.archive).archive, release};}
    catch (error) {await release(); throw error;}
}

export async function withMailArchive<T>(vfs: FileSystemsPort, run: (archive: MailArchive) => Promise<T>): Promise<T> {
    const {archive, release} = await acquireMailArchive(vfs);
    try {return await run(archive);}
    finally {await release();}
}

export async function mailView(vfs: FileSystemsPort): Promise<MailClient> {
    const {archive, release} = await acquireMailArchive(vfs);
    let closed = false;
    const requireOpen = () => {if (closed) throw new Error('MAIL_CLOSED');};
    const lifecycle = () => mailLifecycle(vfs);
    return {queryMail: query => {requireOpen(); return archive.queryMail(query);},
        async readThread(query) {requireOpen(); return attachRefreshStatus(await archive.readThread(query), lifecycle);},
        async requestMessageRefresh({id, version, operationId}) {
            requireOpen();
            await (await lifecycle()).requestRefresh({path: id, version, operationId}, async () => {
                const message = await archive.inspectMessage(path => path === id);
                if (!supportsRefresh(message.source)) throw new FSError('ECAPABILITY', 'Archive source does not support refresh');
            });
        },
        confirmThreadRead: confirmation => {requireOpen(); return archive.confirmThreadRead(confirmation);},
        setThreadsRead: input => {requireOpen(); return archive.setThreadsRead(input);},
        setThreadsArchived: input => {requireOpen(); return archive.setThreadsArchived(input);},
        setThreadsPinned: input => {requireOpen(); return archive.setThreadsPinned(input);},
        moveThreadsToFolder: input => {requireOpen(); return archive.moveThreadsToFolder(input);},
        createFolder: input => {requireOpen(); return archive.createFolder(input);},
        deleteFolder: input => {requireOpen(); return archive.deleteFolder(input);},
        listSourceConfigs: () => {requireOpen(); return archive.listSourceConfigs();},
        saveSourceConfig: input => {requireOpen(); return archive.saveSourceConfig(input);},
        deleteSourceConfig: input => {requireOpen(); return archive.deleteSourceConfig(input);},
        deleteThreads: input => {requireOpen(); return deleteArchiveThreads(archive, lifecycle, input);},
        refreshMail: () => {requireOpen(); return archive.refreshMail();}, async dispose() {if (!closed) {closed = true; await release();}}};
}

async function deleteArchiveThreads(archive: MailArchive, lifecycle: () => Promise<MailLifecycle>,
    input: {threadIds: string[]; revision?: number; operationId?: string}): Promise<MailDeleteBatchResult> {
    const operationId = input.operationId || randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(operationId)) throw new FSError('EINVAL', 'Invalid archive deletion operation ID');
    const pinned = await archive.pinnedThreadIds(input.threadIds);
    const eligibleIds: string[] = [], blocked: MailDeleteBatchResult['failed'] = [], seen = new Set<string>();
    for (const id of input.threadIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (pinned.has(id)) blocked.push({id, code: 'MAIL_THREAD_PINNED'});
        else eligibleIds.push(id);
    }
    if (!eligibleIds.length) return {succeeded: [], failed: blocked, cleanupPending: false};
    const requestHash = sha256HexSync(JSON.stringify([input.revision, eligibleIds]));
    const service = await lifecycle();
    const result = await service.archiveDeletionReceipt(operationId, requestHash) ?? await service.admitArchiveThreads(
        operationId, requestHash, await archive.inspectThreadMessages(eligibleIds, input.revision));
    return {succeeded: result.succeeded, failed: [...blocked, ...result.failed], cleanupPending: result.succeeded.length > 0};
}

const supportsRefresh = (source: MailSource) => source.providerId === 'reddit' && source.accountId === 'public';

async function attachRefreshStatus(page: MailThreadPage, lifecycle: () => Promise<MailLifecycle>): Promise<MailThreadPage> {
    const messages = page.messages.filter(message => supportsRefresh(message.source));
    if (messages.length) {
        const pending = await (await lifecycle()).refreshPending(messages.map(message => message.id));
        for (const message of messages) message.refreshPending = pending.has(message.id);
    }
    return page;
}

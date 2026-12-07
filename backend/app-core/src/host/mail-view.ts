import {MailArchive, safeCode} from '@nestos/mail';
import type {MailBatchFailure, MailBatchResult, MailClient, MailSource, MailThreadPage} from '@nestos/mail/contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {workspaceRoot} from '@nestos/app-contracts';
import {mailLifecycle, type MailLifecycle} from '../mail/lifecycle';
import {FSError} from '@nestos/vfs-core';

const log = createModuleLogger('mail');
interface Shared {refs: number; archive: Promise<{archive: MailArchive; dispose(): Promise<void>}>}
const archives = new WeakMap<FileSystemsPort, Shared>();

async function openArchive(vfs: FileSystemsPort) {
    const [files, storage, lifecycle] = await Promise.all([vfs.openFileSystem(workspaceRoot('emails')),
        vfs.openFileSystem('/var/lib'), mailLifecycle(vfs)]);
    const archive = new MailArchive({files, storage, indexPath: '/mail/archive.seq', createOperationId: randomUUID,
        hiddenMessages: paths => lifecycle.hidden(paths),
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
    input: {threadIds: string[]; revision?: number; operationId?: string}): Promise<MailBatchResult> {
    const batchId = input.operationId || randomUUID();
    const byThread = await archive.inspectThreadMessages(input.threadIds);
    const service = await lifecycle();
    const succeeded: string[] = [], failed: MailBatchFailure[] = [];
    const authorize = async () => {};
    for (const [threadId, messages] of byThread) {
        if (!messages.length) {failed.push({id: threadId, code: 'MAIL_MESSAGE_UNAVAILABLE'}); continue;}
        const inputs = messages.map((msg, idx) => ({
            path: msg.id, revision: msg.version, sessionId: 'mail-ui', batch: messages.length > 1 || byThread.size > 1,
            operationId: `${batchId}:${threadId}:${idx}`, confirmationId: batchId,
        }));
        try {
            await service.admitBatch(inputs, batchId, authorize);
            for (const row of inputs) await service.remove(row, authorize);
            succeeded.push(threadId);
        } catch (error) {
            failed.push({id: threadId, code: safeCode(error)});
        }
    }
    if (succeeded.length) archive.invalidateMessages();
    return {succeeded, failed};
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

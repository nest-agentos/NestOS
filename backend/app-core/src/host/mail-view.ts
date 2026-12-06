import {MailArchive} from '@nestos/mail';
import type {MailClient} from '@nestos/mail/contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {workspaceRoot} from '@nestos/app-contracts';
import {mailLifecycle} from '../mail/lifecycle';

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
    return {queryMail: query => {requireOpen(); return archive.queryMail(query);}, readThread: query => {requireOpen(); return archive.readThread(query);},
        confirmThreadRead: confirmation => {requireOpen(); return archive.confirmThreadRead(confirmation);},
        refreshMail: () => {requireOpen(); return archive.refreshMail();}, async dispose() {if (!closed) {closed = true; await release();}}};
}

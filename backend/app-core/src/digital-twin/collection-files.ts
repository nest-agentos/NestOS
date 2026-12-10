import {createFileSystemView, FSError, type IFileSystem} from '@nestos/vfs-core';
import {collectionExecutor, workspaceRoot, type TwinCollectionExecutor} from '@nestos/app-contracts';
import type {ToolVFSContext} from '@nestos/tools/contracts';
import {createModuleLogger, sha256HexSync} from '@nestos/common';
import {bindMailCollection, type MailCollection} from '../mail/collection';
import {createVFSToolContext} from '../vfs/tool-context';
const log = createModuleLogger('twin-scanner');

/** A saved scanner grants one application workspace, without exposing its project or the host root. */
export function acquireCollectionFiles(fs: IFileSystem, sessionId: string, executor: TwinCollectionExecutor, authorize: () => Promise<void>, projectRoot?: string, mailCollection?: MailCollection, restoreOperationId?: string) {
    const started = Date.now();
    const selected = collectionExecutor(executor), destination = selected?.destination;
    if (!destination && !(selected?.projectId && projectRoot)) throw new Error('TWIN_COLLECTION_DESTINATION_INVALID');
    const root = destination ? workspaceRoot(destination) : projectRoot!;
    const directory = selected?.directory ? root.replace(/\/$/, '') + '/' + selected.directory : root, view = createFileSystemView({viewId: `collection:${sessionId}`, mounts: [
        {mountId: 'destination', at: '/workspace', fs, root: directory, access: 'rw'},
    ]});
    const files = createVFSToolContext({fs: view, cwd: '/workspace', sessionId});
    const emails = destination === 'emails' && mailCollection ? bindMailCollection(mailCollection, directory.slice(root.length)) : undefined;
    const verify = () => checkAuthority(authorize, sessionId, directory);
    log.info('twin.collection.files', {operationId: sessionId, sessionId,
        stage: 'destination.bind', result: 'success', destination: directory, mount: '/workspace', durationMs: Date.now() - started});
    return {cwd: '/workspace', release: () => view.dispose(), vfs: collectionAccess(files, verify, emails, restoreOperationId)};
}

function collectionAccess(files: ToolVFSContext, verify: () => Promise<void>, emails?: MailCollection, restoreOperationId?: string): ToolVFSContext {
    const checked = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        await verify(); return call(...args);
    };
    const publish = <T>(call: (path: string, content: T) => Promise<void>) => checked(async (path: string, content: T) => {
        if (emails) return emails.publish(path, () => checked(call)(path, content));
        await call(path, content);
        return 'published' as const;
    });
    const publishText = publish(files.writeFile), publishBinary = publish(files.writeBinaryFile!);
    return {
        readFile: checked(files.readFile), async writeFile(path, value) {await publishText(path, value);},
        ...(emails ? {
            isFileSuppressed: checked(emails.suppressed),
            publishFile: checked((path, value, expectedDigest) =>
                emails.publish(path, () => checked(writeChanged(files))(path, value, expectedDigest),
                    expectedDigest === undefined ? undefined : {replaceExisting: true, restoreOperationId})),
            pendingMailRefresh: checked(emails.pendingRefresh),
            publishMailRefresh: checked((path, id, value) => emails.publishRefresh(path, id, value, () => checked(files.writeFile)(path, value))),
        } : {}),
        readBinaryFile: checked(files.readBinaryFile!), async writeBinaryFile(path, value) {await publishBinary(path, value);},
        listFiles: checked(files.listFiles), stat: checked(files.stat!),
        async *walkFiles(...args) {
            await verify();
            for await (const item of files.walkFiles!(...args)) {await verify(); yield item;}
        },
    };
}

function writeChanged(files: ToolVFSContext) {
    return async (path: string, content: string, expectedDigest?: string | null): Promise<void> => {
        const previous = await files.readFile(path, {maxBytes: 512 * 1024}).catch(error => {
            if (error instanceof FSError && error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (previous === content) return;
        if (expectedDigest !== undefined && expectedDigest !== (previous === undefined ? null : sha256HexSync(previous)))
            throw new FSError('ECONFLICT', 'Mail changed while its source was loading');
        await files.writeFile(path, content);
    };
}

async function checkAuthority(authorize: () => Promise<void>, sessionId: string, destination: string): Promise<void> {
    const started = Date.now();
    try {await authorize();}
    catch (error) {
        const message = error instanceof Error ? error.message : '';
        log.warn('twin.collection.files', {operationId: sessionId, sessionId, destination,
            stage: 'destination.authorize', result: 'failure', code: /^TWIN_[A-Z_]+$/.test(message) ? message : 'TWIN_COLLECTION_DESTINATION_DENIED',
            durationMs: Date.now() - started});
        throw error;
    }
}

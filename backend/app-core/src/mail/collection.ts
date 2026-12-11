import {FSError, normalizeVirtualPath, pathUtils} from '@nestos/vfs-core';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {isMailSourceMarker, mailLifecycle, type MailPublishOptions} from './lifecycle';

export interface MailCollection {
    suppressed(path: string): Promise<boolean>;
    publish(path: string, write: () => Promise<void>, options?: MailPublishOptions): Promise<'published' | 'suppressed'>;
    pendingRefresh(directory: string, limit: number): Promise<Array<{path: string; operationId: string}>>;
    publishRefresh(path: string, operationId: string, content: string, write: () => Promise<void>): Promise<'published' | 'obsolete'>;
}

export function mailCollection(vfs: FileSystemsPort, downloaded?: (operationId: string) => Promise<void>): MailCollection {
    return {
        suppressed: async path => path.endsWith('.email') && (await mailLifecycle(vfs)).suppressed(path),
        async pendingRefresh(directory, limit) {
            if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new FSError('EINVAL', 'Invalid mail refresh limit');
            return (await (await mailLifecycle(vfs)).pendingRefresh(directory, limit)).map(({path, operationId}) => ({path, operationId}));
        },
        async publishRefresh(path, operationId, content, write) {
            return (await mailLifecycle(vfs)).publishRefresh(path, operationId, content, write);
        },
        async publish(path, write, options) {
            if (isMailSourceMarker(path)) throw new FSError('EACCES', 'Mail source identity is managed by the archive');
            if (path.endsWith('.email')) {
                const result = await (await mailLifecycle(vfs)).publish(path, write, options);
                if (result === 'published' && options?.restoreOperationId) await downloaded?.(options.restoreOperationId);
                return result;
            }
            await write();
            return 'published';
        },
    };
}

export function bindMailCollection(collection: MailCollection, directory: string): MailCollection {
    const resolve = (path: string) => {
        if (/[\\\0]/u.test(path) || /^[a-z][a-z0-9+.-]*:/iu.test(path)) throw new FSError('EINVAL', 'Invalid collection path');
        const target = normalizeVirtualPath(pathUtils.normalize(path.startsWith('/') ? path : '/workspace/' + path));
        if (!target.startsWith('/workspace/')) throw new FSError('EACCES', 'Collection target is outside its workspace');
        return directory + target.slice('/workspace'.length);
    };
    return {
        suppressed: path => collection.suppressed(resolve(path)),
        publish: (path, write, options) => collection.publish(resolve(path), write, options),
        async pendingRefresh(path, limit) {
            const rows = await collection.pendingRefresh(resolve(path), limit);
            return rows.map(row => ({...row, path: row.path.slice(directory.length + 1)}));
        },
        publishRefresh: (path, operationId, content, write) => collection.publishRefresh(resolve(path), operationId, content, write),
    };
}

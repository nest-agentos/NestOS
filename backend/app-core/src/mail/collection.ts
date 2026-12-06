import {FSError, normalizeVirtualPath, pathUtils} from '@nestos/vfs-core';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {isMailSourceMarker, mailLifecycle} from './lifecycle';

export interface MailCollection {
    suppressed(path: string): Promise<boolean>;
    publish(path: string, write: () => Promise<void>): Promise<'published' | 'suppressed'>;
}

export function mailCollection(vfs: FileSystemsPort): MailCollection {
    return {
        suppressed: async path => path.endsWith('.email') && (await mailLifecycle(vfs)).suppressed(path),
        async publish(path, write) {
            if (isMailSourceMarker(path)) throw new FSError('EACCES', 'Mail source identity is managed by the archive');
            if (path.endsWith('.email')) return (await mailLifecycle(vfs)).publish(path, write);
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
    return {suppressed: path => collection.suppressed(resolve(path)), publish: (path, write) => collection.publish(resolve(path), write)};
}

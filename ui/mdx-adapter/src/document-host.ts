import { buildRenamedFilename } from '@nestos/common';
import { Toast, type EditorOptions } from '@nestos/ui-common-adapter';
import type { EditorHost } from '@nestos/mdxeditor';
import type { IFileSystem } from '@nestos/vfs-core';

/** Keep filename suffix and stored-title semantics in the VFS integration. */
export async function renameDocument(fs: IFileSystem, path: string, requested: string): Promise<{ path: string; title: string }> {
    const { filename, title } = buildRenamedFilename(requested, path.slice(path.lastIndexOf('/') + 1));
    const node = await fs.driver.getNode(path);
    const oldTitle = typeof node?.metadata?.title === 'string' ? node.metadata.title : null;
    if (oldTitle !== null) await fs.driver.updateMetadata(path, { title });
    try { await fs.driver.rename(path, filename); }
    catch (error) {
        if (oldTitle !== null) await fs.driver.updateMetadata(path, { title: oldTitle }).catch(() => {});
        throw error;
    }
    return { path: path.slice(0, path.lastIndexOf('/') + 1) + filename, title };
}

export function createDocumentHost(options: EditorOptions): EditorHost {
    const {fileResource, files} = options;
    return {
        openDocument: options.hostContext?.openFile,
        renameDocument: fileResource
            ? fileResource.rename && ((path, title) => fileResource.rename!(path, title))
            : files && ((path, title) => renameDocument(files.fs, path, title)),
        notify: (message, level) => Toast[level](message),
    };
}

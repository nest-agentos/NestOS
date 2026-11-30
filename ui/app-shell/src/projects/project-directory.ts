import type { FSNode, IFileSystem } from '@nestos/vfs-core';
import {resolveBrowserTarget} from '@nestos/app-contracts';

/** Both directory and tree views expose members of backend-declared transparent containers. */
export async function projectDirectoryNodes(fs: IFileSystem, path: string): Promise<FSNode[]> {
    const nodes = await fs.driver.getChildren(path);
    const rows = await Promise.all(nodes.filter(node => node.metadata.navigationHidden !== true).map(async node => {
        if (node.metadata.navigationTransparent !== true) return [node];
        const rows = await projectDirectoryNodes(fs, String(node.metadata.directoryPath ?? node.path));
        const target = resolveBrowserTarget(node.path);
        return target.kind === 'project-conversations' && target.recent ? rows.filter(row => row.metadata.sessionFolder !== true) : rows;
    }));
    return rows.flat();
}

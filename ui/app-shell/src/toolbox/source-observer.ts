import {DRAWER_KINDS} from '@nestos/app-contracts';
import type {ToolboxResources} from '@nestos/app-contracts/services';
import type {IFileSystem} from '@nestos/vfs-core';
import {observeFileChanges} from '@nestos/vfs-ui';
import {toolboxKind, toolboxSourcePath} from './routes';

/** Share the editor's mounted view and translate rename events back to each drawer's source paths. */
export function observeToolboxFiles(view: IFileSystem, drawers: Pick<ToolboxResources['drawers'], 'relocate'>, refresh: () => void) {
    return observeFileChanges(view, {
        created: refresh, updated: refresh, deleted: refresh,
        relocated: nodes => {
            for (const kind of DRAWER_KINDS) {
                const moved = nodes.filter(node => node.oldPath && node.newPath && node.oldPath !== node.newPath
                    && toolboxKind(node.oldPath) === kind && toolboxKind(node.newPath) === kind)
                    .map(node => ({oldPath: toolboxSourcePath(node.oldPath), newPath: toolboxSourcePath(node.newPath)}));
                if (moved.length) void drawers.relocate(kind, moved).then(refresh).catch(error => alert(String(error)));
            }
        },
    });
}

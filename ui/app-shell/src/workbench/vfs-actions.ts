import { t } from '@nestos/common';
import type { VFSUIShell, DirectoryBulkAction } from '@nestos/vfs-ui';

/** Use the same selection policy in the directory table and navigation list. */
export function directoryBulkActions(ui: VFSUIShell, beforeRun?: (ids: string[]) => void, sessions = false): DirectoryBulkAction[] {
    const commands = {export: 'action.export', copy: 'workbench.copy', move: 'workbench.move', delete: 'workbench.delete'} as const;
    const labels = sessions ? {...commands, archive: 'harness.archive', unarchive: 'project.restoreArchived'} as const : commands;
    return Object.entries(labels).map(([id, label]) => ({id, label: t(label),
        allows: ids => ui.allowsBulkAction(id, ids), run: ids => {beforeRun?.(ids); return ui.runBulkAction(id, ids);} }));
}

import {conversationResourcePath, parentBrowserPath, resolveBrowserTarget} from '@nestos/app-contracts';
import type {NativeSessionBatchTarget} from '@nestos/app-contracts/services';
import {ACTION_ICONS, t} from '@nestos/common';
import type {VFSNodeUI} from '@nestos/vfs-ui';
import type {MenuItem} from '@nestos/ui-common-adapter';
import {remoteRemovalItems, type RemoteRemovalItem} from './remote-session-removal';

const unarchive = 'bulk-unarchive';
export const sessionSelectionBarActions = [unarchive, 'bulk-move', 'bulk-archive', 'bulk-delete'];

type Selection = {local: string[]; remote: RemoteRemovalItem[]};
interface Actions {
    writableLocal(path: string): boolean;
    restore(selection: Selection): Promise<void>;
    deleteLocal: boolean;
    deleteRemote: boolean;
    remove(selection: Selection): Promise<void>;
}

export function archivedSessionMenu(items: VFSNodeUI[], defaults: MenuItem<VFSNodeUI>[], actions: Actions): MenuItem<VFSNodeUI>[] | undefined {
    const selection = archivedSelection(items);
    if (!selection) return;
    const {local, remote} = selection;
    const writable = local.every(path => actions.writableLocal(path)) && items.every(item =>
        !!remote.find(row => row.id === item.id) || !item.metadata.custom._readOnly && !item.metadata.custom._disabled);
    const menu = defaults.filter(item => 'id' in item && item.id !== 'bulk-delete' && item.id !== 'bulk-copy'
        && (item.id !== 'bulk-move' || writable && remote.length === 0));
    if (writable && remote.every(item => item.capability?.unarchive)) {
        menu.unshift({id: unarchive, iconHTML: ACTION_ICONS.unarchive, label: t('project.restoreArchived'), onClick: () => actions.restore(selection)});
    }
    if (writable && (!local.length || actions.deleteLocal) && (!remote.length || actions.deleteRemote && remote.every(item => item.capability?.delete))) {
        menu.push({id: 'bulk-delete', iconHTML: ACTION_ICONS.delete, label: t('harness.delete'), danger: true, onClick: () => actions.remove(selection)});
    }
    return menu;
}

function archivedSelection(items: VFSNodeUI[]): Selection | undefined {
    if (!items.length) return;
    const selection: Selection = {local: [], remote: []};
    for (const item of items) {
        if (!item.id.includes('/@archived-conversations/') && !item.id.includes('/@archived/')) return;
        const id = conversationResourcePath(item.id), target = resolveBrowserTarget(id);
        if (target.kind === 'remote' && target.archived) {
            const [remote] = remoteRemovalItems([item]) ?? [];
            if (!remote || item.metadata.custom._disabled) return;
            selection.remote.push(remote);
        } else if (target.kind === 'session' && id !== item.id && isArchivedCollection(parentBrowserPath(item.id))) {
            selection.local.push(id);
        } else return;
    }
    return selection;
}

function isArchivedCollection(path: string): boolean {
    const parent = resolveBrowserTarget(path);
    return parent.kind === 'project-conversations' && parent.archived === true;
}

export function nativeBatchTargets(items: readonly RemoteRemovalItem[]): NativeSessionBatchTarget[] {
    return items.map(({id, target}) => ({id, folder: target.folder, profileId: target.profileId!, sessionId: target.nativeSessionId!}));
}

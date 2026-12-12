import {ENTITY_ICONS, t} from '@nestos/common';
import type {ToolboxInventory} from '@nestos/app-contracts/services';
import {createDrawerNode, type VFSNodeUI} from '@nestos/vfs-ui';

export const invalidConnectionsId = '/invalid-model-connections';

export function invalidConnectionPaths(inventory: ToolboxInventory): string[] {
    return [...inventory.connections].filter(([, connection]) => !inventory.providers.has(connection.providerId))
        .map(([id]) => '/connections/' + encodeURIComponent(id));
}

/** Keep broken references accessible without presenting them as existing providers. */
export function invalidConnectionsDrawer(children: VFSNodeUI[]): VFSNodeUI[] {
    if (!children.length) return [];
    return [createDrawerNode({id: invalidConnectionsId, title: t('toolbox.invalidConnections'), icon: ENTITY_ICONS.model,
        children, titleLayout: 'stacked', description: t('toolbox.invalidConnectionsHint'), custom: {modelDrawer: true, modelRank: 3}})];
}

import {t} from '@nestos/common';
import {createDrawerNode, traverseNodes, type VFSNodeUI} from '@nestos/vfs-ui';
import type {Drawer} from '@nestos/app-contracts';
import type {ToolboxDrawers} from '@nestos/app-contracts/services';
import {resourceIcon} from './resource-icons';
import type {ToolboxFilter} from './routes';

export function resourceDrawers(items: VFSNodeUI[], groups: ToolboxDrawers, filter: ToolboxFilter): VFSNodeUI[] {
    const visible = groups.snapshot().filter(group => filter === 'all' || filter === group.kind);
    if (!visible.length) return [];
    const files = new Map<string, VFSNodeUI>();
    traverseNodes(items, node => {if (node.type === 'file') files.set(node.id, node);});
    return visible.map(group => drawerNode(group, group.paths.flatMap(id => files.get(id) ?? []), filter === 'all'));
}

function drawerNode(group: Drawer, children: VFSNodeUI[], showKind: boolean): VFSNodeUI {
    const count = t('toolbox.drawerCount', {count: children.length});
    const executorLastUsed = children.reduce((latest, item) => Math.max(latest, Number(item.metadata.custom.executorLastUsed) || 0), 0);
    return createDrawerNode({id: group.id, title: group.name, icon: group.icon ?? resourceIcon(group.kind), children,
        description: showKind ? t(`toolbox.${group.kind}`) + ' · ' + count : count,
        custom: {toolboxKind: group.kind, executorLastUsed}});
}

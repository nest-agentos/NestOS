import {providerIcon, resourceIcon} from './resource-icons';
import {isDefaultConnection} from './model-defaults';
import {connectionReadiness} from './model-readiness';
import {TOOLBOX_ICONS, t} from '@nestos/common';
import {TOOLBOX_FILTERS} from './routes';
import {invalidConnectionsDrawer} from './model-orphans';
import {modelIndicators} from './model-indicators';
import {createDrawerNode, type VFSNodeUI} from '@nestos/vfs-ui';
import type {ToolboxInventory} from '@nestos/app-contracts/services';

const prefix = '/model-groups/';
export const modelDrawerId = (providerId: string): string => prefix + encodeURIComponent(providerId);
export const modelDrawerProvider = (path: string): string | undefined => path.startsWith(prefix) ? decodeURIComponent(path.slice(prefix.length)) : undefined;

type Provider = NonNullable<ReturnType<ToolboxInventory['providers']['get']>>;
interface ProviderGroup {provider: Provider; file: VFSNodeUI; connections: VFSNodeUI[]; defaultId?: string}

/** Display groups keep canonical resource IDs and never relocate configuration files. */
export function modelDrawers(items: VFSNodeUI[], inventory: ToolboxInventory): VFSNodeUI[] {
    const groups = providerGroups(items, inventory), invalid: VFSNodeUI[] = [];
    for (const item of items) {
        if (!item.id.startsWith('/connections/')) continue;
        const id = decodeURIComponent(item.id.slice('/connections/'.length));
        const connection = inventory.connections.get(id);
        if (!connection) continue;
        const group = groups.get(connection.providerId);
        if (group) group.connections.push(decorateConnection(item, id, inventory));
        else if (!inventory.providers.has(connection.providerId)) invalid.push(decorateConnection(item, id, inventory));
    }
    const drawers = [...groups].map(([id, group]) => modelDrawer(id, group, inventory));
    return drawers.concat(invalidConnectionsDrawer(invalid));
}

function providerGroups(items: VFSNodeUI[], inventory: ToolboxInventory): Map<string, ProviderGroup> {
    const groups = new Map<string, ProviderGroup>();
    for (const file of items) {
        if (!file.id.startsWith('/providers/')) continue;
        const id = decodeURIComponent(file.id.slice('/providers/'.length));
        const provider = inventory.providers.get(id);
        if (provider) groups.set(id, {provider, file, connections: []});
    }
    // Preserve inventory order when a provider owns defaults for multiple operations.
    for (const [id, connection] of inventory.connections) {
        const group = groups.get(connection.providerId);
        if (group && !group.defaultId && isDefaultConnection(inventory, id)) group.defaultId = id;
    }
    return groups;
}

function modelDrawer(id: string, group: ProviderGroup, inventory: ToolboxInventory): VFSNodeUI {
    const {provider, file, connections, defaultId} = group;
    const rank = drawerRank(provider, connections);
    const title = [provider.name, defaultId && t('modelDefaults.default'), provider.authentication === 'chatgpt' && t('provider.auth.subscription')];
    const readiness = defaultId ? connectionReadiness(defaultId, inventory).label
        : rank === 2 ? t('connection.status.disabled') : rank === 1 ? t('connection.status.pending') : '';
    const labels = new Set([readiness, t('toolbox.connectionCount', {count: connections.length}), providerStatus(provider)]);
    labels.delete(''); labels.delete(t('connection.status.ready')); labels.delete(t('toolbox.providerConfigured'));
    return createDrawerNode({
        id: modelDrawerId(id), title: title.filter(Boolean).join(' · '), titleLayout: 'stacked', icon: providerIcon(id, provider.icon),
        description: [...labels].join(' · '), children: [providerSettings(file, provider.name), ...connections],
        custom: {modelDrawer: true, modelRank: rank, modelDefault: !!defaultId},
    });
}

function providerStatus(provider: Provider): string {
    if (!provider.enabled) return t('toolbox.providerDisabled');
    if (provider.authentication !== 'chatgpt') return t(provider.configured ? 'toolbox.providerConfigured' : 'toolbox.providerUnconfigured');
    if (!provider.authorizationAvailable) return t('provider.auth.unsupported');
    return t(provider.configured ? 'provider.auth.authorized' : 'provider.auth.signed-out');
}

function providerSettings(file: VFSNodeUI, name: string): VFSNodeUI {
    const title = t('toolbox.providerSettings');
    return {...file, icon: resourceIcon('providers', undefined, title, TOOLBOX_ICONS.settings),
        metadata: {...file.metadata, title, custom: {...file.metadata.custom, modelSettings: true}},
        content: file.content && {...file.content, searchableText: [name, file.content.searchableText].filter(Boolean).join(' ')}};
}

function decorateConnection(item: VFSNodeUI, id: string, inventory: ToolboxInventory): VFSNodeUI {
    const status = connectionReadiness(id, inventory);
    const connection = inventory.connections.get(id), provider = connection && inventory.providers.get(connection.providerId);
    const model = connection && ('primaryModel' in connection ? connection.primaryModel : connection.configuredModel ?? connection.model);
    const isDefault = isDefaultConnection(inventory, id);
    return {...item, presentation: {...item.presentation, subtitle: model || t('toolbox.modelRequired'), showTags: false,
            indicatorPlacement: 'subtitle', muted: connection?.enabled === false || provider?.enabled === false,
            indicators: modelIndicators(connection?.primaryCapabilityTags ?? connection?.capabilityTags)},
        content: item.content && {...item.content, summary: ''},
        metadata: {...item.metadata,
            custom: {...item.metadata.custom, modelRank: status.rank, modelDefault: isDefault, modelDisabled: connection?.enabled === false}}};
}

function drawerRank(provider: Provider, children: VFSNodeUI[]): number {
    if (!provider.enabled) return 2;
    if (!provider.configured) return 1;
    if (children.length && children.every(item => Number(item.metadata.custom.modelRank) >= 2)) return 2;
    if (children.length && !children.some(item => item.metadata.custom.modelRank === 0)) return 1;
    return 0;
}

export function compareModelItems(a: VFSNodeUI, b: VFSNodeUI): number | undefined {
    const category = (item: VFSNodeUI) => item.metadata.custom.modelDrawer ? 'models' : item.metadata.custom.toolboxKind;
    const left = TOOLBOX_FILTERS.indexOf(category(a) as never), right = TOOLBOX_FILTERS.indexOf(category(b) as never);
    if (left >= 0 && right >= 0 && left !== right) return left - right;
    if (a.metadata.custom.modelDrawer && b.metadata.custom.modelDrawer)
        return Number(!!b.metadata.custom.modelDefault) - Number(!!a.metadata.custom.modelDefault)
            || Number(a.metadata.custom.modelRank) - Number(b.metadata.custom.modelRank) || undefined;
    if (!!a.metadata.custom.modelSettings !== !!b.metadata.custom.modelSettings) return a.metadata.custom.modelSettings ? -1 : 1;
    if (typeof a.metadata.custom.modelRank === 'number' && typeof b.metadata.custom.modelRank === 'number')
        return Number(!!a.metadata.custom.modelDisabled) - Number(!!b.metadata.custom.modelDisabled)
            || a.metadata.custom.modelRank - b.metadata.custom.modelRank || Number(!!b.metadata.custom.modelDefault) - Number(!!a.metadata.custom.modelDefault) || undefined;
    if (category(a) === 'agents' && category(b) === 'agents')
        return Number(b.metadata.custom.executorLastUsed ?? 0) - Number(a.metadata.custom.executorLastUsed ?? 0) || undefined;
    return undefined;
}

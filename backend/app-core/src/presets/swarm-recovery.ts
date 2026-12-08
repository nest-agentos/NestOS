import {randomUUID, t} from '@nestos/common';
import type {IFileSystem, IVFSManager} from '@nestos/vfs-core';
import {DISCUSSION_BUILTINS} from '@nestos/app-contracts';
import {discussionGroups, restoreDiscussionPresets} from '../rooms/discussion-groups';
import {icDemoGroups, orderDemoGroups} from './swarm-demo-groups';
import {restoreSwarmGuide, swarmGuidePath} from './swarm-demo-guide';
import type {InitialResourceProvider} from './initial-files';

const factory = 'discussion:factory';
const bundles = [
    {id: 'demo:order', group: 'swarmBenchmark', roles: orderDemoGroups, name: 'initialFiles.orderDemoBundle'},
    {id: 'demo:ic', group: 'icDemo', roles: icDemoGroups, name: 'initialFiles.icDemoBundle'},
] as const;

export function swarmRecovery(vfs: IVFSManager, notes: IFileSystem, existing?: InitialResourceProvider): InitialResourceProvider {
    return {
        async list() {
            const [view, entries, guideExists] = await Promise.all([
                discussionGroups(vfs, {kind: 'index', operationId: randomUUID()}), existing?.list(), notes.driver.exists(swarmGuidePath),
            ]);
            const saved = new Set(view.kind === 'index' ? view.groups.filter(group => group.name !== null).map(group => group.id) : []);
            const demos = bundles.map(bundle => ({
                id: bundle.id, group: bundle.group, name: t(bundle.name), path: '', overwrite: true,
                exists: guideExists && bundle.roles.every(role => saved.has(role.id)),
            }));
            return [...entries ?? [], {id: factory, group: 'discussionGroups', name: t('initialFiles.factoryDiscussionGroups'),
                path: '', overwrite: true, exists: !DISCUSSION_BUILTINS.some(id => saved.has(id))}, ...demos];
        },
        async restore(id) {
            if (id === factory) return restoreDiscussionPresets(vfs, randomUUID());
            const bundle = bundles.find(entry => entry.id === id);
            if (!bundle) return existing?.restore(id) ?? false;
            const guideChanged = await restoreSwarmGuide(notes);
            const changed = await restoreDiscussionPresets(vfs, randomUUID(), bundle.roles);
            return changed || guideChanged;
        },
    };
}

import {randomUUID, t} from '@nestos/common';
import type {IFileSystem, IVFSManager} from '@nestos/vfs-core';
import {DISCUSSION_BUILTINS} from '@nestos/app-contracts';
import {discussionGroups, restoreDiscussionPresets} from '../rooms/discussion-groups';
import {benchmarkFiles} from './swarm-benchmark';
import {icDemoFiles} from './ic-due-diligence';
import {icDemoGroups, orderDemoGroups} from './swarm-demo-groups';
import {writeMissingStudyFile} from './study-files';
import type {InitialResourceProvider} from './initial-files';

const factory = 'discussion:factory';
const bundles = [
    {id: 'demo:order', group: 'swarmBenchmark', files: benchmarkFiles, roles: orderDemoGroups, name: 'initialFiles.orderDemoBundle'},
    {id: 'demo:ic', group: 'icDemo', files: icDemoFiles, roles: icDemoGroups, name: 'initialFiles.icDemoBundle'},
] as const;

export function swarmRecovery(vfs: IVFSManager, notes: IFileSystem, existing?: InitialResourceProvider): InitialResourceProvider {
    return {
        async list() {
            const [view, entries] = await Promise.all([discussionGroups(vfs, {kind: 'index', operationId: randomUUID()}), existing?.list()]);
            const saved = new Set(view.kind === 'index' ? view.groups.filter(group => group.name !== null).map(group => group.id) : []);
            const demos = await Promise.all(bundles.map(async bundle => ({
                id: bundle.id, group: bundle.group, name: t(bundle.name), path: '', overwrite: true,
                exists: bundle.roles.every(role => saved.has(role.id)) &&
                    (await Promise.all(bundle.files.map(file => notes.driver.exists('/' + file.name)))).every(Boolean),
            })));
            return [...entries ?? [], {id: factory, group: 'discussionGroups', name: t('initialFiles.factoryDiscussionGroups'),
                path: '', overwrite: true, exists: !DISCUSSION_BUILTINS.some(id => saved.has(id))}, ...demos];
        },
        async restore(id) {
            if (id === factory) return restoreDiscussionPresets(vfs, randomUUID());
            const bundle = bundles.find(entry => entry.id === id);
            if (!bundle) return existing?.restore(id) ?? false;
            const files = [];
            for (const file of bundle.files) files.push(await writeMissingStudyFile(notes, file));
            const changed = await restoreDiscussionPresets(vfs, randomUUID(), bundle.roles);
            return changed || files.some(Boolean);
        },
    };
}

import {createFileSystemView, FSError, type FSEvent, type IFileSystem} from '@nestos/vfs-core';
import {createNestosProviderTemplates} from '@nestos/kernel-adapters/llm/presets';
import type {ApplicationBackend, LocalApplicationServices, ToolboxView} from '@nestos/app-contracts/services';
import {createNestosFlowDrawers} from '../presets/flow-library';
import {listToolboxHarnessAgents} from '../projects/remote-agent-catalog';
import {agentProjectScopes} from '../configuration/agent-project-scope';
import {ToolboxInventory} from '../configuration/toolbox-catalog';
import {SkillsEngine} from '../configuration/skills-files';
import {createToolboxFiles} from '../configuration/toolbox-files';
import {subscribeToolboxSources, ToolboxResources} from '../configuration/toolbox-resources';
import {ViewScope} from './view-scope';

type Listener = (event: FSEvent | undefined) => void;
type Open = ApplicationBackend['toolboxView'];
interface Opening {toolbox: ToolboxView; observed: boolean}

/** Only the exact local port has this hook. Wrappers and RPC clients keep their own authorization path. */
const observers = new WeakMap<Open, (listener: Listener) => Promise<Opening>>();

export function bindToolboxView(services: LocalApplicationServices, scope: ViewScope): Open {
    const open = async () => (await prepareToolbox(services, scope)).toolbox;
    observers.set(open, listener => prepareToolbox(services, scope, listener));
    return open;
}

export async function openObservedToolbox(backend: ApplicationBackend, listener: Listener): Promise<Opening> {
    const observe = observers.get(backend.toolboxView);
    if (observe) return observe(listener);
    return {toolbox: await backend.toolboxView(), observed: false};
}

async function prepareToolbox(services: LocalApplicationServices, scope: ViewScope, listener?: Listener): Promise<Opening> {
    const owned = new ViewScope(), inventory = createInventory(services);
    let released = false, lease: Pick<ToolboxView, 'dispose'> | undefined;
    await owned.own(inventory);
    try {
        await inventory.mountSources();
        const resources = await createResources(services, inventory, owned);
        const files = await owned.own(createToolboxFiles(resources.sources));
        lease = await scope.own({dispose: () => {released = true; return owned.close();}});
        const observed = await observeSources(owned, resources, files, listener);
        const initial = await resources.navigation();
        if (released) throw new FSError('ECAPABILITY', 'Toolbox closed during navigation');
        return {toolbox: {inventory, resources, files, initial, dispose: lease.dispose}, observed};
    } catch (error) {await (lease?.dispose() ?? owned.close()); throw error;}
}

async function observeSources(owned: ViewScope, resources: ToolboxResources, files: IFileSystem, listener?: Listener) {
    if (!listener || !files.onAny) return false;
    await owned.own({dispose: files.onAny(listener)});
    await owned.own({dispose: resources.subscribe(() => listener(undefined))});
    return true;
}

function createInventory(services: LocalApplicationServices) {
    const { agentService, kernel, projects } = services;
    return new ToolboxInventory(() => agentService.getMCPServers(), kernel.toolCatalog, agentService,
        () => agentService.listSystemPrompts(), () => listToolboxHarnessAgents(projects?.remoteMounts), async () => ({total: 0, offline: 0, degraded: 0, unknown: 0}),
        () => projects?.remoteMounts?.connections().map(node => ({
            id: node.id, name: node.name, endpoint: node.endpoint,
            status: projects.remoteMounts!.connectionStatus(node.id),
            enabled: node.enabled !== false,
            principal: node.authorization?.principalId ?? node.username,
            serverId: node.serverId,
        })) ?? []);
}

async function createResources(services: LocalApplicationServices, inventory: ToolboxInventory, resources: ViewScope) {
    const {agentService, projects, vfs} = services;
    const agents = await resources.own(createFileSystemView({ viewId: 'toolbox:agents', mounts: [
        { mountId: 'local', at: '/', fs: await vfs.openFileSystem('/home/admin/agents'), access: 'rw' },
        { mountId: 'remote', at: '/@remote', fs: inventory.remoteAgentSource, access: 'ro' }] }));
    const skills = await resources.own(new SkillsEngine(agentService));
    return new ToolboxResources({ ...inventory.sources, agents, skills, flows: services.flowEngine.engine },
        agentService, services.commandBus, await vfs.openFileSystem('/etc'), inventory, createNestosFlowDrawers(), createNestosProviderTemplates(), {toolPackages: services.toolPackages, flowInstallations: services.flowInstallations},
        listener => subscribeToolboxSources(() => projects?.remoteMounts?.onChange(listener),
            () => agentProjectScopes(vfs, projects).subscribe(listener)),
        (id, projectId) => agentProjectScopes(vfs, projects).save(id, {kind: 'selected', projectIds: [projectId]}));
}

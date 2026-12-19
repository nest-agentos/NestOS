import type {UserModuleGate} from '../storage/user-module-permissions';
import {NodeRemoteTerminals} from '../terminal/remote-terminals';
import type {SshStore} from '../terminal/ssh-store';
import {TerminalStore} from '../terminal/terminal-store';
import {NodeServerTerminals} from '../terminal/server-terminals';
import { createNestosFlowLibrary, type ApplicationRuntime } from '@nestos/app-core';
import { openApplicationView, restrictApplicationFiles } from '@nestos/app-core/host';
import { APPLICATION_WORKSPACES } from '@nestos/app-contracts';
import { createNestosLlmPresets } from '@nestos/kernel-adapters/llm/presets';
import type { ApplicationServices, ToolboxResources } from '@nestos/app-contracts/services';
import type { RpcPeer } from '@nestos/app-transport/application';
import type { ViewDomain } from '@nestos/app-transport/application';
import type { HostedApplicationClient } from '@nestos/app-contracts/services';

export interface HostedView { root: HostedApplicationClient; prepare(peer: RpcPeer, domains?: ReadonlySet<ViewDomain>): Promise<void>; close(): Promise<void> }
const ROOTS = ['/etc', '/home/admin', ...APPLICATION_WORKSPACES.map(name => `/home/admin/${name}`)];
/** Each browser owns view resources and bindings; execution remains daemon-owned. */
export async function createHostedView(runtime: ApplicationRuntime, configurationReadonly = false, terminalDirectory?: string, remoteStore?: SshStore, allowHostTerminals = !remoteStore, userId?: string, modules?: UserModuleGate): Promise<HostedView> {
    const view = await openApplicationView(runtime, { preload: true, configurationReadonly,
        allowsSwarms: modules && (() => modules.allows('swarms.use')) });
    const client = restrictApplicationFiles(view, ROOTS, configurationReadonly, userId);
    const terminals = !configurationReadonly && allowHostTerminals ? new NodeServerTerminals(terminalDirectory) : undefined;
    const remoteTerminals = remoteStore ? new NodeRemoteTerminals(remoteStore,
        terminalDirectory ? new TerminalStore(terminalDirectory) : undefined, modules, allowHostTerminals) : undefined;
    try {
        const root: HostedApplicationClient = { ...client, backend: {...client.backend, serverTerminals: terminals, remoteTerminals}, services: { ...client.services, startBackground: undefined },
            get flowLibrary() {return createNestosFlowLibrary();},
            get fileTemplates() {return {agent: JSON.stringify(createNestosLlmPresets().agents, null, 2)};} };
        return { root, prepare: (peer, domains) => prepareSnapshots(peer, root.services, domains, runtime.projects.remoteMounts?.mountedProjectIds() ?? []),
            close: async () => { try { await Promise.all([terminals?.dispose(), remoteTerminals?.dispose()]); } finally { await view.close(); } } };
    } catch (error) { await Promise.all([terminals?.dispose(), remoteTerminals?.dispose()]); await view.close(); throw error; }
}
async function prepareSnapshots(peer: RpcPeer, services: ApplicationServices, domains?: ReadonlySet<ViewDomain>, projectIds: readonly string[] = []): Promise<void> {
    for (const id of services.vfs.devices.list()) peer.remember(services.vfs.devices, 'get', [id]);
    if (!domains || domains.has('configuration')) {
        if (!peer.isSnapshotDeferred('IAgentManagementService', 'listAgents')) {
            for (const model of peer.localValues<ApplicationServices['agentService']>('IAgentManagementService'))
                for (const agent of model.listAgents()) peer.remember(model, 'getAgentResourceId', [agent.id]);
        }
        for (const resource of peer.localValues<ToolboxResources>('ToolboxResources'))
            for (const provider of services.agentService.getProviders()) peer.remember(resource, 'hasProvider', [provider.id]);
    }
    if (!domains || domains.has('projects')) prepareProjectSnapshots(peer, services, projectIds);
}
function prepareProjectSnapshots(peer: RpcPeer, services: ApplicationServices, projectIds: readonly string[]): void {
    const remote = services.projects.remoteMounts;
    if (!remote) return;
    const connections = remote.connections().map(connection => [connection.id]);
    for (const name of ['connection', 'connectionName', 'connectionDiagnostic', 'connectionStatus'])
        peer.replaceLookups(remote, name, connections);
    for (const id of projectIds) {
        for (const name of ['list', 'projectOffline', 'degraded']) peer.remember(remote, name, [id]);
        peer.remember(remote.sessionStatus, 'fileVersion', [id]);
        for (const mount of remote.list(id)) peer.remember(remote, 'status', [mount.mountId]);
    }
}

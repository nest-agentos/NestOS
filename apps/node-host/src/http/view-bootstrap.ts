import {FSError} from '@nestos/vfs-core';
import {SnapshotCache} from '@nestos/app-transport/http';
import type {Reply, WireValue} from '@nestos/app-transport/rpc';
import type {RpcPeer} from '@nestos/app-transport/application';
import type {HostedStartupRead, OpenViewRequest} from '@nestos/app-contracts/services';
import {workspaceRoot} from '@nestos/app-contracts';
import {readStartup, readStartupSection} from '@nestos/app-core/host';
import type {HostedView} from './view-services';
import type {ViewNotifications} from './view-notifications';

export interface BootstrapClient {
    peer: RpcPeer; view: HostedView; notifications: ViewNotifications; initialized: boolean;
    bootstrap?: Promise<Reply>; stopObservation?: () => void;
    catalogs?: Promise<{updates: WireValue[]}>;
}
export interface BootstrapRequest {initialView?: OpenViewRequest; startup?: HostedStartupRead; knownSnapshots?: string[]; deferCatalogs?: boolean;}

const catalogMethods = ['listAgents', 'getDefaultAgents', 'getDefaultConnections', 'getProviders', 'getProviderReferences',
    'getProviderDefaults', 'getPricingConfig', 'getPricingDefaults'];
const deferredCatalogs = new Map([
    ['IAgentManagementService', new Set(catalogMethods)],
    ['IConnectionService', new Set(catalogMethods)],
    ['IToolService', new Set(['getToolDefinitions', 'listTools'])],
]);

/** Establish the target and observation before exposing the first client capability graph. */
export async function bootstrapView(client: BootstrapClient, request: BootstrapRequest, cache: SnapshotCache): Promise<object> {
    if (client.bootstrap) throw new FSError('EBUSY', 'Application view is already initialized');
    client.bootstrap = prepareBootstrap(client, request);
    const reply = await client.bootstrap;
    client.initialized = true;
    return request.knownSnapshots ? cache.pack(reply as unknown as WireValue, request.knownSnapshots) : reply;
}
async function prepareBootstrap(client: BootstrapClient, {initialView: request, startup, deferCatalogs}: BootstrapRequest): Promise<Reply> {
    if (startup !== undefined && (!startup || request || startup.notesRoot !== undefined && startup.notesRoot !== true))
        throw new FSError('EINVAL', 'Invalid startup selection');
    const {backend, services} = client.view.root;
    const initialView = request ? await backend.openView(request) : undefined;
    const notes = startup?.notesRoot ? (operationId: string) => readStartupSection(operationId, 'navigation',
        () => backend.navigationView({root: workspaceRoot('notes'), scope: 'notes-workspace', fileFavorites: true})) : undefined;
    const page = startup && await readStartup(backend, services, startup.read, undefined, notes);
    const {prepared: navigation, ...initialRead} = page ?? {};
    if (initialView) client.stopObservation = await initialView.observation.observeView(initialView.cursor, event => client.notifications.enqueueView(event));
    const deferred = deferCatalogs === true;
    if (deferred) client.peer.deferSnapshots(deferredCatalogs);
    return client.peer.bootstrap({...client.view.root, ...(initialView ? {initialView} : {}), ...(page && {initialRead}),
        ...(navigation?.value && {initialNotesNavigation: navigation.value}),
        ...(deferred ? {deferredCatalogs: true} : {})});
}

export function bootstrapCatalogs(client: BootstrapClient): Promise<{updates: WireValue[]}> {
    return client.catalogs ??= client.peer.refreshDeferredSnapshots().then(updates => ({updates})).catch(error => {
        client.catalogs = undefined; throw error;
    });
}

import {FSError} from '@nestos/vfs-core';
import {SnapshotCache} from '@nestos/app-transport/http';
import type {Reply, WireValue} from '@nestos/app-transport/rpc';
import type {RpcPeer} from '@nestos/app-transport/application';
import type {HostedApplicationClient, HostedStartupRead, OpenViewRequest} from '@nestos/app-contracts/services';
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

type BootstrapTiming = {open: number; encode: number; pack: number};

const catalogMethods = ['listAgents', 'getDefaultAgents', 'getDefaultConnections', 'getProviders', 'getProviderReferences',
    'getProviderDefaults', 'getPricingConfig', 'getPricingDefaults'];
const deferredCatalogs = new Map([
    ['IAgentManagementService', new Set(catalogMethods)],
    ['IConnectionService', new Set(catalogMethods)],
    ['IToolService', new Set(['getToolDefinitions', 'listTools'])],
]);

/** Establish the target and observation before exposing the first client capability graph. */
export async function bootstrapView(client: BootstrapClient, request: BootstrapRequest, cache: SnapshotCache,
    timing: BootstrapTiming = {open: 0, encode: 0, pack: 0}): Promise<object> {
    if (client.bootstrap) throw new FSError('EBUSY', 'Application view is already initialized');
    client.bootstrap = prepareBootstrap(client, request, timing);
    const reply = await client.bootstrap;
    client.initialized = true;
    if (!request.knownSnapshots) return reply;
    const started = performance.now();
    const packet = await cache.pack(reply as unknown as WireValue, request.knownSnapshots);
    timing.pack = Math.round(performance.now() - started);
    return packet;
}
async function prepareBootstrap(client: BootstrapClient, {initialView: request, startup, deferCatalogs}: BootstrapRequest, timing: BootstrapTiming): Promise<Reply> {
    const started = performance.now();
    if (startup !== undefined && (!startup || request || startup.notesRoot !== undefined && startup.notesRoot !== true))
        throw new FSError('EINVAL', 'Invalid startup selection');
    const {backend, services} = client.view.root;
    const initialView = request ? await backend.openView(request) : undefined;
    const page = startup && await readStartup(backend, services, startup.read, undefined,
        id => prepareWorkspace(client.view.root, startup, id));
    const {prepared: workspace, ...initialRead} = page ?? {};
    if (initialView) client.stopObservation = await initialView.observation.observeView(initialView.cursor, event => client.notifications.enqueueView(event));
    const deferred = deferCatalogs === true;
    if (deferred) client.peer.deferSnapshots(deferredCatalogs);
    const prepared = performance.now();
    timing.open = Math.round(prepared - started);
    const reply = await client.peer.bootstrap({...client.view.root, ...(initialView ? {initialView} : {}), ...(page && {initialRead}),
        ...workspace,
        ...(deferred ? {deferredCatalogs: true} : {})});
    timing.encode = Math.round(performance.now() - prepared);
    return reply;
}

type PreparedWorkspace = Pick<HostedApplicationClient, 'initialWorkspace' | 'initialNotesNavigation' | 'initialCalendar'>;

/** Resolve only supported pages. Paths and capability selection stay on the authorized backend. */
async function prepareWorkspace({backend, services}: HostedApplicationClient, startup: HostedStartupRead, id: string): Promise<PreparedWorkspace> {
    const kind = startup.workspaceRoot, file = startup.fileWorkspace;
    if ([startup.notesRoot, startup.read.calendar, kind !== undefined, file !== undefined].filter(Boolean).length > 1)
        throw new FSError('EINVAL', 'Conflicting startup workspaces');
    if (file !== undefined) {
        if (file !== 'notes' && file !== 'private' && file !== 'entertainment') throw new FSError('EINVAL', 'Unknown file workspace');
        const result = await readStartupSection(id, 'files', () => services.vfs.openFileSystem(workspaceRoot(file)));
        return result.value ? {initialWorkspace: {kind: file, files: {fs: result.value, cwd: '/'}}} : {};
    }
    if (startup.read.calendar) {
        const result = await readStartupSection(id, 'calendar', () => backend.calendarView());
        return result.value ? {initialCalendar: result.value} : {};
    }
    if (kind === 'toolbox') {
        const result = await readStartupSection(id, 'toolbox', () => backend.toolboxView());
        return result.value ? {initialWorkspace: {kind, toolbox: result.value}} : {};
    }
    if (kind !== undefined && kind !== 'private' && kind !== 'entertainment')
        throw new FSError('EINVAL', 'Unknown startup workspace');
    if (!startup.notesRoot && !kind) return {};
    const name = kind ?? 'notes';
    const result = await readStartupSection(id, 'navigation', () => backend.navigationView({
        root: workspaceRoot(name), scope: name + '-workspace', fileFavorites: name === 'notes',
    }));
    if (!result.value) return {};
    return kind ? {initialWorkspace: {kind, navigation: result.value}} : {initialNotesNavigation: result.value};
}

export function bootstrapCatalogs(client: BootstrapClient): Promise<{updates: WireValue[]}> {
    return client.catalogs ??= client.peer.refreshDeferredSnapshots().then(updates => ({updates})).catch(error => {
        client.catalogs = undefined; throw error;
    });
}

import {FSError, normalizeVirtualPath, type IFileSystem} from '@nestos/vfs-core';
import {SnapshotCache} from '@nestos/app-transport/http';
import type {Reply, WireValue} from '@nestos/app-transport/rpc';
import type {RpcPeer} from '@nestos/app-transport/application';
import type {HostedApplicationClient, HostedFileText, HostedStartupRead, OpenViewRequest} from '@nestos/app-contracts/services';
import {workspaceRoot} from '@nestos/app-contracts';
import {randomUUID} from '@nestos/common';
import {readStartupModules, validateModules, openObservedToolbox, readStartup, readStartupSection} from '@nestos/app-core/host';
import type {HostedView} from './view-services';
import type {ViewNotifications} from './view-notifications';
import {readInitialFileText} from './view-file-text';

export interface BootstrapClient {
    peer: RpcPeer; view: HostedView; notifications: ViewNotifications; initialized: boolean;
    bootstrap?: Promise<Reply>; stopObservation?: () => void; closed?: boolean;
    catalogs?: Promise<{updates: WireValue[]}>;
}
export interface BootstrapRequest {initialView?: OpenViewRequest; startup?: HostedStartupRead; knownSnapshots?: string[]; deferCatalogs?: boolean;}

type BootstrapTiming = {open: number; encode: number; pack: number};
type FirstResponse = {fileText?: HostedFileText};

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
    // File bytes belong only to the first response, never to the reusable reply or snapshot dictionary.
    const first: FirstResponse = {};
    client.bootstrap = prepareBootstrap(client, request, timing, first);
    const reply = await client.bootstrap;
    client.initialized = true;
    if (!request.knownSnapshots) return first.fileText ? {...reply, ...first} : reply;
    const started = performance.now();
    const packet = await cache.pack(reply as unknown as WireValue, request.knownSnapshots);
    timing.pack = Math.round(performance.now() - started);
    return first.fileText ? {...packet, ...first} : packet;
}
async function prepareBootstrap(client: BootstrapClient, {initialView: request, startup, deferCatalogs}: BootstrapRequest,
    timing: BootstrapTiming, first: FirstResponse): Promise<Reply> {
    const started = performance.now();
    if (startup !== undefined && (!startup || request || startup.notesRoot !== undefined && startup.notesRoot !== true))
        throw new FSError('EINVAL', 'Invalid startup selection');
    const {backend, services} = client.view.root;
    if (request?.modules !== undefined) validateModules(request.modules);
    const initialView = request ? await backend.openView(request) : undefined;
    const modules = request?.modules && await readStartupModules(backend, request.modules, randomUUID(), initialView?.initialUnreadNotifications);
    const page = startup && await readStartup(backend, services, startup.read, undefined,
        id => prepareWorkspace(client, startup, id));
    const {prepared, ...initialRead} = page ?? {};
    const {fileText, ...workspace} = prepared ?? {};
    if (fileText) first.fileText = fileText;
    if (initialView) ownObservation(client, await initialView.observation.observeView(initialView.cursor, event => client.notifications.enqueueView(event)));
    if (client.closed) throw new FSError('ECAPABILITY', 'View closed during bootstrap');
    const deferred = deferCatalogs === true;
    if (deferred) client.peer.deferSnapshots(deferredCatalogs);
    const opened = performance.now();
    timing.open = Math.round(opened - started);
    const root = modules || page?.modules ? {backend, services, modules, flowLibrary: [], fileTemplates: {}} : client.view.root;
    const reply = await client.peer.bootstrap({...root, ...(initialView ? {initialView} : {}), ...(page && {initialRead}),
        ...workspace,
        ...(deferred ? {deferredCatalogs: true} : {})});
    timing.encode = Math.round(performance.now() - opened);
    return reply;
}

type PreparedWorkspace = FirstResponse & Pick<HostedApplicationClient, 'initialWorkspace' | 'initialNotesNavigation' | 'initialCalendar' | 'releaseInitialFiles'>;

/** Closing the browser can race with an unresolved capability or observer. */
function ownObservation(client: BootstrapClient, release: () => void) {
    if (client.closed) {release(); return;}
    const stop = () => {
        if (client.stopObservation !== stop) return;
        client.stopObservation = undefined;
        release();
    };
    client.stopObservation = stop;
    return async () => stop();
}

/** Capture mutations on the same capability that backs the snapshot. The SSE journal owns replay. */
function observeFiles(client: BootstrapClient, fs: IFileSystem) {
    if (!fs.onAny || client.closed) return;
    let sequence = 0;
    const release = fs.onAny(value => client.notifications.enqueueView({topic: 'navigation', value, sequence: ++sequence}));
    const stop = ownObservation(client, release);
    return {stop, changed: () => sequence > 0};
}

async function prepareDirectory(client: BootstrapClient, name: 'private' | 'entertainment' | 'notes', observe: boolean) {
    const {services, backend} = client.view.root, root = workspaceRoot(name);
    const fs = observe ? await services.vfs.openFileSystem(root) : undefined;
    const releaseInitialFiles = fs && observeFiles(client, fs)?.stop;
    try {
        const navigation = await backend.navigationView({root, scope: name + '-workspace', fileFavorites: name === 'notes'});
        if (fs !== navigation.files.fs) {
            await releaseInitialFiles?.();
            return {navigation};
        }
        return {navigation, releaseInitialFiles};
    } catch (error) {await releaseInitialFiles?.(); throw error;}
}

type FileWorkspace = NonNullable<HostedStartupRead['fileWorkspace']>;

function validateFileTarget({fileWorkspace: file, filePath}: HostedStartupRead) {
    if (file !== undefined && file !== 'notes' && file !== 'private' && file !== 'entertainment')
        throw new FSError('EINVAL', 'Unknown file workspace');
    if (filePath !== undefined && (!file || typeof filePath !== 'string' || filePath === '/' || normalizeVirtualPath(filePath) !== filePath))
        throw new FSError('EINVAL', 'Invalid file path');
}
function validateFileSelection(startup: HostedStartupRead) {
    validateFileTarget(startup);
    const {fileWorkspace: file, filePath, fileText, observeFiles, notesRoot, workspaceRoot: kind} = startup;
    if (fileText !== undefined && (fileText !== true || !filePath || !observeFiles || file === 'entertainment'))
        throw new FSError('EINVAL', 'Invalid file text selector');
    const hasFiles = notesRoot || file || ['private', 'entertainment'].includes(kind ?? '');
    if (observeFiles !== undefined && (observeFiles !== true || !hasFiles))
        throw new FSError('EINVAL', 'Invalid file observer');
}

async function prepareFile(client: BootstrapClient, kind: FileWorkspace, {filePath, fileText, observeFiles: observe}: HostedStartupRead,
    id: string): Promise<PreparedWorkspace> {
    const result = await readStartupSection(id, 'files', () => client.view.root.services.vfs.openFileSystem(workspaceRoot(kind)));
    const fs = result.value;
    if (!fs) return {};
    const observer = observe ? observeFiles(client, fs) : undefined;
    const revision = fs.revision;
    const node = filePath && observer && (await readStartupSection(id, 'file.metadata', () => fs.driver.getNode(filePath))).value;
    const workspace = {kind, files: {fs, cwd: '/'}}, releaseInitialFiles = observer?.stop;
    const valid = () => !client.closed && fs.revision === revision && !observer?.changed();
    if (!node || node.path !== filePath || !valid()) return {initialWorkspace: workspace, releaseInitialFiles};
    const content = fileText && kind !== 'entertainment'
        ? (await readStartupSection(id, 'file.text', () => readInitialFileText(fs, kind, node))).value : undefined;
    if (!valid()) return {initialWorkspace: workspace, releaseInitialFiles};
    return {initialWorkspace: {...workspace, metadata: {node, revision}}, fileText: content, releaseInitialFiles};
}

async function prepareToolbox(client: BootstrapClient, observe?: boolean) {
    const {backend} = client.view.root;
    if (!observe) return {toolbox: await backend.toolboxView(), observed: false};
    let sequence = 0;
    return openObservedToolbox(backend, value => {
        if (client.closed) return;
        client.notifications.enqueueView(value === undefined
            ? {sequence: ++sequence, topic: 'configuration', value}
            : {sequence: ++sequence, topic: 'navigation', value});
    });
}

/** Resolve only supported pages. Paths and capability selection stay on the authorized backend. */
async function prepareWorkspace(client: BootstrapClient, startup: HostedStartupRead, id: string): Promise<PreparedWorkspace> {
    const {backend} = client.view.root;
    const kind = startup.workspaceRoot, file = startup.fileWorkspace;
    validateFileSelection(startup);
    if (startup.observeToolbox !== undefined && (kind !== 'toolbox' || startup.observeToolbox !== true))
        throw new FSError('EINVAL', 'Invalid toolbox observation');
    if ([startup.notesRoot, startup.read.calendar, kind !== undefined, file !== undefined].filter(Boolean).length > 1)
        throw new FSError('EINVAL', 'Conflicting startup workspaces');
    if (file !== undefined) return prepareFile(client, file, startup, id);
    if (startup.read.calendar) {
        const result = await readStartupSection(id, 'calendar', () => backend.calendarView());
        return result.value ? {initialCalendar: result.value} : {};
    }
    if (kind === 'toolbox') {
        const result = await readStartupSection(id, 'toolbox', () => prepareToolbox(client, startup.observeToolbox));
        return result.value ? {initialWorkspace: {kind, ...result.value}} : {};
    }
    if (kind !== undefined && kind !== 'private' && kind !== 'entertainment')
        throw new FSError('EINVAL', 'Unknown startup workspace');
    if (!startup.notesRoot && !kind) return {};
    const name = kind ?? 'notes';
    const result = await readStartupSection(id, 'navigation', () => prepareDirectory(client, name, !!startup.observeFiles));
    if (!result.value) return {};
    const {navigation, releaseInitialFiles} = result.value;
    return kind ? {initialWorkspace: {kind, navigation}, releaseInitialFiles} : {initialNotesNavigation: navigation, releaseInitialFiles};
}

export function bootstrapCatalogs(client: BootstrapClient): Promise<{updates: WireValue[]}> {
    return client.catalogs ??= client.peer.refreshDeferredSnapshots().then(updates => ({updates})).catch(error => {
        client.catalogs = undefined; throw error;
    });
}

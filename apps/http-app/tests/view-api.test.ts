import {randomUUID} from 'node:crypto';
import {BrowserRequestTrace} from '../src/client/request-trace';
import { RPC_VERSION } from '@nestos/app-transport/rpc';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openLocalFSBackend, type LocalFSBackend } from '@nestos/vfsdriver-local';
import { createApplicationApi } from '@nestos/node-host/http';
import { createCertificates } from '@nestos/node-host/http';
import { NodeSqliteSidecarDb } from '@nestos/node-host/storage';
import { HttpViewClient, SnapshotCache, ViewExpiredError, createNestosAppBusClient, overlayAppBusKanban } from '@nestos/app-transport/http';
import {PreparedHttpBootstrap, readPageStartup} from '@nestos/app-transport/http/startup';
import { authenticatedFetch, close, secureServers } from './tls-fixture';
import {ArtifactCommand, FlowLibraryCommand, InputAssetCommand, folderBrowserPath, projectConversationsPath, workspaceRoot, type ExecutionArtifactPage, type ExecutionArtifactChunk} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_PATH} from '@nestos/app-contracts/superadmin';
import {FlowCommand, validFlowImages, type FlowDraft, type FlowRevision, type DurableFlowSnapshot} from '@nestos/llm-flow/contracts';
import {createHash} from 'node:crypto';
type SessionInstructionQueue = NonNullable<import('@nestos/app-contracts/services').SessionEditorInitialData['snapshot']['instructionQueue']>;

let certificateRoot: string, certificates: string, directory: string, backend: LocalFSBackend;
let api: Awaited<ReturnType<typeof createApplicationApi>>, server: Awaited<ReturnType<typeof secureServers>>, auth: Awaited<ReturnType<typeof authenticatedFetch>>;
const clients: HttpViewClient[] = [];
const auditEvents: import('@nestos/node-host/logging').AuditEvent[] = [];
const defaultsFixtureKey = randomUUID();
const privateDocumentValue = randomUUID();

beforeAll(async () => { certificateRoot = await mkdtemp(path.join(tmpdir(), 'nestos-view-certs-')); certificates = path.join(certificateRoot, 'certs'); await createCertificates(certificates, ['127.0.0.1']); });
afterAll(async () => { await rm(certificateRoot, { recursive: true, force: true }); });
beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'nestos-view-'));
    const root = path.join(directory, 'data'), ui = path.join(directory, 'ui'); await mkdir(ui); await writeFile(path.join(ui, 'index.html'), '<title>NestOS</title>');
    backend = await openLocalFSBackend({ rootDir: root, sidecarDir: path.join(directory, 'meta'), createDb: NodeSqliteSidecarDb.open });
    auditEvents.length = 0;
    api = await createApplicationApi(backend, root, { write: event => auditEvents.push(event), close: async () => {} }); server = await secureServers(backend, root, ui, certificates, api); auth = await authenticatedFetch(certificates);
});
afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())); await api.close(); auth.close(); await close(server.server); await backend.close(); await rm(directory, { recursive: true, force: true }); });
async function client(id: string) { const peer = new HttpViewClient(id, server.origin + '/api/application', auth.fetcher); clients.push(peer); return peer.start(); }

it('opens a stable management project and lists its legacy sessions in the workbench', async () => {
    const app = await client('management-project');
    const legacy = await app.backend.superadmin!.createSessionDraft({title: 'Management fixture'});
    const scoped = await app.backend.workbenchView({managementProject: true, initialNavigation: false});
    expect(scoped.scopeProject).toMatchObject({path: SUPERADMIN_PROJECT_PATH, protected: true});
    expect((await app.backend.superadmin!.workbenchProject!()).project.id).toBe(scoped.scopeProject!.project.id);
    const route = projectConversationsPath(SUPERADMIN_PROJECT_PATH);
    const listed = await scoped.browser.fs.driver.getChildren(route);
    expect(listed.some(node => String(node.metadata.navigationTarget).endsWith('/' + legacy.sessionId))).toBe(true);
    expect(await scoped.browser.readDirectory!(route)).toMatchObject({
        project: {path: SUPERADMIN_PROJECT_PATH},
        navigation: {projects: [{path: SUPERADMIN_PROJECT_PATH}]},
    });
    const ordinary = await app.backend.workbenchView({initialNavigation: false});
    // The ordinary workbench includes the protected root for an authorized actor.
    expect((await app.backend.superadmin!.capabilities()).canView).toBe(true);
    expect((await ordinary.browser.fs.driver.getChildren(route)).some(node => String(node.metadata.navigationTarget).endsWith('/' + legacy.sessionId))).toBe(true);
    const files = await scoped.browser.fs.driver.getNode(folderBrowserPath(SUPERADMIN_PROJECT_PATH) + '/@files');
    expect(files?.type).toBe('directory');
    await expect(app.services.projects.removeProjectSource(scoped.scopeProject!)).rejects.toMatchObject({code: 'EACCES'});
    const opened = await app.backend.openManagementSession({sessionId: legacy.sessionId, operationId: 'test-management-open'});
    expect(opened.initial.snapshot.sessionId).toBe(legacy.sessionId);
    await opened.view.dispose();
});

it('correlates batch deletion rejections with the authenticated request', async () => {
    const app = await client('session-deletion-diagnostics');
    const managed = await app.backend.superadmin!.createSessionDraft({title: 'Private deletion fixture'});
    const {lifecycle} = await app.backend.workbenchView({initialNavigation: false});
    const rejected = await lifecycle.requestSessionDeletions!([managed.sessionId, 'missing-session']);
    expect(rejected).toEqual([
        {sessionId: managed.sessionId, state: 'rejected', code: 'EACCES'},
        {sessionId: 'missing-session', state: 'rejected', code: 'ENOENT'},
    ]);
    const request = auditEvents.find(row => row.event === 'application.complete'
        && row.rpcOperations?.includes('SessionLifecycleService.requestSessionDeletions'));
    expect(request).toMatchObject({requestId: expect.any(String), rpcErrorCount: 0});
    const {events} = await app.backend.diagnostics!.query({search: 'session.delete.batch'});
    expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({requestId: request?.requestId, stage: 'project-scope', code: 'EACCES', sessionId: managed.sessionId}),
        expect.objectContaining({requestId: request?.requestId, stage: 'session-metadata', code: 'ENOENT', sessionId: 'missing-session'}),
    ]));
    expect(JSON.stringify(events)).not.toContain('Private deletion fixture');
});

it('hides a management deletion batch before background cleanup and preserves its receipts', async () => {
    const app = await client('management-delete-batch'), port = app.backend.superadmin!;
    const [first, second] = await Promise.all([port.createSessionDraft(), port.createSessionDraft()]);
    const ordinary = await app.services.projects.sessions.create('Ordinary retained', null);
    const ids = [first.sessionId, second.sessionId], target = '/var/lib/sessions/' + first.sessionId;
    const remove = backend.delete.bind(backend);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {release = resolve;});
    const spy = vi.spyOn(backend, 'delete').mockImplementation(async (path, options) => {
        if (path === target) await blocked;
        return remove(path, options);
    });
    try {
        const rows = await port.requestSessionDeletions!([...ids, ordinary]);
        expect(rows).toEqual([...ids.map(sessionId => ({sessionId, state: 'accepted', operationId: expect.any(String)})),
            {sessionId: ordinary, state: 'rejected', code: 'EACCES'}]);
        await vi.waitFor(() => expect(spy.mock.calls.some(([path]) => path === target)).toBe(true));
        expect(await backend.stat(target)).not.toBeNull();
        expect((await port.listSessions()).filter(row => ids.includes(row.sessionId))).toEqual([]);
        expect(await port.requestSessionDeletions!(ids)).toEqual(rows.slice(0, 2));
        expect((await app.services.sessionRepository.getManifest(ordinary)).id).toBe(ordinary);
    } finally {release(); spy.mockRestore();}
    await vi.waitFor(async () => {
        for (const id of ids) await expect(app.services.sessionRepository.getManifest(id)).rejects.toMatchObject({code: 'ENOENT'});
    });
});

it('delivers the tag landing projection in the authenticated view without fetching hidden modules', async () => {
    const peer = new HttpViewClient('prepared-tag-list', server.origin + '/api/application', auth.fetcher);
    clients.push(peer);
    const root = await peer.start({deferEvents: true, initialView: {tagLanding: 'list', documents: [],
        modules: {assistant: 'required', flows: 'required', templates: 'required'}, workbench: {initialNavigation: false}}});
    expect(root.initialView?.initialTags?.rows).toEqual(expect.any(Array));
    expect(root.initialView?.initial).toBeUndefined();
    expect(root.flowLibrary).toEqual([]);
    expect(root.fileTemplates).toEqual({});
    expect(root.modules?.assistant?.value).toEqual({level: 'required', data: {unread: expect.any(Number)}});
});

it('returns the workbench root directory in the authenticated bootstrap', async () => {
    const setup = await client('root-directory-setup');
    await setup.services.projects.create('Visible root project');
    const requests: string[] = [];
    const peer = new HttpViewClient('prepared-root-directory', server.origin + '/api/application', async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    });
    clients.push(peer);
    const view = await peer.start({deferEvents:true, initialView:{resourceId:'/', documents:[], workbench:{initialNavigation:false}}});
    const opening = view.initialView?.conversationWorkbench;
    const navigation = opening?.initialNavigation;
    expect(requests).toEqual(['bootstrap']);
    expect(opening?.resourceId).toBe('/');
    expect(opening?.workbench.chat).toBeUndefined();
    expect(navigation?.navigation?.path).toBe('/');
    expect(navigation?.navigation?.projects.some(project => project.name === 'Visible root project')).toBe(true);
    expect(navigation?.directories).toEqual([expect.objectContaining({path:'/'})]);
    expect(navigation?.nodes.length).toBeGreaterThan(0);
});

it('opens the notes root with the authenticated capability and initial metadata in one request', async () => {
    const setup = await client('notes-startup-setup');
    const files = await setup.services.vfs.openFileSystem(workspaceRoot('notes'));
    await files.driver.createFile({name:'startup-note.md', parentPath:'/', content:'Synthetic note'});
    const favorites = [{path: '/startup-note.md', directory: false}];
    await setup.backend.writeUiDocuments({'notes-workspace.favorites': favorites});
    const requests: string[] = [], url = server.origin + '/api/application', clientId = 'notes-startup';
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher, startup:{read:{documents:['theme'],eventBaseline:true},notesRoot:true}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const opened = await peer.start({prepared, deferEvents:true});
    expect(requests).toEqual(['bootstrap']);
    expect(opened.initialRead?.eventBaseline?.value).toBeDefined();
    expect(opened.initialNotesNavigation?.documents['notes-workspace.favorites']).toEqual(favorites);
    expect(opened.initialNotesNavigation?.directory.nodes).toEqual(expect.arrayContaining([expect.objectContaining({path:'/startup-note.md'})]));
    expect(await opened.initialNotesNavigation?.files.fs.driver.getNode('/startup-note.md')).toMatchObject({type:'file'});
});

it('replays changes on the prepared file scope and releases it after its final listener', async () => {
    const setup = await client('navigation-mutation');
    const files = await setup.services.vfs.openFileSystem(workspaceRoot('notes'));
    const requests: string[] = [], url = server.origin + '/api/application', clientId = 'navigation-observer';
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher, startup: {read: {}, notesRoot: true, observeFiles: true}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const root = await peer.start({prepared, deferEvents: true}), fs = root.initialNotesNavigation!.files.fs;
    await files.driver.createFile({name: 'created.md', parentPath: '/', content: ''});
    const created = vi.fn(), renamed = vi.fn();
    const first = fs.on('node:created', created), last = fs.on('node:renamed', renamed);
    await peer.startDeferredEvents();
    await vi.waitFor(() => expect(created).toHaveBeenCalledOnce());
    first();
    await files.driver.rename('/created.md', 'changed.md');
    await vi.waitFor(() => expect(renamed).toHaveBeenCalledOnce());
    expect(requests).toEqual(['bootstrap']);
    last();
    await vi.waitFor(() => expect(requests).toEqual(['bootstrap', 'call']));
    const next = fs.on('node:created', created);
    await vi.waitFor(() => expect(requests).toContain('bindings'));
    next();
});

it('returns the authorized Kanban catalog in the authenticated bootstrap', async () => {
    const setup = await client('kanban-startup-setup');
    await setup.services.kanban!.create({id:'startup-board',title:'Startup board',scope:{kind:'system'},
        members:[{kind:'human',id:'admin',responsibility:'Manage',roles:['coordinator']}]});
    const requests: string[] = [], url = server.origin + '/api/application', clientId = 'kanban-startup';
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher, startup:{read:{eventBaseline:true,kanbanCatalog:true}}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const opened = await peer.start({prepared, deferEvents:true});
    expect(requests).toEqual(['bootstrap']);
    expect(opened.initialRead?.kanbanCatalog?.value).toEqual(expect.arrayContaining([expect.objectContaining({id:'startup-board'})]));
});

it('adopts an authenticated bootstrap prepared before RPC and SSE without repeating the binding', async () => {
    const posts: string[] = [], url = server.origin + '/api/application';
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({clientId:'early-authenticated', url, fetcher});
    await prepared.packet; expect(posts).toEqual(['bootstrap']);
    const http = new HttpViewClient('early-authenticated', url, fetcher); clients.push(http);
    const root = await http.start({prepared});
    expect(root.backend).toBeDefined();
    expect(posts).toEqual(['bootstrap']);
});

it('queries an explicit Session context catalog through authenticated RPC while preserving another bound queue', async () => {
    const root = await client('context-catalog'), commands = root.services.commandBus;
    const source = await root.services.projects.sessions.create('Context source', null);
    const active = await root.services.projects.sessions.create('Current queue', null);
    await commands.execute('session.bind', {sessionId: active});
    await commands.execute('session.instructions.edit', {action: 'pause', expectedRevision: 0});
    await commands.execute('session.send', {text: 'PRIVATE_CONTEXT_READ_MESSAGE', files: [], agentId: 'default'});
    const before = await commands.execute<SessionInstructionQueue>('session.instructions.get');
    expect(before.paused).toBe(true); expect(before.items).toHaveLength(1);
    expect(await commands.execute('session.context.bindings', {sessionId: source})).toEqual({revision: null, bindings: []});
    await expect(commands.execute('session.context.bindings', {sessionId: source, branchId: 'missing'}))
        .rejects.toMatchObject({code: 'CONTEXT_QUERY_BRANCH_INVALID'});
    expect(await commands.execute('session.get-current-id')).toBe(active);
    expect(await commands.execute('session.instructions.get')).toEqual(before);
    expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_CONTEXT_READ_MESSAGE');
});

it('publishes immutable Agent revisions and reconciles their exact receipt through authenticated RPC', async () => {
    const root = await client('agent-publication'), agents = root.services.agentService;
    await agents.saveAgent({id: 'http-published', name: 'HTTP published', type: 'agent', config: {systemPrompt: 'PRIVATE_HTTP_POLICY'}});
    const state = await agents.getAgentPublicationStatus!('http-published');
    const request = {agentId: 'http-published', operationId: 'publish-http', expectedSourceDigest: state.sourceDigest,
        expectedRevisionDigest: state.draftDigest, expectedPublishedVersion: null};
    expect(await agents.getAgentPublicationReceipt!(request)).toBeNull();
    const first = await agents.publishAgent!(request); expect(first.target.version).toMatch(/^ap1_[a-f0-9]{64}$/);
    await agents.saveAgent({...first.definition, name: 'Unpublished HTTP name', config: {systemPrompt: 'NEW_HTTP_POLICY'}});
    expect(await agents.getAgentPublicationReceipt!(request)).toEqual(first); expect(await agents.publishAgent!(request)).toEqual(first);
    expect(await agents.getAgentRevision!('http-published', first.target.version)).toEqual(first);
    expect((await agents.getAgentPublicationStatus!('http-published')).hasDraftChanges).toBe(true);
    expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_HTTP_POLICY'); expect(JSON.stringify(auditEvents)).not.toContain('NEW_HTTP_POLICY');
});

it('queries a committed publication receipt while the original authenticated write response is still suspended', async () => {
    let release!: () => void, held = false;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const fetcher: typeof fetch = async (url, init) => {
        const request = init?.method === 'POST' ? JSON.parse(String(init.body)) : undefined;
        const response = await auth.fetcher(url, init);
        if (request?.kind === 'call' && request.call?.method === 'publishAgent') {held = true; await gate;}
        return response;
    };
    const peer = new HttpViewClient('held-publication', server.origin + '/api/application', fetcher); clients.push(peer);
    const root = await peer.start(), agents = root.services.agentService;
    await agents.saveAgent({id: 'held-agent', name: 'Held Agent', type: 'agent', config: {}});
    const state = await agents.getAgentPublicationStatus!('held-agent');
    const request = {agentId: 'held-agent', operationId: 'held-publication', expectedSourceDigest: state.sourceDigest,
        expectedRevisionDigest: state.draftDigest, expectedPublishedVersion: null};
    const pending = agents.publishAgent!(request); const finished = vi.fn(); void pending.then(finished);
    try {
        await vi.waitFor(() => expect(held).toBe(true)); expect(finished).not.toHaveBeenCalled();
        const receipt = await agents.getAgentPublicationReceipt!(request);
        expect(receipt?.target.digest).toBe(state.draftDigest); expect(finished).not.toHaveBeenCalled();
        release(); expect(await pending).toEqual(receipt);
    } finally {release(); await pending.catch(() => {});}
});

it('stages generic binary files through authenticated RPC and inspects the immutable original upload', async () => {
    const root = await client('generic-files'), data = new TextEncoder().encode('PRIVATE_FILE_BODY').buffer;
    const identity = {uploadId: '12345678-1234-4123-8123-123456789abc', name: 'private-input.pdf', mimeType: 'application/pdf',
        bytes: data.byteLength, sha256: createHash('sha256').update(new Uint8Array(data)).digest('hex')};
    expect(await root.services.commandBus.execute(InputAssetCommand.Inspect, identity)).toEqual({state: 'missing'});
    const reference = await root.services.commandBus.execute(InputAssetCommand.ImportFile, {...identity, data});
    expect(reference).toEqual({kind: 'input', id: identity.uploadId, mimeType: identity.mimeType, bytes: data.byteLength, sha256: identity.sha256});
    expect(await root.services.commandBus.execute(InputAssetCommand.Inspect, identity)).toEqual({state: 'ready', reference});
    expect(await root.services.commandBus.execute(InputAssetCommand.ImportFile, {...identity, data})).toEqual(reference);
    expect(auditEvents).toContainEqual(expect.objectContaining({rpcCommands: [InputAssetCommand.ImportFile], uploads: [{mimeType: identity.mimeType, bytes: identity.bytes}]}));
    await expect(root.services.commandBus.execute(InputAssetCommand.ImportFile, {...identity, name: 'different.pdf', data}))
        .rejects.toMatchObject({code: 'INPUT_ASSET_CONFLICT'});
    expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_FILE_BODY'); expect(JSON.stringify(auditEvents)).not.toContain(identity.name);
});
it('shares purpose defaults between HTTP settings and toolbox and rejects incompatible models', async () => {
    const root = await client('model-defaults'), service = root.services.agentService;
    await service.saveProvider({ id: 'defaults-test', name: 'Defaults', implementation: 'openai-compatible', apiKey: defaultsFixtureKey, baseURL: 'https://example.test',
        models: [{ id: 'image', name: 'Image', category: 'image', operations: { 'image.generate': {
            inputModalities: ['text'], outputModalities: ['image'], formats: ['png'],
        } } }], media: { 'image.generate': { adapter: 'openai-images' } } });
    await service.saveConnection({ id: 'defaults-image', name: 'Image', providerId: 'defaults-test', tiers: { optimal: 'image' } });
    await root.services.llmDriver.setModelDefault('image.generate', 'defaults-image');
    expect(await service.getModelDefaults()).toEqual({ 'image.generate': 'defaults-image' });
    const view = await root.backend.toolboxView();
    try {
        expect(view.inventory.modelDefaults).toEqual({ 'image.generate': 'defaults-image' });
        expect(view.inventory.connections.get('defaults-image')?.operationModels).toEqual({ 'image.generate': 'Image' });
        expect(JSON.stringify([...view.inventory.connections])).not.toContain(defaultsFixtureKey);
        await expect(service.setModelDefault('chat', 'defaults-image')).rejects.toMatchObject({ code: 'MODEL_DEFAULT_CAPABILITY' });
        await view.resources.setModelDefault('image.generate', null);
        expect(await root.services.llmDriver.getModelDefaults()).toEqual({});
    } finally { await view.dispose(); }
});
it('transports durable instruction queue edits and rejects stale client versions', async () => {
    const root = await client('instruction-queue');
    const id = await root.services.projects.sessions.create('Queued HTTP session', null);
    const commands = root.services.commandBus;
    await commands.execute('session.bind', { sessionId: id });
    await commands.execute('session.instructions.edit', { action: 'pause', expectedRevision: 0 });
    const a = await commands.execute('session.send', { text: 'first queued', files: [], agentId: 'default' });
    const b = await commands.execute('session.send', { text: 'second queued', files: [], agentId: 'default' });
    let queue = await commands.execute<SessionInstructionQueue>('session.instructions.get');
    expect(queue.items.map(item => item.text)).toEqual(['first queued', 'second queued']);
    expect(queue).not.toHaveProperty('accepted');
    await expect(commands.execute('session.instructions.edit', { action: 'remove', id: a, expectedRevision: 0 })).rejects.toMatchObject({ code: 'QUEUE_CONFLICT' });
    queue = await commands.execute<SessionInstructionQueue>('session.instructions.edit', { action: 'reorder', ids: [b, a], expectedRevision: queue.revision });
    queue = await commands.execute<SessionInstructionQueue>('session.instructions.edit', { action: 'merge', ids: [a, b], expectedRevision: queue.revision });
    expect(queue.items).toHaveLength(1); expect(queue.items[0].text).toBe('second queued\n\nfirst queued');
    await commands.execute('session.instructions.edit', { action: 'remove', id: b, expectedRevision: queue.revision });
    await vi.waitFor(() => expect(root.services.sessionManager.getSnapshot().instructionQueue?.items).toEqual([]));
});
it('keeps staged image references valid across the authenticated command transport', async () => {
    const root = await client('image-upload');
    const url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO9sAAAAASUVORK5CYII=';
    const asset = await root.services.commandBus.execute(InputAssetCommand.Import, {url});
    expect(validFlowImages([{type: 'image', source: {type: 'asset', asset}}], {mimeTypes: ['image/png']})).toBe(true);
    expect(await root.services.commandBus.execute(InputAssetCommand.Read, {reference: asset})).toBe(url);
    expect(auditEvents).toContainEqual(expect.objectContaining({event: 'application.complete', rpcCommands: [InputAssetCommand.Import],
        rpcErrorCount: 0, uploads: [{mimeType: 'image/png', bytes: (asset as {bytes: number}).bytes}]}));
    await expect(root.services.commandBus.execute(InputAssetCommand.Import, {url: 'data:image/svg+xml;base64,AQID'})).rejects.toMatchObject({code: 'INPUT_ASSET_FORMAT'});
    expect(auditEvents).toContainEqual(expect.objectContaining({event: 'application.complete', rpcCommands: [InputAssetCommand.Import],
        rpcErrorCount: 1, rpcErrorCodes: ['INPUT_ASSET_FORMAT']}));
    expect(JSON.stringify(auditEvents)).not.toContain(url); expect(JSON.stringify(auditEvents)).not.toContain('AQID');
});
it('uses one authenticated application transport for user files and backend commands', async () => {
    const root = await client('reader'), fs = await root.services.vfs.openFileSystem('/home/admin/notes');
    const file = await fs.driver.createFile({ name: 'http.md', parentPath: '/' }); await fs.driver.writeContent(file.path, '# HTTP');
    expect(await fs.driver.exists(file.path)).toBe(true);
    await fs.driver.writeContent(file.path, ' append', { mode: 'append' });
    expect(await fs.driver.readContent(file.path, { encoding: 'utf-8' })).toBe('# HTTP append');
    expect(await root.services.digitalTwin!.snapshot()).toHaveProperty('settings');
    expect(root.flowLibrary.length).toBeGreaterThan(0);
    expect((await auth.fetcher(server.origin + '/api/vfs', { method: 'POST', body: '{}' })).status).toBe(403);
});
it('keeps browser bindings separate while both views share the same persisted backend', async () => {
    const first = await client('one'), second = await client('two');
    const id1 = await first.services.projects.sessions.create('First', null), id2 = await second.services.projects.sessions.create('Second', null);
    await first.services.commandBus.execute('session.bind', { sessionId: id1 });
    await second.services.commandBus.execute('session.bind', { sessionId: id2 });
    expect(first.services.sessionManager.getSnapshot().sessionId).toBe(id1);
    expect(second.services.sessionManager.getSnapshot().sessionId).toBe(id2);
    expect(await second.services.sessionRepository.getManifest(id1)).toHaveProperty('title', 'First');
});

it('opens independent cold views in one call and replays changes between the baseline and observation registration', async () => {
    const a = await client('opened-one'), b = await client('opened-two');
    const one = await a.services.projects.sessions.create('First view', null), two = await b.services.projects.sessions.create('Second view', null);
    const options = (id: string) => ({documents: ['theme'], taskAttachmentKey: 'ui.privileged.active-task',
        workbench: {initialSessionId: id, chatControls: true, initialNavigation: false}});
    const [first, second] = await Promise.all([a.backend.openView(options(one)), b.backend.openView(options(two))]);
    expect(first.initial?.snapshot.sessionId).toBe(one); expect(second.initial?.snapshot.sessionId).toBe(two);
    await b.services.projects.sessions.rename(one, 'Changed before observation');
    const events: import('@nestos/app-contracts/services').ApplicationViewEvent[] = [];
    const stop = await first.observation.observeView(first.cursor, event => events.push(event));
    await vi.waitFor(() => expect(events.some(event => event.topic === 'repository' && event.value?.sessionId === one)).toBe(true));
    expect(events[0].sequence).toBe(first.cursor + 1);
    expect(a.services.sessionManager.getSnapshot().sessionId).toBe(one);
    stop(); await first.dispose();
    expect(b.services.sessionManager.getSnapshot().sessionId).toBe(two);
    await b.services.projects.sessions.rename(two, 'Second still usable'); await second.dispose();
});
it('opens, activates and observes in one handshake, reuses cached DTOs across clients and preserves independent bindings', async () => {
    const seed = await client('handshake-seed'), a = await seed.services.projects.sessions.create('One', null), b = await seed.services.projects.sessions.create('Two', null);
    let saved: string | null = null;
    const storage = {read: () => saved, write: (value: string) => {saved = value;}};
    const posts: string[] = [], sizes: number[] = [];
    const fetcher: typeof fetch = async (url, init) => {
        const request = init?.method === 'POST' ? JSON.parse(String(init.body)) : undefined;
        if (request) posts.push(request.kind);
        const response = await auth.fetcher(url, init);
        if (request?.kind === 'bootstrap') {
            expect(response.headers.get('server-timing')).toMatch(/^view;dur=\d+, bootstrap;dur=\d+, open;dur=\d+, encode;dur=\d+, pack;dur=\d+$/);
            sizes.push((await response.clone().arrayBuffer()).byteLength);
        }
        return response;
    };
    const open = async (name: string, id: string) => {
        const http = new HttpViewClient(name, server.origin + '/api/application', fetcher); clients.push(http);
        return http.start({snapshots: new SnapshotCache(storage), initialView: {documents: ['theme'], taskAttachmentKey: 'ui.privileged.active-task',
            workbench: {initialSessionId: id, initialNavigation: false, chatControls: true}}});
    };
    const first = await open('handshake-one', a), second = await open('handshake-two', b);
    expect(posts).toEqual(['bootstrap', 'bootstrap']);
    expect(first.initialView?.initial?.snapshot.sessionId).toBe(a); expect(second.initialView?.initial?.snapshot.sessionId).toBe(b);
    expect(sizes[1]).toBeLessThan(sizes[0] * 0.7);
    const received = vi.fn(), stop = await first.initialView!.observation.observeView(first.initialView!.cursor, received);
    await seed.services.projects.sessions.rename(a, 'Changed after handshake');
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.objectContaining({topic: 'repository', value: expect.objectContaining({sessionId: a})})));
    stop(); await first.initialView!.dispose();
    expect(await first.backend.readUiDocuments(['theme'])).toBeTypeOf('object');
    expect(second.services.sessionManager.getSnapshot().sessionId).toBe(b);
    console.log('[Handshake cache bytes]', {cold: sizes[0], warm: sizes[1], openingPosts: posts.slice(0, 2)});
});
it('returns a usable project composer in the authenticated startup response', async () => {
    const {folderBrowserPath} = await import('@nestos/app-contracts');
    const seed = await client('composer-seed');
    const project = await seed.services.projects.create('Composer startup');
    const resourceId = folderBrowserPath(project.path) + '/@new';
    const posts: string[] = [];
    const fetcher: typeof fetch = (url, init) => {
        if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(url, init);
    };
    const http = new HttpViewClient('composer-startup', server.origin + '/api/application', fetcher); clients.push(http);
    const root = await http.start({initialView: {resourceId, documents: [], workbench: {initialNavigation: false}}});
    const opening = root.initialView!.conversationWorkbench!;
    expect(opening.resourceId).toBe(resourceId);
    expect(opening.draft).toMatchObject({project: {project: {id: project.project.id}},
        composer: {id: expect.any(String), initialData: '', save: expect.any(Function)}});
    expect(posts).toEqual(['bootstrap']);
    expect(root.services.sessionManager.getSnapshot().sessionId).toBeFalsy();
    const draftId = opening.draft!.composer.id!;
    await expect(opening.prepareDraftSession!('wrong-draft')).rejects.toMatchObject({code: 'ECONFLICT'});
    const prepared = await opening.prepareDraftSession!(draftId, {data: '{}'});
    expect(prepared).toMatchObject({sessionId: draftId, view: {manifest: {id: draftId}}});
    expect(root.services.sessionManager.getSnapshot().sessionId).toBeFalsy();
    const initial = await prepared.view.activate('main', {taskAttachmentKey: 'ui.privileged.active-task'});
    expect(initial).toMatchObject({sessionId: draftId, targets: {entries: expect.any(Array)}, independentCalls: [],
        skills: [], taskAttachment: {pendingTaskIds: []}, instructionQueue: {sessionId: draftId}});
    await prepared.view.dispose();
    await root.initialView!.dispose();
});

it('uses backend draft creation and navigation projections across browsers with an awaited refresh barrier', async () => {
    const first = await client('draft-writer'), second = await client('navigation-reader');
    const project = await first.services.projects.create('Shared project');
    const id = await first.backend.createSessionDraft({ title: 'Quoted document', inputText: 'Keep the original draft', source: { projectFolder: project.path } });
    expect((await second.services.sessionRepository.getUIState(id))?.branchDrafts?.main?.inputText).toBe('Keep the original draft');
    const navigation = await second.services.projects.navigation({ path: '/' + id });
    expect(navigation.project?.project.id).toBe(project.project.id); expect(navigation.loadPaths).toHaveLength(1);
    expect((second.services as any).acquireConversation).toBeUndefined();
    const view = await second.backend.workbenchView({ initialNavigation: false });
    try {
        const refreshed = view.browser.invalidateNavigation(); expect(refreshed).toBeInstanceOf(Promise); await refreshed;
        expect((await view.browser.fs.driver.getChildren(navigation.loadPaths[0])).map(row => row.metadata.title)).toContain('Quoted document');
        expect((await second.backend.sessionTasks(id)).items).toEqual([]);
    } finally { await view.browser.dispose(); }
});
it('repairs a missing cached DTO by reading the prepared handshake without reopening the Session', async () => {
    const source = await client('repair-source'), id = await source.services.projects.sessions.create('Repair target', null);
    const posts: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
        const request = init?.method === 'POST' ? JSON.parse(String(init.body)) : undefined;
        if (request) posts.push(request.kind);
        const response = await auth.fetcher(url, init);
        if (request?.kind !== 'bootstrap') return response;
        const packet = await response.json(); delete packet.cache[Object.keys(packet.cache)[0]];
        return Response.json(packet);
    };
    const http = new HttpViewClient('repair', server.origin + '/api/application', fetcher); clients.push(http);
    const root = await http.start({initialView: {documents: [], workbench: {initialSessionId: id, initialNavigation: false}}});
    expect(root.initialView?.initial?.snapshot.sessionId).toBe(id);
    expect(posts).toEqual(['bootstrap', 'bootstrap-data']);
    expect(root.services.sessionManager.getSnapshot().sessionId).toBe(id);
});
it('rejects incompatible protocols, forged capabilities and cross-origin commands', async () => {
    const post = (body: object, headers: object = {}) => auth.fetcher(server.origin + '/api/application', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    expect((await post({ kind: 'bootstrap', clientId: 'bad', version: 999 })).status).toBe(400);
    expect((await post({ kind: 'bootstrap', clientId: 'old', version: RPC_VERSION - 1 })).status).toBe(400);
    expect((await post({ kind: 'bootstrap', clientId: 'bad', version: RPC_VERSION }, { Origin: 'https://evil.example' })).status).toBe(403);
    const result = await post({ kind: 'call', clientId: 'bad', version: RPC_VERSION, call: { target: 'server:99999', method: 'execute', args: [] } });
    expect(await result.json()).toHaveProperty('error.code', 'ECAPABILITY');
});
it('batches parallel queries and subscription bindings without batching business commands', async () => {
    const requests: Array<{ kind: string; calls?: unknown[] }> = [];
    const fetcher: typeof fetch = async (input, init) => {
        if (typeof init?.body === 'string') requests.push(JSON.parse(init.body));
        return auth.fetcher(input, init);
    };
    const peer = new HttpViewClient('batched', server.origin + '/api/application', fetcher); clients.push(peer);
    const root = await peer.start(); requests.length = 0;
    await Promise.all([root.services.projects.list(), root.services.digitalTwin!.getSettings()]);
    expect(requests).toHaveLength(2); expect(requests.every(request => request.kind === 'queries' && request.calls?.length === 1)).toBe(true);
    const unsubscribe = [root.services.agentService.onChange(() => {}), root.services.projects.subscribeChanges(() => {})];
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(requests.filter(request => request.kind === 'bindings')).toHaveLength(2);
    unsubscribe.forEach(release => release());
    const ref = await peer.peer.expose(root.services.commandBus) as { $ref: string };
    const rejected = await auth.fetcher(server.origin + '/api/application', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'queries', clientId: 'batched', version: RPC_VERSION, calls: [{ target: ref.$ref, method: 'execute', args: ['session.bind', {}] }] }) });
    expect(rejected.status).toBe(400);
});
it('transfers raw file bytes through view-scoped handles and retains write authorization', async () => {
    const requests: Array<{ url: string; bodyBytes?: number }> = [];
    const fetcher: typeof fetch = async (input, init) => {
        requests.push({ url: String(input), bodyBytes: init?.body instanceof ArrayBuffer ? init.body.byteLength : undefined });
        return auth.fetcher(input, init);
    };
    const peer = new HttpViewClient('binary', server.origin + '/api/application', fetcher); clients.push(peer);
    const root = await peer.start({deferEvents:true}), fs = await root.services.vfs.openFileSystem('/home/admin/notes');
    const node = await fs.driver.createFile({ name: '字节.bin', parentPath: '/' }); requests.length = 0;
    const bytes = new Uint8Array(256 * 1024); bytes[0] = 128; bytes[bytes.length - 1] = 255;
    const written = vi.fn(), read = vi.fn();
    await fs.driver.writeContent(node.path, bytes.buffer, { onRevision: written }); expect(written).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(await fs.driver.readContent(node.path, { encoding: 'binary', onRevision: read }))).toEqual(bytes);
    expect(read).toHaveBeenCalledTimes(1);
    expect(requests.filter(request => request.url.includes('/files?')).map(request => request.bodyBytes)).toEqual([bytes.byteLength, undefined]);
    expect(requests.some(request => request.url.includes('/events'))).toBe(false);
    expect(auditEvents).toContainEqual(expect.objectContaining({event:'file.transfer', operation:'file.write', stage:'storage',
        result:'success', bytes:bytes.byteLength, requestId:expect.any(String)}));
    await expect(fs.driver.writeContent(node.path, bytes.buffer, { expectedVersion: (await fs.driver.getNode(node.path))!.version + 1 })).rejects.toMatchObject({ code: 'ECONFLICT' });
    const etc = await root.services.vfs.openFileSystem('/etc');
    await expect(etc.driver.writeContent('/llm/providers.seq', bytes.buffer)).rejects.toThrow();
    const ref = await peer.peer.expose(fs.driver) as { $ref: string };
    const wrongView = await auth.fetcher(server.origin + `/api/application/files?clientId=other&version=${RPC_VERSION}`, { method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-View-Call': encodeURIComponent(JSON.stringify({ target: ref.$ref, method: 'readContent', args: [node.path] })) } });
    expect(wrongView.status).toBe(400);
});
it('reports a file write rejected before storage on an expired view and never replays it', async () => {
    const fetcher = vi.fn(auth.fetcher), disconnected = vi.fn();
    const url = server.origin + '/api/application', clientId = 'expired-file-write';
    const peer = new HttpViewClient(clientId, url, fetcher, disconnected); clients.push(peer);
    const root = await peer.start({deferEvents:true}), fs = await root.services.vfs.openFileSystem('/home/admin/notes');
    const file = await fs.driver.createFile({name:'expired.md', parentPath:'/', content:'original'});
    await auth.fetcher(url, {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({kind:'close', clientId, version:RPC_VERSION})});

    const revision = vi.fn();
    const edits = new TextEncoder().encode('未保存的编辑').buffer;
    await expect(fs.driver.writeContent(file.path, edits, {onRevision:revision})).rejects.toMatchObject({
        viewReason:'VIEW_NOT_FOUND', code:'ECAPABILITY', outcome:'not-started', requestId:expect.any(String),
    });
    await expect(fs.driver.writeContent(file.path, edits)).rejects.toMatchObject({outcome:'not-started'});
    expect(disconnected).toHaveBeenCalledOnce();
    expect(revision).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.filter(([input]) => String(input).includes('/files?'))).toHaveLength(1);
    expect(auditEvents).toContainEqual(expect.objectContaining({event:'file.transfer', operation:'file.write', stage:'view',
        result:'failure', code:'VIEW_NOT_FOUND'}));
    const fresh = await client('fresh-file-inspection');
    const notes = await fresh.services.vfs.openFileSystem('/home/admin/notes');
    expect(await notes.driver.readContent(file.path, {encoding:'utf-8'})).toBe('original');
});
it('verifies a committed editor save through HTTPS after its response is lost', async () => {
    const {recoverFileSave} = await import('../../../ui/app-shell/src/browser/file-save-recovery');
    const calls: string[] = [];
    let loseReply = true;
    const fetcher: typeof fetch = async (input, init) => {
        const response = await auth.fetcher(input, init);
        if (!String(input).includes('/files?')) return response;
        const method = init?.body ? 'write' : 'read';
        calls.push(method);
        if (method === 'write' && loseReply) {
            loseReply = false;
            await response.arrayBuffer();
            throw Object.assign(new TypeError('Connection interrupted'), {clientRequestId:'lost-file-save'});
        }
        return response;
    };
    const peer = new HttpViewClient('editor-save', server.origin + '/api/application', fetcher); clients.push(peer);
    const root = await peer.start({deferEvents:true}), fs = await root.services.vfs.openFileSystem('/home/admin/notes');
    const file = await fs.driver.createFile({name:'save.md', parentPath:'/', content:'a'.repeat(7961)});
    let revision: string | undefined;
    const read = async (path: string, onRevision: (value?: string) => void) =>
        new TextDecoder().decode(await fs.driver.readContent(path, {encoding:'binary', onRevision}));
    const initial = await read(file.path, value => {revision = value;});
    const confirmed = vi.fn();
    const host = recoverFileSave({toggleSidebar() {}, navigate:async()=>{},
        async saveContent(path, content) {
            await fs.driver.writeContent(path, new TextEncoder().encode(content).buffer, {ifRevision:revision, onRevision:value => {revision = value;}});
        },
        async reloadContent(path, accept) {
            let latest: string | undefined;
            if (await accept(await read(path, value => {latest = value;}))) revision = latest;
        },
    }, {path:file.path, content:initial}, confirmed, () => {});
    const save = host.saveContent!, edit = 'b'.repeat(7961), started = performance.now();
    calls.length = 0;
    await save(file.path, initial);
    expect(calls).toEqual([]);
    await save(file.path, edit);
    const durationMs = performance.now() - started;
    expect(calls).toEqual(['write','read']);
    expect(durationMs).toBeLessThan(5000);
    expect(confirmed).toHaveBeenCalledExactlyOnceWith(edit);
    await save(file.path, edit);
    await save(file.path, 'c'.repeat(7961));
    expect(calls).toEqual(['write','read','write']);
    console.info('HTTPS editor save recovery', {durationMs, logicalCalls:2, httpRequests:2, bytes:7961});
});
it('updates another browser configuration cache after a backend change without requiring a local subscription', async () => {
    const first = await client('writer'), second = await client('observer');
    await first.services.agentService.saveProvider({ id: 'shared', name: 'Shared', implementation: 'openai-compatible', baseURL: 'https://example.test', models: [] });
    await vi.waitFor(() => expect(second.services.agentService.getProvider('shared')?.name).toBe('Shared'));
});

it('repairs an SSE patch after a lost write response without replaying the write or affecting another tab', async () => {
    const requests: string[] = [], faults = vi.fn(), url = server.origin + '/api/application';
    let targets: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
        const response = await auth.fetcher(input, init);
        if (!init?.body) return response;
        const request = JSON.parse(String(init.body));
        requests.push(request.kind);
        if (request.kind === 'updates-sync') targets = request.targets;
        if (request.call?.method === 'saveProvider') {
            const reply = await response.json();
            expect(JSON.stringify(reply.updates)).toContain('$patch');
            throw new TypeError('Write reply lost after commit');
        }
        return response;
    };
    const peer = new HttpViewClient('lost-write-reply', url, fetcher, undefined, faults); clients.push(peer);
    const root = await peer.start(), other = await client('other-tab');
    const provider = {id: 'shared', name: 'Initial', implementation: 'openai-compatible' as const, baseURL: 'https://example.test', models: []};
    await other.services.agentService.saveProvider(provider);
    await vi.waitFor(() => expect(root.services.agentService.getProvider('shared')?.name).toBe('Initial'));
    await expect(root.services.agentService.saveProvider({...provider, name: 'Lost reply'})).rejects.toMatchObject({outcome:'unknown'});
    await other.services.agentService.saveProvider({...provider, name: 'Latest'});
    await vi.waitFor(() => expect(root.services.agentService.getProvider('shared')?.name).toBe('Latest'), {timeout:3000});
    expect(requests.filter(kind => kind === 'updates-sync')).toHaveLength(1);
    expect(faults).not.toHaveBeenCalled();
    expect(auditEvents.filter(event => event.rpcOperations?.includes('IAgentManagementService.saveProvider'))).toHaveLength(3);
    expect(auditEvents).toContainEqual(expect.objectContaining({event:'view.update.sync', result:'success', count:targets.length}));
    const denied = await auth.fetcher(url, {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({kind:'updates-sync', clientId:'other-tab', version:RPC_VERSION, targets})});
    expect(denied.headers.get('X-NestOS-View-Expiry-Code')).toBe('VIEW_SNAPSHOT_UNAVAILABLE');
    expect(await denied.json()).not.toHaveProperty('updates');
    expect(other.services.agentService.getProvider('shared')?.name).toBe('Latest');
});

it.each(['normal','lost','expired'] as const)('reads large updates over authenticated HTTP without replaying the write (%s)', async mode => {
    const requests: string[] = [], frameSizes: number[] = [], readIds: string[] = []; let buffer = '', skipRead = mode !== 'normal';
    const fetcher: typeof fetch = async (input, init) => {
        const update = new URL(String(input)).searchParams.get('update');
        if (update) {
            expect(init?.method).toBe('GET'); requests.push('updates-read'); readIds.push(update);
            if (skipRead) {
                skipRead = false;
                if (mode === 'lost') throw new TypeError('Prepared read lost');
                return new Response(null, {status: 404});
            }
        }
        if (init?.body) {
            const request = JSON.parse(String(init.body));requests.push(request.kind);
        }
        const response = await auth.fetcher(input, init);
        if (!String(input).includes('/events?')) return response;
        const decoder = new TextDecoder();
        return new Response(response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({transform(chunk, controller) {
            buffer += decoder.decode(chunk, {stream: true}); let end: number;
            while ((end = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
                frameSizes.push(Buffer.byteLength(frame));
            }
            controller.enqueue(chunk);
        }})), {headers: response.headers});
    };
    const errors = vi.fn(), disconnected = vi.fn(), peer = new HttpViewClient('large-update-reader', server.origin + '/api/application', fetcher, disconnected, errors); clients.push(peer);
    const observer = await peer.start(), writer = await client('large-update-writer'), text = 'large-description '.repeat(10000);
    await writer.services.agentService.saveProvider({id: 'large-update', name: 'Large',
        implementation: 'openai-compatible', baseURL: 'https://example.test', models: [{id: 'model', name: text}]});
    await vi.waitFor(() => expect(observer.services.agentService.getProvider('large-update')?.models[0].name).toBe(text), {timeout: 5000});
    expect(requests).toContain('updates-read'); expect(Math.max(...frameSizes)).toBeLessThan(64 * 1024);
    expect(errors).not.toHaveBeenCalled();
    expect(disconnected).toHaveBeenCalledTimes(mode === 'lost' ? 1 : 0);
    if (mode === 'lost') expect(readIds[1]).toBe(readIds[0]);
    if (mode === 'expired') expect(requests).toContain('updates-sync');
    expect(auditEvents.filter(event => event.rpcOperations?.includes('IAgentManagementService.saveProvider'))).toHaveLength(1);
    if (mode !== 'expired') expect(auditEvents).toContainEqual(expect.objectContaining({event: 'view.update.read', stage: 'read', result: 'success', requestId: expect.any(String)}));
    const query = new URLSearchParams({clientId: 'large-update-writer', version: String(RPC_VERSION), update: readIds[0]});
    const denied = await auth.fetcher(server.origin + '/api/application?' + query);
    expect(denied.status).toBe(400); expect(denied.headers.get('X-NestOS-View-Expired')).toBe('1');
});

it.each(['queries', 'file'])('marks an expired %s view without creating a replacement or executing its operation', async kind => {
    const root = await client('expired'), fs = await root.services.vfs.openFileSystem('/home/admin/notes');
    const peer = clients.at(-1)!, ref = await peer.peer.expose(fs.driver) as { $ref: string };
    const closeResponse = await auth.fetcher(server.origin + '/api/application', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'close', clientId: 'expired', version: RPC_VERSION }) });
    expect(closeResponse.status).toBe(200);
    const response = kind === 'file'
        ? await auth.fetcher(server.origin + `/api/application/files?clientId=expired&version=${RPC_VERSION}`, { method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream', 'X-View-Call': encodeURIComponent(JSON.stringify({ target: ref.$ref, method: 'readContent', args: ['/missing'] })) } })
        : await auth.fetcher(server.origin + '/api/application', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'queries', clientId: 'expired', version: RPC_VERSION, calls: [{ target: ref.$ref, method: 'getNode', args: ['/'] }] }) });
    expect(response.status).toBe(400); expect(response.headers.get('X-NestOS-View-Expired')).toBe('1');
    expect(await response.json()).toHaveProperty('error.code', 'ECAPABILITY');
});

it('records registered RPC names and batch size without recording UI document content or names', async () => {
    const root = await client('diagnostic');
    await root.backend.writeUiDocuments({ 'private-document-name': { secret: privateDocumentValue } });
    await root.backend.readUiDocuments(['private-document-name']);
    const writes = auditEvents.filter(event => event.rpcOperations?.includes('ApplicationBackend.writeUiDocuments'));
    expect(writes).toHaveLength(1); expect(writes[0]).toMatchObject({ rpcKind: 'call', rpcBatchSize: 1 });
    await vi.waitFor(() => expect(server.events.find(event => event.event==='request.complete'&&event.requestId === writes[0].requestId)).toMatchObject({
        bodyBytes: expect.any(Number),bodyChunks:expect.any(Number),bodyFirstByteMs:expect.any(Number),bodyReceiveMs:expect.any(Number),bodyParseMs:expect.any(Number),
        bodyReadMs: expect.any(Number), viewReadyMs: expect.any(Number), rpcMs: expect.any(Number), responseFlushMs: expect.any(Number),
    }));
    expect(JSON.stringify(auditEvents)).not.toContain('private-document');
    expect(JSON.stringify(auditEvents)).not.toContain(privateDocumentValue);
    await Promise.all([root.services.projects.list(), root.services.digitalTwin!.getSettings()]);
    for (const operation of ['ProjectService.list', 'DigitalTwinService.getSettings'])
        expect(auditEvents).toContainEqual(expect.objectContaining({rpcKind: 'queries', rpcBatchSize: 1, rpcOperations: [operation]}));
});

it('resumes the same view and replays missed configuration updates and callbacks once', async () => {
    let online = true, disconnect!: () => void;
    const heads: Array<string | null> = [];
    const requests: string[] = [], restored = vi.fn(), disconnected = vi.fn(), changed = vi.fn();
    const fetcher: typeof fetch = async (input, init) => {
        requests.push(init?.body ? JSON.parse(String(init.body)).kind : String(input));
        if (!online) throw new TypeError('Offline');
        const response = await auth.fetcher(input, init);
        if (!String(input).includes('/events?')) return response;
        if (String(input).includes('&after=')) heads.push(response.headers.get('X-NestOS-View-Head'));
        const pipe = new TransformStream<Uint8Array>(), abort = new AbortController(); disconnect = () => abort.abort();
        void response.body!.pipeTo(pipe.writable, {signal: abort.signal}).catch(() => {});
        return new Response(pipe.readable, {headers: response.headers});
    };
    const peer = new HttpViewClient('resume', server.origin + '/api/application', fetcher, disconnected, undefined, restored); clients.push(peer);
    const first = await peer.start(), writer = await client('resume-writer');
    const stop = first.services.agentService.onChange(changed);
    await vi.waitFor(() => expect(requests).toContain('bindings'));
    online = false; disconnect();
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce());
    await writer.services.agentService.saveProvider({id: 'missed', name: 'During interruption', implementation: 'openai-compatible', baseURL: 'https://example.test', models: []});
    await new Promise(resolve => setTimeout(resolve, 40));
    online = true; peer.retryConnection();
    await vi.waitFor(() => expect(restored).toHaveBeenCalledOnce());
    expect(first.services.agentService.getProvider('missed')?.name).toBe('During interruption');
    expect(changed).toHaveBeenCalledOnce();
    expect(heads).toEqual([expect.stringMatching(/^[1-9][0-9]*$/)]);
    expect(requests.filter(request => request === 'bootstrap')).toHaveLength(1);
    expect(requests.some(request => request.includes('&after='))).toBe(true); stop();
});

it('stops old-handle requests after the view expires, including binary file requests', async () => {
    const fetcher = vi.fn(auth.fetcher), disconnected = vi.fn();
    const peer = new HttpViewClient('lost-view', server.origin + '/api/application', fetcher, disconnected); clients.push(peer);
    const root = await peer.start(), fs = await root.services.vfs.openFileSystem('/home/admin/notes');
    await auth.fetcher(server.origin + '/api/application', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({kind: 'close', clientId: 'lost-view', version: RPC_VERSION})});
    await vi.waitFor(() => expect(disconnected.mock.calls.some(([error]) => error instanceof ViewExpiredError)).toBe(true));
    const count = fetcher.mock.calls.length;
    await expect(root.services.projects.list()).rejects.toMatchObject({code: 'ECAPABILITY'});
    await expect(fs.driver.readContent('/missing', {encoding: 'binary'})).rejects.toMatchObject({code: 'ECAPABILITY'});
    await expect(root.services.projects.sessions.create('Never sent', null)).rejects.toMatchObject({code: 'ECAPABILITY'});
    expect(fetcher).toHaveBeenCalledTimes(count);
    const response = await auth.fetcher(server.origin + `/api/application/events?clientId=lost-view&after=0&version=${RPC_VERSION}`);
    expect(response.status).toBe(400); expect(response.headers.get('X-NestOS-View-Expired')).toBe('1');
});

it('retains a disconnected view for five minutes and correlates its idle release with expiry', async () => {
    const url = server.origin + '/api/application', clientId = 'idle-retention';
    const bootstrap = await auth.fetcher(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({kind: 'bootstrap', clientId, version: RPC_VERSION})});
    expect(bootstrap.ok).toBe(true);
    await bootstrap.json();
    const resume = () => auth.fetcher(`${url}/events?clientId=${clientId}&after=0&version=${RPC_VERSION}`);
    const detach = async (stream: Response, count: number) => {
        expect(stream.ok).toBe(true);
        await stream.body!.cancel();
        await vi.waitFor(() => expect(server.events.filter(row => row.event === 'request.aborted'
            && row.route === '/api/application/events')).toHaveLength(count));
    };
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
        const first = await resume();
        now += 10 * 60_000;
        await api['views']['releaseIdle']();
        expect(auditEvents.some(row => row.event === 'view.released')).toBe(false);
        await detach(first, 1);
        now += 3 * 60_000;
        await api['views']['releaseIdle']();
        const activity = await auth.fetcher(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({kind: 'bootstrap-data', clientId, version: RPC_VERSION})});
        expect(activity.ok).toBe(true);
        await activity.body?.cancel();
        now += 2 * 60_000 + 1;
        await api['views']['releaseIdle']();
        await detach(await resume(), 2);
        now += 5 * 60_000;
        await api['views']['releaseIdle']();
        expect(auditEvents.some(row => row.event === 'view.released')).toBe(false);
        now++;
        await api['views']['releaseIdle']();
        const expired = await resume();
        expect(expired.headers.get('X-NestOS-View-Expiry-Code')).toBe('VIEW_NOT_FOUND');
        await expired.body?.cancel();
        const release = auditEvents.find(row => row.event === 'view.released');
        expect(release).toMatchObject({code: 'VIEW_IDLE_EXPIRED', idleMs: 5 * 60_000 + 1, viewTag: expect.stringMatching(/^[0-9a-f]{16}$/)});
        expect(auditEvents.find(row => row.event === 'view.expired')?.viewTag).toBe(release?.viewTag);
    } finally {clock.mockRestore();}
});

it('does not replay a command whose response was lost and confirms recovery through a later read', async () => {
    let loseResponse = false, writes = 0;
    const restored = vi.fn(), fetcher: typeof fetch = async (input, init) => {
        const response = await auth.fetcher(input, init);
        if (loseResponse && init?.body && JSON.parse(String(init.body)).kind === 'call') {
            writes++; loseResponse = false; await response.body?.cancel(); throw new TypeError('Response lost');
        }
        return response;
    };
    const peer = new HttpViewClient('unknown-outcome', server.origin + '/api/application', fetcher, () => {}, undefined, restored); clients.push(peer);
    const root = await peer.start(); loseResponse = true;
    await expect(root.services.projects.sessions.create('Create only once', null)).rejects.toMatchObject({code: 'HTTP_CONNECTION_LOST'});
    expect(writes).toBe(1);
    const {sessions} = await root.services.projects.sessions.navigation();
    await vi.waitFor(() => expect(restored).toHaveBeenCalledOnce());
    expect(sessions.filter(session => session.title === 'Create only once')).toHaveLength(1);
});

it('keeps the authenticated event stream open when an isolated directory query loses its request', async () => {
    let loseRead = true, subscriptions = 0, reads = 0;
    const disconnected = vi.fn(), restored = vi.fn();
    const fetcher: typeof fetch = async (input, init) => {
        if (String(input).includes('/events?')) subscriptions++;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (body?.kind === 'queries' && body.calls.some((call: {method: string}) => call.method === 'forFolder')) {
            reads++;if (loseRead) {loseRead = false;throw new TypeError('Isolated request failed');}
        }
        return auth.fetcher(input, init);
    };
    const peer = new HttpViewClient('isolated-query', server.origin + '/api/application', fetcher, disconnected, undefined, restored);clients.push(peer);
    const root = await peer.start();
    await root.services.projects.forFolder('/');
    expect(reads).toBe(2);expect(subscriptions).toBe(1);
    expect(disconnected).toHaveBeenCalledOnce();expect(restored).toHaveBeenCalledOnce();
    expect(auditEvents.filter(event => event.rpcOperations?.includes('ProjectService.forFolder'))).toHaveLength(1);
});

it('reads committed Flow artifacts and byte pages through the authenticated application RPC', async () => {
    const root = await client('execution-artifacts'), commands = root.services.commandBus;
    const sessionId = await root.services.projects.sessions.create('Artifact RPC', null);
    await commands.execute('session.bind', {sessionId});
    const flow: FlowDraft = {id: 'artifact-rpc' as never, name: 'Artifact RPC', draftVersion: 1, updatedAt: 0, layout: {},
        nodes: [{id: 'value' as never, name: 'Value', plugin: 'builtin.transform', pluginVersion: '1.0.0', inputs: {},
            config: {value: 'RPC 产物'}}], edges: []};
    await commands.execute(FlowLibraryCommand.Restore, {templates: [flow]});
    const revision = await commands.execute<FlowRevision>(FlowCommand.RevisionGet, {id: flow.id, revision: 1});
    const run = await commands.execute<{taskId: string}>(FlowCommand.RunStart, {sessionId, flow: revision});
    let snapshot!: DurableFlowSnapshot;
    await vi.waitFor(async () => {snapshot = await commands.execute(FlowCommand.RunGet, {sessionId, taskId: run.taskId});
        expect(snapshot.root.task.status).toBe('succeeded');}, {timeout: 5000});
    const taskId = snapshot.nodes[0].snapshot.task.id;
    const page = await commands.execute<ExecutionArtifactPage>(ArtifactCommand.List, {sessionId, taskId});
    expect(page.items).toHaveLength(1);
    const bytes: number[] = []; let offset = 0;
    do {
        const chunk = await commands.execute<ExecutionArtifactChunk>(ArtifactCommand.Read, {reference: page.items[0].reference, offset, limit: 3});
        expect(chunk.data).toBeInstanceOf(ArrayBuffer); expect(chunk.offset).toBe(offset);
        bytes.push(...new Uint8Array(chunk.data)); if (chunk.nextOffset === undefined) break; offset = chunk.nextOffset;
    } while (true);
    const text = new TextDecoder().decode(new Uint8Array(bytes));
    expect(page.items[0].kind === 'json' ? JSON.parse(text) : text).toBe('RPC 产物');
    expect(auditEvents).toContainEqual(expect.objectContaining({event: 'application.complete', rpcCommands: [ArtifactCommand.Read]}));
    await expect(commands.execute(ArtifactCommand.Read, {reference: {...page.items[0].reference, sessionId: 'other'}})).rejects.toThrow();
}, 20000);

it('keeps Flow pause, approval and queue control independent through authenticated RPC', async () => {
    const root = await client('flow-pause'), commands = root.services.commandBus;
    const sessionId = await root.services.projects.sessions.create('Pause RPC', null);
    await commands.execute('session.bind', {sessionId});
    await commands.execute('session.instructions.edit', {action: 'pause', expectedRevision: 0});
    await commands.execute('session.send', {text: 'PRIVATE_QUEUED_INPUT', files: [], agentId: 'default'});
    const queue = await commands.execute<SessionInstructionQueue>('session.instructions.get');
    const draft: FlowDraft = {id: 'pause-rpc' as never, name: 'Pause RPC', draftVersion: 1, updatedAt: 0, layout: {},
        nodes: [{id: 'gate' as never, name: 'Gate', plugin: 'builtin.human', pluginVersion: '1.0.0', inputs: {},
            config: {requestId: 'answer', prompt: 'PRIVATE_APPROVAL_PROMPT'}}], edges: []};
    await commands.execute(FlowLibraryCommand.Restore, {templates: [draft]});
    const flow = await commands.execute<FlowRevision>(FlowCommand.RevisionGet, {id: draft.id, revision: 1});
    const {taskId} = await commands.execute<{taskId: string}>(FlowCommand.RunStart, {sessionId, flow});
    let snapshot!: DurableFlowSnapshot;
    await vi.waitFor(async () => {snapshot = await commands.execute(FlowCommand.RunGet, {sessionId, taskId});
        expect(snapshot.nodes[0]?.snapshot.task.interactions.answer?.status).toBe('pending');}, {timeout: 5000});
    await commands.execute(FlowCommand.RunGoalUpdate, {taskId, requestId: 'rpc-pause', expectedEpoch: 0, goal: {status: 'paused'}});
    snapshot = await commands.execute(FlowCommand.RunGet, {sessionId, taskId});
    const epoch = snapshot.root.task.control!.epoch;
    expect(snapshot.root.task.control).toMatchObject({mode: 'pause', acknowledged: true});
    await expect(commands.execute(FlowCommand.RunPauseWithdraw, {taskId, requestId: 'rpc-withdraw', expectedEpoch: epoch})).rejects.toMatchObject({code: 'CONFLICT'});
    await commands.execute(FlowCommand.RunRespond, {taskId, targetTaskId: snapshot.nodes[0].snapshot.task.id, requestId: 'answer', value: 'PRIVATE_APPROVAL_ANSWER'});
    expect((await commands.execute<DurableFlowSnapshot>(FlowCommand.RunGet, {sessionId, taskId})).root.task.exit).toBeUndefined();
    await expect(commands.execute(FlowCommand.RunGoalUpdate, {taskId, requestId: 'stale-resume', expectedEpoch: epoch - 1, goal: {status: 'active'}})).rejects.toMatchObject({code: 'CONFLICT'});
    await commands.execute(FlowCommand.RunGoalUpdate, {taskId, requestId: 'rpc-resume', expectedEpoch: epoch, goal: {status: 'active'}});
    await vi.waitFor(async () => expect((await commands.execute<DurableFlowSnapshot>(FlowCommand.RunGet, {sessionId, taskId})).root.task.status).toBe('succeeded'), {timeout: 5000});
    const beforeReceipt = await commands.execute<DurableFlowSnapshot>(FlowCommand.RunGet, {sessionId, taskId});
    const receipt = await commands.execute<any>(FlowCommand.RunControlReceipt, {sessionId, taskId, requestId: 'rpc-pause'});
    expect(receipt).toMatchObject({action: 'pause', expectedEpoch: 0, accepted: {requestId: 'rpc-pause'}, current: {requestId: 'rpc-resume'}});
    expect(await commands.execute(FlowCommand.RunControlReceipt, {sessionId, taskId, requestId: 'missing'})).toBeUndefined();
    await expect(commands.execute(FlowCommand.RunControlReceipt, {sessionId: 'other', taskId, requestId: 'rpc-pause'})).rejects.toThrow();
    expect((await commands.execute<DurableFlowSnapshot>(FlowCommand.RunGet, {sessionId, taskId})).root.task.version).toBe(beforeReceipt.root.task.version);
    expect(await commands.execute('session.instructions.get')).toEqual(queue);
    for (const privateText of ['PRIVATE_QUEUED_INPUT', 'PRIVATE_APPROVAL_PROMPT', 'PRIVATE_APPROVAL_ANSWER']) expect(JSON.stringify(auditEvents)).not.toContain(privateText);
}, 20000);

it('reads explicit context options while the original authenticated queue admission reply is suspended', async () => {
    let release!: () => void, held = false;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const fetcher: typeof fetch = async (url, init) => {
        const request = init?.method === 'POST' ? JSON.parse(String(init.body)) : undefined, response = await auth.fetcher(url, init);
        if (request?.kind === 'call' && request.call?.method === 'execute' && request.call?.args?.[0] === 'session.send') {held = true; await gate;}
        return response;
    };
    const peer = new HttpViewClient('context-options-held', server.origin + '/api/application', fetcher); clients.push(peer);
    const root = await peer.start(), commands = root.services.commandBus, agents = root.services.agentService;
    await agents.saveAgent({id: 'context-options-model', name: 'Model', type: 'agent', config: {}});
    const publication = await agents.getAgentPublicationStatus!('context-options-model');
    const revision = await agents.publishAgent!({agentId: 'context-options-model', operationId: 'publish-options', expectedSourceDigest: publication.sourceDigest,
        expectedRevisionDigest: publication.draftDigest, expectedPublishedVersion: null});
    const source = await root.services.projects.sessions.create('Options source', null), active = await root.services.projects.sessions.create('Active queue', null);
    await commands.execute('session.bind', {sessionId: active}); await commands.execute('session.instructions.edit', {action: 'pause', expectedRevision: 0});
    const pending = commands.execute('session.send', {text: 'PRIVATE_CONTEXT_OPTIONS_INPUT', files: [], agentId: 'default'});
    try {
        await vi.waitFor(() => expect(held).toBe(true));
        const options = await commands.execute('session.context.options', {sessionId: source, branchId: 'main', target: revision.target,
            overrides: {systemPromptAppend: 'PRIVATE_CONTEXT_OPTIONS_POLICY'}});
        expect(options).toMatchObject({kind: 'other', sessionId: source, target: revision.target, dynamicPolicy: 'dispatch-validation-required'});
        expect(await commands.execute('session.get-current-id')).toBe(active);
        expect(await commands.execute<SessionInstructionQueue>('session.instructions.get')).toMatchObject({paused: true, items: [expect.anything()]});
        expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_CONTEXT_OPTIONS_INPUT');
        expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_CONTEXT_OPTIONS_POLICY');
        expect(JSON.stringify(options)).not.toContain('PRIVATE_CONTEXT_OPTIONS_POLICY');
    } finally {release(); await pending;}
}, 20000);

it('atomically rejects an old Session UI revision across authenticated views without losing opaque records', async () => {
    const a = await client('ui-cas-a'), b = await client('ui-cas-b');
    const id = await a.services.projects.sessions.create('UI CAS', null), before = await a.services.sessionRepository.getManifest(id);
    const writes = await Promise.allSettled([
        a.services.sessionRepository.compareAndSetUIState!(id, before.revision!, {operationRecords: [{id: 'a', input: 'PRIVATE_UI_RECORD'}]}, true),
        b.services.sessionRepository.compareAndSetUIState!(id, before.revision!, {operationRecords: [{id: 'b', input: 'PRIVATE_UI_RECORD'}]}, true),
    ]);
    expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(writes.find(result => result.status === 'rejected')).toMatchObject({reason: {code: 'SESSION_UI_STATE_CONFLICT'}});
    const current = await b.services.sessionRepository.getManifest(id);
    expect(current.revision).toBe(before.revision! + 1); expect(current.uiState?.operationRecords).toHaveLength(1);
    const committed = {revision: current.revision, uiState: current.uiState};
    expect(writes.find(result => result.status === 'fulfilled')).toEqual({status: 'fulfilled', value: committed});
    await expect(b.services.sessionRepository.compareAndSetUIState!(id, current.revision!, {}, true)).resolves.toEqual(committed);
    await expect(b.services.sessionRepository.compareAndSetUIState!(id, -1, {})).rejects.toMatchObject({code: 'SESSION_UI_STATE_VERSION_INVALID'});
    expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_UI_RECORD');
});

it('runs server Bash through authenticated terminal capabilities without auditing commands or output', async () => {
    const root = await client('server-terminal');
    expect(root.backend.serverTerminals).toBeDefined();
    const terminal = await root.backend.serverTerminals!.openTerminal();
    try {
        await terminal.sendInput("printf '\\nPRIVATE_SERVER_TERMINAL_OUTPUT\\n'\r");
        let cursor = 0, output = '';
        await vi.waitFor(async () => {
            const page = await terminal.readOutput(cursor); cursor = page.cursor; output += page.output;
            expect(output).toMatch(/\r?\nPRIVATE_SERVER_TERMINAL_OUTPUT\r?\n/);
        }, {timeout: 5000, interval: 50});
        await terminal.resizeTerminal(100, 30);
        await expect(terminal.resizeTerminal(1, 30)).rejects.toMatchObject({code: 'EINVAL'});
        expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_SERVER_TERMINAL_OUTPUT');
    } finally {await terminal.dispose();}
});

it('preserves navigation trace through authenticated RPC audit and business failure replies',async()=>{
    const tracing=new BrowserRequestTrace(),responses:Response[]=[];
    const fetcher=tracing.wrap(async(input,init)=>{const response=await auth.fetcher(input,init);responses.push(response);return response;});
    const transport=new HttpViewClient('trace-e2e',server.origin+'/api/application',fetcher);clients.push(transport);
    const root=await transport.start();let failure:any;
    try {await root.services.commandBus.execute('not.a.registered.command');}catch(error){failure=error;}
    expect(failure).toMatchObject({requestId:expect.any(String),traceId:expect.stringMatching(/^[a-f0-9]{32}$/)});
    const response=responses.find(value=>value.headers.get('X-Request-ID')===failure.requestId);
    expect(response?.headers.get('X-Trace-ID')).toBe(failure.traceId);
    const rpc=auditEvents.find(value=>value.requestId===failure.requestId&&value.event==='application.complete');
    expect(rpc).toMatchObject({traceId:failure.traceId,browserSessionId:tracing.browserSessionId,rpcErrorCount:1});
    await vi.waitFor(()=>expect(server.events.find(value=>value.event==='request.complete'&&value.requestId===failure.requestId)).toMatchObject({traceId:failure.traceId}));
    expect(JSON.stringify(auditEvents)).not.toContain('not.a.registered.command');
});
it('returns declared REST startup reads in one request and isolates a failed section',async()=>{
 const calls:string[]=[];
 const fetcher:typeof fetch=async(input,init)=>{
  calls.push(new URL(String(input), server.origin).pathname);
  return auth.fetcher(new URL(String(input), server.origin), init);
 };
 const request={documents:['theme'],eventBaseline:true,decision:{boardId:'missing-startup-board',query:{sections:['page'] as Array<'page'>}}};
 const bus=createNestosAppBusClient({baseUrl:server.origin,fetcher});
 const page=await readPageStartup(bus,'kanban',request,new AbortController().signal).finally(() => bus.close());
 expect(calls).toEqual(['/api/v1/bus/pages/kanban']);expect(page.request).toEqual(request);
 expect(page.documents).toHaveProperty('value');expect(page.eventBaseline?.value?.sequence).toEqual(expect.any(Number));
 expect(page.decision?.code).toEqual(expect.any(String));expect(page.decision?.value).toBeUndefined();
});

it('opens the selected task with its child progress through the authenticated startup response',async()=>{
 const root=await client('seed-task-snapshot'),service=root.services.kanban!;
 const board=await service.create({id:'task-view',title:'Task view',scope:{kind:'system'},members:[{kind:'human',id:'admin',responsibility:'Manage',roles:['coordinator']}]});
 await service.create({id:'other-view',title:'Other view',scope:{kind:'system'},members:[{kind:'human',id:'admin',responsibility:'Manage',roles:['coordinator']}]});
 const seedBus=createNestosAppBusClient({baseUrl:server.origin,fetcher:auth.fetcher});
 try {
    await overlayAppBusKanban(service,seedBus).execute(board.id,{operationId:'seed-manager',expectedRevision:board.revision,
        command:{type:'create-item',item:{id:'manager',taskType:'coordination',title:'Manage',responsibility:'Coordinate',acceptance:'Verify'}}});
 } finally {await seedBus.close();}
 const posts:string[]=[];
 const streams:string[]=[],reads:string[]=[],identities:(string|null)[]=[];
 const fetcher:typeof fetch=async(input,init)=>{
    const path=new URL(String(input),server.origin).pathname;
    if(path==='/api/application/events')streams.push(path);
    if(init?.method==='GET'&&path.startsWith('/api/v1/bus/'))reads.push(path);
    const response=await auth.fetcher(input,init);
    if(init?.method==='POST'){posts.push(JSON.parse(String(init.body)).kind);identities.push(response.headers.get('X-NestOS-Authenticated-User'));}
    return response;
 };
 const peer=new HttpViewClient('task-snapshot',server.origin+'/api/application',fetcher);clients.push(peer);
 const task={boardId:board.id,itemId:'manager',includeSidebar:false};
 const bus=createNestosAppBusClient({baseUrl:server.origin,fetcher});
 try {
    const [opened,initial]=await Promise.all([peer.start({deferEvents:true}),readPageStartup(bus,'kanban',{task,eventBaseline:true},new AbortController().signal)]);
    expect(initial.task?.value).toMatchObject({detail:{item:{id:'manager'}},actor:{id:'admin'},children:{value:{total:0}},sidebarIncluded:false,boards:[{id:board.id}]});
    expect(initial.eventBaseline?.value?.sequence).toBeTypeOf('number');
    expect(initial.unreadNotifications?.value).toBeTypeOf('number');
    expect(streams).toEqual([]);
    const kanban=opened.services.kanban!;
    expect(kanban.taskSnapshot).toBeUndefined();
    const restored=await overlayAppBusKanban(kanban,bus).taskSnapshot!(board.id,'manager');
    expect(restored).toMatchObject({detail:{item:{id:'manager'}},sidebarIncluded:true,boards:expect.arrayContaining([expect.objectContaining({id:'other-view'})])});
    expect(reads).toEqual(['/api/v1/bus/pages/kanban','/api/v1/bus/kanban/task-view/tasks/manager']);
    expect(posts).toEqual(['bootstrap']);expect(identities).toEqual(['admin']);
 } finally {await bus.close();}
 await Promise.all([peer.startDeferredEvents(),peer.startDeferredEvents()]);expect(streams).toHaveLength(1);
});

it('opens a file workbench with one observation and keeps component subscriptions local', async () => {
    const {WorkbenchSources} = await import('../../../ui/app-shell/src/projects/workbench-sources');
    const {folderBrowserPath} = await import('@nestos/app-contracts');
    const requests: string[] = [];
    const peer = new HttpViewClient('file-workbench', server.origin + '/api/application', async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    }); clients.push(peer);
    const root = await peer.start(), project = await root.services.projects.personal();
    const opening = await root.backend.openWorkbench!({resourceId: folderBrowserPath(project.path) + '/@files/note.md', documents: ['file-workbench.ui']});
    expect(opening.native).toBeUndefined(); expect(opening.workbench.chat).toBeUndefined();
    const sources = new WorkbenchSources(opening), bound = sources.services(root.services); await sources.start();
    const received = vi.fn(), stops: Array<() => void> = [], before = requests.length;
    for (let index = 0; index < 12; index++) stops.push(bound.sessionRepository.subscribe(received));
    stops.push(bound.sessionManager.onGlobalEvent(() => {}), bound.sessionFiles.subscribe(() => {}),
        bound.kernel.kernel.onChanged(() => {}), bound.projects.favorites.subscribe(() => {}),
        bound.projects.drafts.onPromoted(() => {}), sources.files(opening.workbench.browser.fs).onAny!(() => {}));
    await new Promise(resolve => setTimeout(resolve, 20)); expect(requests.length).toBe(before);
    const sessionId = await root.services.projects.sessions.create('Observation fixture', project.path);
    await vi.waitFor(() => expect(received).toHaveBeenCalled());
    const directory = folderBrowserPath(project.path), navigationStart = requests.length;
    const {navigation, activity, session} = await opening.readRefresh!({navigation: {
        resourceId: directory, projectId: project.project.id, expandedPaths: [directory], refresh: true
    }, activity: [sessionId], sessionId});
    expect(navigation?.navigation?.path).toBe(directory);
    expect(navigation?.navigation?.project?.project.id).toBe(project.project.id);
    expect(navigation?.directories).toEqual(expect.arrayContaining([expect.objectContaining({path:directory})]));
    expect(activity).toHaveProperty(sessionId);
    expect(session).toMatchObject({id: sessionId, manifest: {id: sessionId}});
    expect(requests.slice(navigationStart)).toEqual(['queries']);
    expect(await opening.prepareChat()).toHaveProperty('sessionSkills');
    stops.forEach(stop => stop()); sources.close(); await opening.dispose();
    await expect(opening.readNavigation({projectId: null})).rejects.toMatchObject({code: 'ECAPABILITY'});
});

it('returns a successful connection deletion after retiring its seeded lookups', async () => {
    const root = await client('retire-connection-lookups'), remote = root.services.projects.remoteMounts!;
    const id = await remote.saveConnection({name: 'Selector deletion fixture', protocol: 'webdav', endpoint: 'https://dav.invalid/fixture/'}, 'PRIVATE_DELETE_CREDENTIAL');
    expect(remote.connection(id).name).toBe('Selector deletion fixture');
    await expect(remote.removeConnection(id)).resolves.toBeUndefined();
    expect(remote.connections().some(connection => connection.id === id)).toBe(false);
    expect(() => remote.connection(id)).toThrow(expect.objectContaining({code: 'ECAPABILITY'}));
    expect(await root.backend.readUiDocuments(['unrelated.ui'])).toEqual({'unrelated.ui': undefined});
    expect(JSON.stringify(auditEvents)).not.toContain('PRIVATE_DELETE_CREDENTIAL');
});

it('sends one query for a node batch or a sorted authorized directory page', async () => {
    const queries: string[][] = [];
    const fetcher: typeof fetch = async (input, init) => {
        if (typeof init?.body === 'string') {
            const envelope = JSON.parse(init.body);
            if (envelope.kind === 'queries') queries.push(envelope.calls.map((call: {method: string}) => call.method));
        }
        return auth.fetcher(input, init);
    };
    const peer = new HttpViewClient('directory-reader', server.origin + '/api/application', fetcher);
    clients.push(peer);
    const root = await peer.start({deferEvents: true});
    const {driver} = await root.services.vfs.openFileSystem('/home/admin/notes');
    const files = Array.from({length: 500}, (_, i) => '/page-' + (i + 2));
    for (let start = 0; start < files.length; start += 32) {
        await Promise.all(files.slice(start, start + 32).map(path => backend.write('/home/admin/notes' + path, new Uint8Array(16))));
    }
    queries.length = 0;
    const batch = await driver.getNodes!(['/page-10', '/missing', '/../etc', '/page-10', ...files]);
    expect(batch.slice(0, 4)).toMatchObject([{node: {name: 'page-10'}}, {node: null}, {error: {code: 'EINVAL'}}, {node: {name: 'page-10'}}]);
    expect(batch.slice(4).map(item => item.node?.path)).toEqual(files);
    expect(batch[2]).toEqual({error: {code: 'EINVAL'}});
    const page = await driver.getChildrenPage!('/', {limit: 1, query: 'page-', hideGitignored: true});
    expect(page).toMatchObject({total: 500, offset: 0, nextCursor: '1', nodes: [{name: 'page-2'}]});
    const first = await driver.readDirectoryWindow!('/', {limit: 100, query: 'page-', hideGitignored: true});
    expect(first.hasMore).toBe(true);
    expect(first.nodes).toHaveLength(100);
    expect(first).not.toHaveProperty('total');
    const next = await driver.readDirectoryWindow!('/', {limit: 100, query: 'page-', hideGitignored: true, cursor: first.nextCursor});
    expect(new Set([...first.nodes, ...next.nodes].map(node => node.path)).size).toBe(200);
    expect(queries).toEqual([['getNodes'], ['getChildrenPage'], ['readDirectoryWindow'], ['readDirectoryWindow']]);
});

it('joins toolbox file and configuration events with a single bootstrap and replays pre-stream updates', async () => {
    const setup = await client('toolbox-events-setup');
    const requests: string[] = [], url = server.origin + '/api/application', clientId = 'toolbox-events';
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher,
        startup: {read: {eventBaseline: true}, workspaceRoot: 'toolbox', observeToolbox: true}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const {initialWorkspace: workspace} = await peer.start({prepared, deferEvents: true});
    if (workspace?.kind !== 'toolbox' || !workspace.observed) throw new Error('Missing observed toolbox');
    const {toolbox} = workspace, file = vi.fn(), configuration = vi.fn();
    const stop = toolbox.files.on('node:created', file), unsubscribe = toolbox.resources.subscribe(configuration);
    const other = toolbox.resources.subscribe(vi.fn());
    const files = await setup.services.vfs.openFileSystem('/home/admin/agents');
    await files.driver.createFile({name: 'observed.md', parentPath: '/', content: ''});
    await setup.services.agentService.saveAgent({id: 'observed-agent', name: 'Observer', type: 'agent', config: {}});
    await peer.startDeferredEvents();
    await vi.waitFor(() => {expect(file).toHaveBeenCalled(); expect(configuration).toHaveBeenCalled();});
    expect(requests).toEqual(['bootstrap']);
    stop(); unsubscribe(); other();
    await toolbox.dispose();
});

it.each(['private', 'entertainment', 'toolbox'] as const)('prepares only the authorized %s root in the opening request', async workspaceRoot => {
    const requests: string[] = [], url = server.origin + '/api/application', clientId = 'root-' + workspaceRoot;
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher, startup: {read: {eventBaseline: true}, workspaceRoot}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const opened = await peer.start({prepared, deferEvents: true});
    expect(requests).toEqual(['bootstrap']);
    expect(opened.initialWorkspace?.kind).toBe(workspaceRoot);
    expect(opened.initialNotesNavigation).toBeUndefined();
    if (opened.initialWorkspace?.kind === 'toolbox') await opened.initialWorkspace.toolbox.dispose();
    else if (opened.initialWorkspace && 'navigation' in opened.initialWorkspace)
        expect(opened.initialWorkspace.navigation.directory.nodes).toBeInstanceOf(Array);
    else throw Error('Expected initial directory');
});

it.each(['notes','private','entertainment'] as const)('opens the %s file capability without a directory for detail routes', async fileWorkspace => {
    const requests: string[] = [], url = server.origin + '/api/application', clientId = 'file-' + fileWorkspace;
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)).kind);
        return auth.fetcher(input, init);
    };
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher, startup: {read: {eventBaseline: true}, fileWorkspace}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const opened = await peer.start({prepared, deferEvents: true});
    expect(requests).toEqual(['bootstrap']);
    expect(opened.initialWorkspace).toMatchObject({kind: fileWorkspace, files: {cwd: '/', fs: {driver: expect.anything()}}});
    expect(opened.initialWorkspace).not.toHaveProperty('navigation');
    expect(opened.initialNotesNavigation).toBeUndefined();
});

it('prepares only authorized metadata for the requested physical file without its content', async () => {
    const setup = await client('detail-setup'), fs = await setup.services.vfs.openFileSystem(workspaceRoot('notes'));
    await fs.driver.createFile({name: 'selected.md', parentPath: '/', content: privateDocumentValue});
    const url = server.origin + '/api/application', clientId = 'file-metadata';
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher: auth.fetcher,
        startup: {read: {}, fileWorkspace: 'notes', filePath: '/selected.md', observeFiles: true}});
    const peer = new HttpViewClient(clientId, url, auth.fetcher); clients.push(peer);
    const {initialWorkspace: view} = await peer.start({prepared, deferEvents: true});
    if (!view || !('files' in view)) throw new Error('Expected file scope');
    expect(view.metadata).toMatchObject({revision: view.files.fs.revision, node: {path: '/selected.md', type: 'file'}});
    expect(view).not.toHaveProperty('navigation');
    expect(JSON.stringify(view.metadata)).not.toContain(privateDocumentValue);
    expect(JSON.stringify(auditEvents)).not.toContain(privateDocumentValue);
});

async function openText(fileWorkspace: 'notes' | 'private', filePath: string) {
    const url = server.origin + '/api/application', clientId = 'file-text-' + fileWorkspace;
    const requests: string[] = [], writes: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
        if (init?.method === 'POST') requests.push(String(input).includes('/files?') ? 'file' : JSON.parse(String(init.body)).kind);
        const response = await auth.fetcher(input, init);
        if (requests.length === 1) expect(response.headers.get('Cache-Control')).toBe('no-store');
        return response;
    };
    const snapshots = new SnapshotCache({read: () => null, write: text => writes.push(text)});
    const prepared = new PreparedHttpBootstrap({url, clientId, fetcher, snapshots,
        startup: {read: {}, fileWorkspace, filePath, observeFiles: true, fileText: true}});
    const peer = new HttpViewClient(clientId, url, fetcher); clients.push(peer);
    const {initialWorkspace: view} = await peer.start({prepared, deferEvents: true});
    if (!view || !('files' in view)) throw new Error('Expected file scope');
    const {withInitialFile} = await import('../../../ui/app-shell/src/browser/initial-directory');
    const {fs} = withInitialFile(view.files, filePath, view.metadata);
    return {requests, writes, prepared, fs, clientId, url};
}

it.each(['notes', 'private'] as const)('opens %s text once with its write validator outside every snapshot cache', async kind => {
    const setup = await client('text-setup'), source = await setup.services.vfs.openFileSystem(workspaceRoot(kind));
    const content = '\uFEFF' + privateDocumentValue + '资料\r\n'.repeat(250);
    const file = await source.driver.createFile({name: kind === 'private' ? 'one.private' : 'one.mind', parentPath: '/', content});
    const {requests, writes, prepared, fs, clientId, url} = await openText(kind, file.path);
    expect(await fs.driver.getNode(file.path)).toMatchObject({type: 'file'});
    let revision: string | undefined;
    const bytes = await fs.driver.readContent(file.path, {encoding:'binary', onRevision: value => {revision = value;}});
    expect(requests).toEqual(['bootstrap']);
    expect(new Uint8Array(bytes)).toEqual(new TextEncoder().encode(content));
    expect(revision).toBeTruthy();
    expect(JSON.stringify(await prepared.packet)).not.toContain(privateDocumentValue);
    expect(writes.join('')).not.toContain(privateDocumentValue);
    const fallback = await auth.fetcher(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({kind: 'bootstrap-data', version: RPC_VERSION, clientId})});
    expect(fallback.ok).toBe(true);
    expect(await fallback.text()).not.toContain(privateDocumentValue);
    expect(JSON.stringify(auditEvents)).not.toContain(privateDocumentValue);
    await source.driver.writeContent(file.path, 'changed');
    await expect(fs.driver.writeContent(file.path, new TextEncoder().encode('local').buffer, {ifRevision: revision}))
        .rejects.toMatchObject({code: 'ECONFLICT'});
    expect(new TextDecoder().decode(await fs.driver.readContent(file.path, {encoding: 'binary', onRevision: vi.fn()}))).toBe('changed');
});

it.each([{workspaceRoot: '/etc'}, {notesRoot: true, workspaceRoot: 'private'}, {fileWorkspace: '/etc'},
    {fileWorkspace: 'notes', fileText: true, filePath: '/one.md'},
    {fileWorkspace: 'entertainment', filePath: '/one.md', fileText: true, observeFiles: true},
    {fileWorkspace: 'private', filePath: '/../notes'}, {filePath: '/notes'}, {workspaceRoot: 'toolbox', observeFiles: true},
    {fileWorkspace: 'private', notesRoot: true}])('rejects arbitrary and conflicting startup roots', async selection => {
    const url = server.origin + '/api/application', clientId = 'invalid-root';
    const response = await auth.fetcher(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({kind: 'bootstrap', version: RPC_VERSION, clientId, startup: {read: {}, ...selection}})});
    expect(response.ok).toBe(false);
    expect((await response.json()).error.code).toBe('EINVAL');
});

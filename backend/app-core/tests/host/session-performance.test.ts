import {createSessionActivityReader} from '@nestos/llm-session';
import {afterEach, expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {sessionDirectoryStorage} from '@nestos/llm-session';
import type {DurableTaskProgram} from '@nestos/durable-kernel';
import type {ApplicationBackend,ApplicationServices,LocalApplicationServices} from '@nestos/app-contracts/services';
import {createApplicationRuntime} from '../../src/runtime/create-application-runtime';
import {openApplicationView} from '../../src/host/application-view';
import {openSessionView} from '../../src/host/session-view';
import {SUPERADMIN_SESSIONS_FOLDER} from '../../src/superadmin/session-context';
import {readStartup} from '../../src/host/startup-read';
import {createLocalKanbanSessionSource} from '../../src/kanban/session-source';
import {coldQuery} from '../helpers/cold-query';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close();});
function deferred<T>() {let resolve!: (value: T) => void; const promise = new Promise<T>(done => {resolve = done;}); return {promise, resolve};}

it('overlaps independent startup documents with the event baseline and then reads the requested task', async () => {
    const baseline=deferred<{head:{streamId:string;sequence:number};unread:number}>();
    const documents=deferred<Record<string,unknown>>();
    const readUiDocuments=vi.fn(()=>documents.promise), notificationSummary=vi.fn(()=>baseline.promise);
    const taskSnapshot=vi.fn(async()=>({}));
    const opening=readStartup({readUiDocuments,events:{notificationSummary}} as unknown as ApplicationBackend,
        {kanban:{taskSnapshot} as unknown as ApplicationServices['kanban']},
        {documents:['layout'],eventBaseline:true,task:{boardId:'board',itemId:'task',includeSidebar:false}});
    expect(readUiDocuments).toHaveBeenCalledOnce();
    expect(notificationSummary).toHaveBeenCalledOnce();
    expect(taskSnapshot).not.toHaveBeenCalled();
    baseline.resolve({head:{streamId:'events',sequence:7},unread:2});
    await vi.waitFor(()=>expect(taskSnapshot).toHaveBeenCalledExactlyOnceWith('board','task',{includeSidebar:false}));
    documents.resolve({layout:{}});
    expect(await opening).toMatchObject({eventBaseline:{value:{streamId:'events',sequence:7}},unreadNotifications:{value:2},documents:{value:{layout:{}}}});
});
async function fixture() {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    cleanup.push(() => runtime.dispose());
    const id = await runtime.projects.sessions.create('Target', null);
    return {runtime, id};
}
it('opens a direct initial target without listing unrelated Sessions or reading their histories', async () => {
    const {runtime, id} = await fixture(), client = await openApplicationView(runtime); cleanup.push(() => client.close());
    const all = vi.spyOn(runtime.sessionRepository, 'listSummaries').mockRejectedValue(new Error('Unbounded Session enumeration'));
    const navigation = vi.spyOn(runtime.projects, 'navigation').mockRejectedValue(new Error('Unrequested navigation'));
    const history = vi.spyOn(runtime.kernel.kernel, 'taskHistory').mockRejectedValue(new Error('Unrequested task history'));
    const workspace = await client.backend.workbenchView({initialNavigation: false, initialSessionId: id});
    expect(workspace.initialSession?.manifest.id).toBe(id);
    expect(all).not.toHaveBeenCalled(); expect(navigation).not.toHaveBeenCalled(); expect(history).not.toHaveBeenCalled();
});
it('overlaps authorized file, project and workspace reads without creating an execution context', async () => {
    const prepareSession = vi.fn(), acquireConversation = vi.fn();
    const project = deferred<undefined>(), workspace = deferred<undefined>();
    const getManifest = vi.fn(async () => ({id: 'target', folder: '/target'}));
    const forFolder = vi.fn(() => project.promise), fixedWorkspace = vi.fn(() => workspace.promise);
    const release = vi.fn(async () => {}), acquireFiles = vi.fn(async () => ({context: {}, release}));
    const work = openSessionView({prepareSession, acquireConversation, sessionRepository: {getManifest}, projects: {forFolder}, directoryMounts: {fixedWorkspace},
        sessionFiles: {acquireFiles}} as unknown as LocalApplicationServices, 'target');
    await vi.waitFor(() => {expect(forFolder).toHaveBeenCalledOnce(); expect(fixedWorkspace).toHaveBeenCalledOnce();});
    expect(acquireFiles).toHaveBeenCalledOnce(); project.resolve(undefined); workspace.resolve(undefined);
    expect(prepareSession).not.toHaveBeenCalled();
    expect(acquireConversation).not.toHaveBeenCalled();
    const view = await work; await view.dispose();
    expect(getManifest).toHaveBeenCalledOnce(); expect(acquireFiles).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce();
});
it('releases authorized files if concurrent project lookup fails', async () => {
    const release = vi.fn(), denied = new Error('denied');
    await expect(openSessionView({sessionRepository: {getManifest: async () => ({id: 'target'})},
        projects: {forFolder: async () => {throw denied;}},
        sessionFiles: {acquireFiles: async () => ({context: {}, release})},
    } as unknown as LocalApplicationServices, 'target')).rejects.toBe(denied);
    expect(release).toHaveBeenCalledOnce();
});
it('opens an existing durable session without preparing a writer on each browser refresh', async () => {
    const {runtime, id} = await fixture();
    const first = await openApplicationView(runtime); cleanup.push(() => first.close());
    const initial = await first.backend.openSessionView(id);
    expect((await initial.activate()).sessionId).toBe(id);
    await first.close();
    const writer = vi.spyOn(runtime, 'openConversation'), prepare = vi.spyOn(runtime, 'prepareSession');
    const client = await openApplicationView(runtime); cleanup.push(() => client.close());
    const view = await client.backend.openSessionView(id);
    expect((await view.activate()).manifest.id).toBe(id);
    expect(writer).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled();
});
it('refuses a pending deletion before both acquisition and later activation of an already durable session', async () => {
    const {runtime, id} = await fixture(), client = await openApplicationView(runtime);
    cleanup.push(() => client.close());
    const view = await client.backend.openSessionView(id);
    await view.activate();
    await runtime.sessionRepository.requestSessionDeletion(id, 'delete-before-reactivation');
    const acquire = vi.spyOn(runtime.sessionFiles, 'acquireFiles');
    await expect(view.activate()).rejects.toMatchObject({code: 'ENOENT'});
    await expect(client.backend.openSessionView(id)).rejects.toMatchObject({code: 'ENOENT'});
    expect(acquire).not.toHaveBeenCalled();
});
it('skips a redundant management workspace lookup without bypassing activation authorization', async () => {
    const getManifest = vi.fn(async () => ({id: 'managed', folder: SUPERADMIN_SESSIONS_FOLDER}));
    const fixedWorkspace = vi.fn(), execute = vi.fn(), release = vi.fn();
    const openSession = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('revoked'));
    const view = await openSessionView({sessionRepository: {getManifest}, directoryMounts: {fixedWorkspace},
        superadmin: {openSession, capabilities: async () => ({canView: true, canOperate: true})},
        sessionFiles: {acquireFiles: async () => ({context: {}, release})}, commandBus: {execute},
    } as unknown as LocalApplicationServices, 'managed');
    try {
        expect(getManifest).toHaveBeenCalledOnce(); expect(fixedWorkspace).not.toHaveBeenCalled();
        expect(view.workspaceReadOnly).toBe(false);
        await expect(view.activate()).rejects.toThrow('revoked');
        expect(openSession).toHaveBeenCalledTimes(2); expect(execute).not.toHaveBeenCalled();
    } finally {await view.dispose();}
    expect(release).toHaveBeenCalledOnce();
});
it('does not read project roots for an attachment-only namespace but still enforces move and revocation guards', async () => {
    const {runtime, id} = await fixture(), files = runtime.sessionFiles;
    const record = await files.inspect(id);
    const isolated = await files.configure(id, {mounts: [], cwd: '/'}, record?.revision ?? 0);
    const catalog = vi.spyOn(runtime.projects, 'list');
    const moves = vi.spyOn(runtime.projects.sessionMoves, 'ready');
    const lease = await files.acquireFiles(id);
    await lease.release();
    expect(catalog).not.toHaveBeenCalled();
    expect(moves).toHaveBeenCalledWith(id);
    moves.mockResolvedValueOnce(false);
    await expect(files.acquireFiles(id)).rejects.toMatchObject({code: 'EBUSY'});
    await files.disable(id, isolated.revision);
    await expect(files.acquireFiles(id)).rejects.toMatchObject({code: 'EACCES'});
});
it.each([false, true])('checks session file roots against one full catalog per acquisition (index=%s)', async indexed => {
    const {runtime} = await fixture(), projects = runtime.projects;
    const project = await projects.create('Scoped', null);
    const id = await runtime.sessionRepository.createSession('Nested', await projects.sessionFolder(project));
    const catalog = await projects.list();
    projects.navigationFromIndex = indexed;
    if (indexed) vi.spyOn(projects, 'listNavigation').mockReturnValue([project]);
    const list = vi.spyOn(projects, 'list').mockResolvedValue(catalog);
    const check = vi.spyOn(projects, 'assertIndependent');
    await runtime.sessionFiles.beforeAcquire!(id);
    expect(list).toHaveBeenCalledOnce(); expect(check.mock.calls[0][0].project.id).toBe(project.project.id);
    const overlap = {...project, path: '/conflict', project: {...project.project, id: 'conflict'}};
    list.mockResolvedValue([...catalog, overlap]);
    await expect(runtime.sessionFiles.beforeAcquire!(id)).rejects.toMatchObject({code: 'EACCES', reason: 'PROJECT_ROOT_OVERLAP'});
    expect(list).toHaveBeenCalledTimes(2);
});
it('reads a running Session summary without waiting for its business Effect or opening another execution', async () => {
    const {runtime, id} = await fixture(), kernel = runtime.kernel.kernel, entered = deferred<void>(), finish = deferred<number>();
    const program: DurableTaskProgram = {manifest: {kind: 'performance-hold', version: '1'},
        init: () => ({state: null, actions: [{type: 'effect', effect: {id: 'hold', kind: 'performance-hold', version: '1', request: null, idempotencyKey: 'hold'}}], next: {type: 'wait', on: {type: 'effect', id: 'hold'}}}),
        reduce: state => ({state, next: {type: 'complete'}})};
    kernel.registerProgram(program); kernel.registerEffect({kind: 'performance-hold', version: '1', execute: async () => {entered.resolve(); return finish.promise;}});
    const session = await kernel.createSession({id, storage: sessionDirectoryStorage(id)});
    const task = await session.submit({program: program.manifest, input: null}); await entered.promise;
    const events = vi.spyOn(kernel, 'readEvents'), history = vi.spyOn(kernel, 'taskHistory');
    const manifest = vi.spyOn(runtime.sessionRepository, 'getManifest');
    try {
        const source = createLocalKanbanSessionSource(runtime.sessionRepository,createSessionActivityReader(kernel));
        const result = await coldQuery(kernel, () => source.inspect({id: 'board'} as never, id));
        expect(result.sessionId).toBe(id); expect((await task.status()).task.exit).toBeUndefined();
        expect(manifest).toHaveBeenCalledExactlyOnceWith(id); expect(events).not.toHaveBeenCalled(); expect(history).not.toHaveBeenCalled();
    } finally {finish.resolve(1); await task.wait({until: 'settled', timeoutMs: 2000});}
});

it('coalesces concurrent folder reads during preparation without retaining a stale cache', async () => {
    const {runtime} = await fixture(), list = vi.spyOn(runtime.sessionRepository, 'listFolders');
    await Promise.all([runtime.projects.forFolder('/target'), runtime.projects.forFolder('/target'), runtime.projects.forFolder('/target')]);
    expect(list).toHaveBeenCalledOnce();
    await runtime.projects.forFolder('/target'); expect(list).toHaveBeenCalledTimes(2);
});

it('starts chat configuration during session preparation and only when requested', async () => {
    const {runtime, id} = await fixture();
    const view = await openApplicationView(runtime, {preload: true});
    cleanup.push(() => view.close());
    const agents = vi.spyOn(runtime.agentService, 'listAgents');
    await view.backend.workbenchView({initialNavigation: false});
    expect(agents).not.toHaveBeenCalled();
    const gate = deferred<void>();
    const acquire = runtime.sessionFiles.acquireFiles.bind(runtime.sessionFiles);
    const files = vi.spyOn(runtime.sessionFiles, 'acquireFiles').mockImplementationOnce(async (...args) => {
        await gate.promise;
        return acquire(...args);
    });
    const opening = view.backend.workbenchView({initialNavigation: false, initialSessionId: id, chatControls: true});
    try {
        await vi.waitFor(() => expect(files).toHaveBeenCalled());
        expect(agents).toHaveBeenCalled();
    } finally {gate.resolve();}
    expect((await opening).chat?.configuration).toBeDefined();
});

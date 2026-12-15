import {afterEach, expect, it, vi} from 'vitest';
import {MemoryBackend, createVFS} from '@nestos/vfs-core';
import {workspaceRoot} from '@nestos/app-contracts';
import {SessionFilesService} from '../src/vfs/session-files';
import {readSource, readSourceFile, sourceFilesRevision} from '../src/resource-gateway/sources';
import type {ResourceContext, ResourceRead} from '../src/resource-gateway/contracts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

function context(runtime: object = {}): ResourceContext {
    return {runtime: runtime as ResourceContext['runtime'], userId: 'user-a', clientId: 'app', grantId: 'test',
        sessionId: 'session-a', branch: 'main', revision: 1, scopes: ['files.read', 'calendar.read', 'session.read', 'swarm.read', 'kanban.read'],
        signal: new AbortController().signal, require: vi.fn(), verify: vi.fn(async () => {})};
}
const input = (path: string, method: ResourceRead['method'] = 'fs_read'): ResourceRead => ({path, method, offset: 0, limit: 10});

async function filesContext() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    cleanup.push(() => manager.dispose());
    const store = await manager.openFileSystem('/'), personal = await manager.openFileSystem('/user-a');
    const attachments = await manager.openFileSystem('/attachments-a');
    const sessionFiles = new SessionFilesService(store, id => id === 'session-a'
        ? [{at: '/attachments', mountId: 'attachments', fs: attachments, access: 'rw'}] : []);
    await sessionFiles.initialize();
    cleanup.push(() => sessionFiles.dispose());
    sessionFiles.registerSource('admin-home', personal);
    const ctx = context({sessionFiles, vfs: manager});
    const filesRevision = await sourceFilesRevision(ctx.runtime, ctx.sessionId);
    return {ctx: {...ctx, filesRevision}, personal, sessionFiles, attachments, manager};
}

it('uses only the current Session namespace, rejects blocked targets and checks the revision of a frozen file', async () => {
    const {ctx, attachments, sessionFiles, personal} = await filesContext();
    for (const name of ['report.md', 'notes.md', 'credentials.json', '.env', 'key.pem'])
        await attachments.driver.createFile({parentPath: '/', name, content: 'hello'});
    await personal.driver.createFile({parentPath: '/', name: 'secret.md', content: 'no'});
    const root = await readSource(ctx, input('/files', 'fs_list'));
    expect(root).toMatchObject({items: [{name: 'attachments', path: '/files/attachments', kind: 'directory'}]});
    const query = {...input('/files/attachments', 'fs_query'), limit: 1};
    const first = await readSource(ctx, query) as {items: {name: string}[]; nextOffset: number};
    const next = await readSource(ctx, {...query, offset: first.nextOffset}) as typeof first;
    expect([...first.items, ...next.items].map(item => item.name).sort()).toEqual(['notes.md', 'report.md']);
    expect(next.nextOffset).toBeUndefined();
    for (const name of ['credentials.json', '.env', 'key.pem', '../secret.md', '%2e%2e/secret.md', 'secrets/x', 'a\\b', '/report.md'])
        await expect(readSourceFile(ctx, '/files/attachments/' + name)).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    await expect(readSource(ctx, input('/files/admin-home/secret.md'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    const path = '/files/attachments/report.md';
    const initial = await readSourceFile(ctx, path);
    expect(initial.text).toBe('hello');
    expect(await readSource(ctx, input(path))).toEqual(initial);
    await attachments.driver.writeContent('/report.md', 'world');
    expect((await readSourceFile(ctx, path)).revision).not.toBe(initial.revision);
    await sessionFiles.configure(ctx.sessionId, {mounts: [], cwd: '/'}, 0);
    await expect(readSourceFile(ctx, path)).rejects.toMatchObject({code: 'RESOURCE_MOUNTS_CHANGED'});
});

it('does not expose the full home, hidden files, non-text inputs or oversized documents', async () => {
    const {ctx, attachments, sessionFiles} = await filesContext();
    await sessionFiles.configure(ctx.sessionId, {cwd: '/', mounts: [
        {mountId: 'home', at: '/home', sourceId: 'admin-home', root: '/', access: 'ro'},
    ]}, 0);
    const grant = {...ctx, filesRevision: 1};
    expect(await readSource(grant, input('/files', 'fs_list'))).toMatchObject({items: [{name: 'attachments'}]});
    await expect(readSource(grant, input('/files/home', 'fs_list'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    await attachments.driver.createFile({parentPath: '/', name: 'binary.dat', content: new Uint8Array([0, 1, 2]).buffer});
    await attachments.driver.createFile({parentPath: '/', name: 'large.txt', content: 'a'.repeat(65537)});
    await expect(readSourceFile(grant, '/files/attachments/binary.dat')).rejects.toMatchObject({code: 'RESOURCE_FILE_NOT_TEXT'});
    await expect(readSourceFile(grant, '/files/attachments/large.txt')).rejects.toMatchObject({code: 'RESOURCE_FILE_TOO_LARGE'});
});

it('projects local calendar metadata without body, conference links, attendees, account paths or hidden files', async () => {
    const {ctx, manager} = await filesContext();
    const calendar = await manager.openFileSystem(workspaceRoot('calendar'));
    const record = {id: 'one', summary: 'Review', start: {date: '2026-11-15'}, end: {date: '2026-11-16'},
        description: 'private text', attendees: [{email: 'private@example.org'}], htmlLink: 'private link'};
    for (const name of ['event.json', '.calendar-source.json', 'private.txt'])
        await calendar.driver.createFile({parentPath: '/', name, content: JSON.stringify(record)});
    const list = await readSource(ctx, input('/calendar', 'fs_list'));
    expect(list).toMatchObject({items: [{name: 'event.json', path: '/calendar/event.json'}]});
    const event = await readSource(ctx, input('/calendar/event.json'));
    expect(event).toMatchObject({title: 'Review', allDay: true, start: '2026-11-15', end: '2026-11-16'});
    expect(JSON.stringify([list, event])).not.toMatch(/private|home\/admin/);
    await expect(readSource(ctx, input('/calendar/.calendar-source.json'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
});

it('limits the session projection to the bound id and never includes model input or history', async () => {
    const manifest = {id: 'session-a', currentBranch: 'main', title: 'Conversation', summary: 'private text', folder: '/private'};
    const getManifest = vi.fn(async () => manifest);
    const ctx = context({sessionRepository: {getManifest}, kernel: {kernel: {
        sessionStat: async () => ({phase: 'open', payload: 'private'}), listSessionTasks: async () => [],
    }}});
    await expect(readSource(ctx, input('/sessions/session-b/metadata.json'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    await expect(readSource(ctx, input('/sessions/session-a/messages.jsonl'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    expect(getManifest).not.toHaveBeenCalled();
    const metadata = await readSource(ctx, input('/sessions/session-a/metadata.json'));
    const status = await readSource(ctx, input('/sessions/session-a/status.json'));
    expect(metadata).toMatchObject({sessionId: 'session-a', title: 'Conversation'});
    expect(status).toMatchObject({phase: 'open', activeTasks: 0, pending: 0});
    expect(JSON.stringify([metadata, status])).not.toContain('private');
});

it('limits room and board summaries and fails closed on delegated access changes', async () => {
    const listRooms = vi.fn(async () => [{id: 'r1', title: 'Room', blackboard: 'private'}]);
    const board = {title: 'Board', ref: {kind: 'kanban-board', id: 'b1', scope: 'user:user-a'}, metadata: 'private'};
    const ctx = context({sessionRepository: {getManifest: async () => ({folder: '/project'})},
        projects: {forFolder: async () => ({project: {id: 'bound'}})}, roomBackend: {listRooms},
        superadmin: {listResources: async () => ({items: [board], complete: true})}});
    const room = await readSource(ctx, input('/swarms/r1.json'));
    const item = await readSource(ctx, input('/kanban/b1.json'));
    expect(listRooms).toHaveBeenCalledWith('bound');
    expect(ctx.require).toHaveBeenCalledWith('swarms.use');
    expect(ctx.require).toHaveBeenCalledWith('tools.use', 'superadmin_list_resources');
    expect(JSON.stringify([room, item])).not.toContain('private');
    board.ref.scope = 'user:user-b';
    await expect(readSource(ctx, input('/kanban/b1.json'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    const verify = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('revoked'));
    await expect(readSource({...ctx, verify}, input('/swarms/r1.json'))).rejects.toThrow('revoked');
});

it('rejects undelegated, revoked and out-of-bounds reads before any storage access', async () => {
    const ctx = context();
    for (const path of ['/calendar', '/files', '/swarms', '/kanban', '/sessions', '/etc', '//files'])
        await expect(readSource({...ctx, scopes: []}, input(path, 'fs_list'))).rejects.toMatchObject({code: 'RESOURCE_ACCESS_DENIED'});
    expect(ctx.verify).not.toHaveBeenCalled();
    await expect(readSource(ctx, {...input('/files'), limit: 99999})).rejects.toMatchObject({code: 'RESOURCE_PAGE_INVALID'});
    await expect(readSourceFile({...ctx, filesRevision: 0, verify: async () => {throw Error('revoked');}}, '/files/foo/bar'))
        .rejects.toThrow('revoked');
});

it('reads the real bound management Session and its attachment without opening another user namespace', async () => {
    const {textRuntime} = await import('./helpers/text-runtime');
    const host = await textRuntime();
    cleanup.push(host.close);
    const {runtime} = host;
    const {sessionId} = await runtime.superadmin!.createSessionDraft({title: 'Report'});
    const owner = await runtime.sessionFiles.acquireFiles(sessionId, '/');
    try { await owner.context.fs.driver.createFile({parentPath: '/attachments', name: 'materials.md', content: 'report'}); }
    finally { await owner.release(); }
    const filesRevision = await sourceFilesRevision(runtime, sessionId);
    const ctx = {...context(runtime), userId: 'admin', sessionId, filesRevision};
    expect(await readSource(ctx, input('/sessions/' + sessionId + '/metadata.json'))).toMatchObject({title: 'Report'});
    expect(await readSource(ctx, input('/sessions/' + sessionId + '/status.json'))).toMatchObject({sessionId});
    expect(await readSourceFile(ctx, '/files/attachments/materials.md')).toMatchObject({text: 'report'});
    expect(await readSource(ctx, input('/kanban', 'fs_list'))).toHaveProperty('items');
    expect(await readSource(ctx, input('/calendar', 'fs_list'))).toHaveProperty('items');
    expect(host.fetch).not.toHaveBeenCalled();
}, 30000);

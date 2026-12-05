import { manageRemoteSession, manageRemoteSessions } from '../src/session/remote-session-management';
import { expect, it, vi } from 'vitest';
import { exportRemoteSession } from '../src/session/remote-session-export';
import { remoteSessionSources } from '../src/session/remote-session-sources';
import { RemoteSessionProjection } from '../src/session/remote-session-projection';
import { remoteSessionPath, resolveBrowserTarget } from '../src/session/browser-routes';
import { resolveProjectFavorite } from '../src/projects/favorites/routes';
import type { ProjectService, ProjectFolder } from '../src/projects/project-service';

function fixture() {
    const project = {path: '/P', name: 'P', project: {id: 'p'}} as ProjectFolder;
    const mount = {at: '/', alias: 'root', root: '/source', connectionId: 'mcp', serverId: 'server', serverProjectId: 'native', serverProjectRevision: 1};
    const client = {read: vi.fn(async (_profile: string, _session: string, options: {cursor?: string}) =>
        ({session: {id: 's'}, turns: [{id: options.cursor ? 'old' : 'new'}], nextCursor: options.cursor ? null : 'older'})), close: vi.fn(async () => {})};
    const projects = {forFolder: async () => project, remoteMounts: {list: () => [mount], projectHarness: async () => client}} as unknown as ProjectService;
    return {projects, project, mount, client};
}
it('exports older native pages in order with complete identity and no executable bundle', async () => {
    const {projects, client} = fixture();
    const exported = JSON.parse((await exportRemoteSession(projects, '/P', 'codex', 's')).content);
    expect(exported).toMatchObject({version: 1, executable: false, toolDetail: 'summary', source: {connectionId: 'mcp', serverId: 'server', projectId: 'native', profileId: 'codex', sessionId: 's'}, turns: [{id: 'old'}, {id: 'new'}]});
    expect(client.read).toHaveBeenLastCalledWith('codex', 's', expect.objectContaining({cursor: 'older', toolDetail: 'summary'}));
    expect(client.close).toHaveBeenCalledOnce();
});
it('rejects native exports after a grant change and always releases their client', async () => {
    const {projects, client, mount} = fixture();
    client.read.mockImplementation(async () => { mount.serverProjectRevision++; return {session: {id: 's'}, turns: [], nextCursor: null}; });
    await expect(exportRemoteSession(projects, '/P', 'codex', 's')).rejects.toMatchObject({code: 'ECONFLICT'});
    expect(client.close).toHaveBeenCalledOnce();
});
it('never resolves a remote favorite through another server with the same native IDs', async () => {
    const {projects, mount} = fixture();
    projects.favorites = {list: async () => [{id: 'f', target: {kind: 'remote-session', connectionId: 'mcp', serverId: 'server', serverProjectId: 'native', profileId: 'codex', sessionId: 's'}}]} as never;
    expect((await resolveProjectFavorite(projects, {} as never, '/P', 'f')).path).toBe(remoteSessionPath('/P', 'codex', 's'));
    projects.favorites = {list: async () => [{id: 'f', target: {kind: 'remote-session', connectionId: 'mcp', serverId: 'server', serverProjectId: 'native', profileId: 'codex', sessionId: 's', archived: true}}]} as never;
    expect(resolveBrowserTarget((await resolveProjectFavorite(projects, {} as never, '/P', 'f')).path)).toMatchObject({archived: true});
    mount.serverId = 'other';
    await expect(resolveProjectFavorite(projects, {} as never, '/P', 'f')).rejects.toMatchObject({code: 'ECONFLICT'});
});
it('shows only attached native sources already registered under the exact remote identity', () => {
    const {projects, project, mount} = fixture(), source = {...project, path: '/Source', project: {id: 'source'}} as ProjectFolder;
    projects.remoteMounts!.list = id => id === 'p' ? [{...mount, at: '/ref', serverProjectId: undefined}, {at: '/plain'}] as never : [mount] as never;
    expect(remoteSessionSources(projects, project, [project, source])).toEqual([source]);
    projects.remoteMounts!.list = id => [{...mount, at: id === 'p' ? '/ref' : '/', serverId: id === 'p' ? 'other' : 'server'}] as never;
    expect(remoteSessionSources(projects, project, [source])).toEqual([]);
    expect(resolveBrowserTarget(remoteSessionPath('/P', 'codex', 's', true))).toMatchObject({archived: true, nativeSessionId: 's'});
});

it('manages native metadata through the journal and updates an existing favorite only after commitment', async () => {
    const {projects} = fixture();
    const result = {title: 'Renamed', archived: true};
    const controls = {read: vi.fn(async () => ({pending: false})), rename: vi.fn(async () => result), archive: vi.fn(async () => result), close: vi.fn(async () => {})};
    projects.remoteMounts!.projectConversation = vi.fn(async () => controls) as never;
    projects.favorites = {updateNativeSession: vi.fn(async () => {})} as never;
    await manageRemoteSession(projects, '/P', 'codex', 's', {kind: 'rename', name: 'Renamed'});
    expect(controls.rename).toHaveBeenCalledWith('Renamed'); expect(controls.close).toHaveBeenCalledOnce();
    expect(projects.favorites!.updateNativeSession).toHaveBeenCalledWith('p', expect.objectContaining({serverId: 'server', sessionId: 's'}), 'Renamed', true);
    controls.read.mockResolvedValue({pending: true});
    await expect(manageRemoteSession(projects, '/P', 'codex', 's', {kind: 'archive'})).rejects.toMatchObject({code: 'EBUSY'});
    expect(controls.archive).not.toHaveBeenCalled(); expect(controls.close).toHaveBeenCalledTimes(2);
});

it('cleans deleted native favorites after commitment and can finish local cleanup without replay', async () => {
    const {projects} = fixture(), result = {title: 'Removed', archived: true, pending: false, deletedSessionIds: ['s', 'child']};
    const controls = {read: vi.fn(async () => ({pending: false})), delete: vi.fn(async () => result), close: vi.fn(async () => {})};
    projects.remoteMounts!.projectConversation = vi.fn(async () => controls) as never;
    projects.favorites = {deleteNativeSessions: vi.fn(async () => {})} as never;
    await manageRemoteSession(projects, '/P', 'codex', 's', {kind: 'delete'});
    expect(projects.favorites!.deleteNativeSessions).toHaveBeenCalledWith('p', expect.objectContaining({connectionId: 'mcp', serverId: 'server', sessionId: 's'}), ['s', 'child']);
    controls.read.mockResolvedValue(result);
    await manageRemoteSession(projects, '/P', 'codex', 's', {kind: 'delete'});
    expect(controls.delete).toHaveBeenCalledOnce(); expect(controls.close).toHaveBeenCalledTimes(2);
});

it('requires archiving an unloaded Codex session in both the menu projection and command admission', async () => {
    const {projects, mount} = fixture();
    const result = {title: 'Removed', deletedSessionIds: ['s']};
    let archived = false;
    const client = {inspect: async () => ({session: {id: 's', title: 'Draft', status: 'notLoaded', owned: false, archived}}),
        profiles: async () => ({profiles: [{id: 'codex', kind: 'codex', projectRuntime: true, capabilities: {archive: true, delete: true}}]}),
        close: async () => {}};
    const controls = {kind: 'codex', read: async () => ({pending: false, observation: {rawStatus: 'notLoaded', owned: false}, archived}),
        delete: vi.fn(async () => result), close: vi.fn(async () => {})};
    Object.assign(mount, {access: 'rw'});
    projects.remoteMounts!.projectHarness = vi.fn(async () => client) as never;
    projects.remoteMounts!.projectConversation = vi.fn(async () => controls) as never;
    projects.favorites = {list: async () => [], has: () => false, deleteNativeSessions: async () => {}} as never;
    const stat = () => new RemoteSessionProjection(projects).stat(remoteSessionPath('/P', 'codex', 's', archived),
        {kind: 'remote', folder: '/P', profileId: 'codex', nativeSessionId: 's', archived});
    const remove = () => manageRemoteSession(projects, '/P', 'codex', 's', {kind: 'delete'});
    expect((await stat())?.metadata?.nativeManagement).toMatchObject({delete: false, deleteRequiresArchive: true, archive: true});
    await expect(remove()).rejects.toMatchObject({code: 'NATIVE_SESSION_ARCHIVE_REQUIRED', outcome: 'not-committed'});
    expect(controls.delete).not.toHaveBeenCalled();
    archived = true;
    expect((await stat())?.metadata?.nativeManagement).toMatchObject({delete: true, deleteRequiresArchive: false});
    await expect(remove()).resolves.toEqual(result);
});


it('rejects deleting the current native branch or its ancestors before native deletion', async () => {
    const {projects} = fixture();
    const controls = {read: vi.fn(async () => ({pending: false})), delete: vi.fn(),
        branches: vi.fn(async () => [{id: 'main'}, {id: 'child', parentSessionId: 'main'}, {id: 'sibling', parentSessionId: 'main'}]), close: vi.fn(async () => {})};
    projects.remoteMounts!.projectConversation = vi.fn(async () => controls) as never;
    for (const target of ['main', 'child']) await expect(manageRemoteSession(projects, '/P', 'codex', target,
        {kind: 'delete', preserveSessionId: 'child'})).rejects.toMatchObject({code: 'EBUSY'});
    expect(controls.delete).not.toHaveBeenCalled(); expect(controls.close).toHaveBeenCalledTimes(2);
    controls.delete.mockResolvedValue({title: 'Removed', deletedSessionIds: ['sibling']});
    await manageRemoteSession(projects, '/P', 'codex', 'sibling', {kind: 'delete', preserveSessionId: 'child'});
    expect(controls.delete).toHaveBeenCalledOnce();
});

it('uses one Cells archive batch for eligible sessions and preserves each result', async () => {
    const {projects, mount} = fixture();
    Object.assign(mount, {access: 'rw'});
    const manageSessions = vi.fn(async (_profile, _kind, items) => items.map((item: {sessionId: string; requestId: string}) => ({
        sessionId: item.sessionId, receipt: {outcome: 'committed', requestId: item.requestId, result: {session: {id: item.sessionId, title: 'Archived', archived: true}}},
    })));
    const client = {manageSessions, close: vi.fn(async () => {}), profiles: async () => ({profiles: [{id: 'codex', capabilities: {manageSessions: true}}]})};
    projects.remoteMounts!.projectHarness = vi.fn(async () => client) as never;
    projects.remoteMounts!.projectConversation = vi.fn(async (_project, _profile, id) => ({
        read: async () => ({canArchive: true, pending: id === 'busy'}), close: async () => {},
    })) as never;
    const rows = await manageRemoteSessions(projects, ['a', 'busy', 'b'].map(id => ({id, folder: '/P', profileId: 'codex', sessionId: id})), 'archive', 'operation-1');
    expect(manageSessions).toHaveBeenCalledOnce();
    expect(manageSessions.mock.calls[0][2].map((item: {sessionId: string}) => item.sessionId)).toEqual(['a', 'b']);
    expect(rows).toMatchObject([{id: 'a', outcome: 'committed'}, {id: 'busy', outcome: 'not-committed', code: 'EBUSY'}, {id: 'b', outcome: 'committed'}]);
    expect(client.close).toHaveBeenCalledOnce();
});

it('runs independent deletions concurrently and accounts for a confirmed cascade', async () => {
    const {projects} = fixture();
    let completeParent!: () => void;
    const started = new Promise<void>(resolve => {completeParent = resolve;});
    const deleted = vi.fn(async (id: string) => {
        if (id === 'parent') {
            await started;
            return {deletedSessionIds: ['parent', 'child']};
        }
        if (id === 'child') {
            completeParent();
            throw Object.assign(new Error('busy'), {code: 'EBUSY'});
        }
        return {deletedSessionIds: [id]};
    });
    projects.remoteMounts!.projectConversation = vi.fn(async (_project, _profile, id) => ({
        read: async () => ({pending: false}), close: async () => {}, delete: () => deleted(id),
    })) as never;
    const rows = await manageRemoteSessions(projects, ['parent', 'child', 'independent'].map(id => ({
        id, folder: '/P', profileId: 'codex', sessionId: id,
    })), 'delete', 'operation-2');
    expect(deleted).toHaveBeenCalledTimes(3);
    expect(rows).toMatchObject([{outcome: 'committed', deletedSessionIds: ['parent', 'child']},
        {outcome: 'committed', deletedSessionIds: ['child']}, {outcome: 'committed', deletedSessionIds: ['independent']}]);
});

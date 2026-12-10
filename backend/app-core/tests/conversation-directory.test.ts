import { afterEach, expect, it, vi } from 'vitest';
import { MemoryBackend } from '@nestos/vfs-core';
import { conversationResourcePath, folderBrowserPath, projectConversationsPath, resolveBrowserTarget } from '@nestos/app-contracts';
import { createApplicationRuntime, type ApplicationRuntime } from '../src/runtime/create-application-runtime';
import { createSessionBrowser } from '../src/session/session-browser';
import {bindLocalApplicationServices} from '../src/host/application-services';
import {readWorkbenchTags} from '../src/host/workbench-tags';
import {ACTION_ICONS, t} from '@nestos/common';

let app: ApplicationRuntime | undefined, browser: Awaited<ReturnType<typeof createSessionBrowser>> | undefined;
afterEach(async () => {await browser?.dispose(); await app?.dispose(); browser = undefined; app = undefined;});
async function setup(extraAgentSessions = 0, archiveFirst = false) {
    app = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    const project = await app.projects.create('Mixed'), group = await app.projects.sessionFolder(project);
    const clock = vi.spyOn(Date, 'now');
    let archivedLocalId: string | undefined;
    for (let i = 0; i < 20; i++) {
        clock.mockReturnValue(10000 - i * 4);
        const id = await app.projects.sessions.create(`NestOS ${i}`, group);
        if (archiveFirst && i === 0) archivedLocalId = id;
        await app.sessionRepository.updateManifest(id, {updatedAt: 10000 - i * 4,
            ...(id === archivedLocalId ? {archivedAt: 10002} : {})});
    }
    clock.mockRestore();
    for (let index = 0; index < extraAgentSessions; index++)
        await app.sessionRepository.createSession('Writer ' + index, group, null, undefined, {agentId: 'writer'});
    const profiles = ['codex', 'dsht', 'claudecode'].map(id => ({id, kind: id, projectRuntime: true, workspaces: [], capabilities: {history: true, create: true}}));
    const list = vi.fn(async (profile: string, query?: {cursor?: string}) => {
        const start = Number(query?.cursor ?? 0), end = Math.min(start + 7, 40), index = profiles.findIndex(p => p.id === profile) + 1;
        return {sessions: Array.from({length: end - start}, (_, n) => ({id: `same-${n + start}`, title: `${profile} ${n + start}`,
            updatedAt: 10000 - (n + start) * 4 - index, status: 'idle', cwd: null, resumable: true})), nextCursor: end < 40 ? String(end) : null};
    });
    const peer = {profiles: vi.fn(async () => ({profiles})), list, close: vi.fn(async () => {}), inspect: vi.fn()};
    const mounts = [{at: '/', connectionId: 'server', serverProjectId: 'native', access: 'rw', root: '/project', alias: 'docs'}];
    app.projects.remoteMounts = {list: (id: string) => id === project.project.id ? mounts : [], projectHarness: async () => peer,
        compose: async (_id: string, open: () => Promise<unknown>) => open(),
        status: () => 'online', degraded: () => false, projectOffline: () => false, connections: () => []} as never;
    vi.spyOn(app.projects, 'workspaceReadOnly').mockResolvedValue(false);
    browser = await createSessionBrowser({repository: app.sessionRepository, projects: app.projects, files: app.sessionFiles, kernel: app.kernel.kernel});
    return {project, peer, mounts, archivedLocalId, fs: browser.fs};
}
const isSession = (path: string) => {const target = resolveBrowserTarget(path); return target.kind === 'session' || target.kind === 'remote' && !!target.nativeSessionId;};

it('keeps a remote session favorite distinct from offline project files', async () => {
    const {project, fs} = await setup();
    await app!.projects.favorites.toggle(project.project.id, {kind: 'remote-session', connectionId: 'server', serverId: 'server', serverProjectId: 'native', profileId: 'codex', sessionId: 's'}, 'Session');
    await app!.projects.favorites.toggle(project.project.id, {kind: 'file', path: '/workspace/a', nodeType: 'file'}, 'File');
    vi.spyOn(app!.projects.remoteMounts!, 'projectOffline').mockReturnValue(true);
    const rows = await fs.driver.getChildren(`${folderBrowserPath(project.path)}/@favorites`);
    expect(rows.find(row => row.metadata.title === 'Session')?.metadata).toMatchObject({_disabled: false, navigationDescription: t('harness.remoteSessions')});
    expect(rows.find(row => row.metadata.title === 'File')?.metadata._disabled).toBe(true);
});

it('continues the Tags search across remote provider pages and retains distinct profiles', async () => {
    const {project, peer} = await setup();
    const query = {query: 'codex', kind: 'session', attentionOnly: 'all', selectedTagId: '@project:' + project.project.id} as const;
    const services = bindLocalApplicationServices(app!);
    const result = await readWorkbenchTags(services, app!.sessionRepository, query, async () => []);
    expect(result.failures).toEqual([]);
    expect(result.rows).toHaveLength(40);
    expect(result.rows.at(-1)?.title).toBe('codex 39');
    expect(result.cursor).toBeUndefined();
    const mixed = await readWorkbenchTags(services, app!.sessionRepository, {...query, query: ''}, async () => []);
    const next = await readWorkbenchTags(services, app!.sessionRepository, {...query, query: '', cursor: mixed.cursor}, async () => []);
    expect(mixed.rows.concat(next.rows)).toHaveLength(100);
    expect(new Set(mixed.rows.concat(next.rows).map(row => row.key)).size).toBe(100);
    expect(peer.inspect).not.toHaveBeenCalled();
    expect(peer.close).toHaveBeenCalledTimes(3);
});

it('projects ten mixed recent sessions and pages the complete collection through a contained VFS', async () => {
    const {project, peer, fs} = await setup(), root = folderBrowserPath(project.path), recentPath = projectConversationsPath(project.path, {recent: true});
    const rootRows = await fs.driver.getChildren(root);
    expect(rootRows.find(row => row.path === recentPath)?.metadata.navigationTransparent).toBe(true);
    const recent = await fs.driver.getChildren(recentPath), sessions = recent.filter(row => isSession(row.path));
    expect(sessions).toHaveLength(10); expect(peer.list).toHaveBeenCalledTimes(3); expect(peer.inspect).not.toHaveBeenCalled();
    expect(new Set(sessions.map(row => row.metadata.harnessKind))).toEqual(new Set(['nestos', 'codex', 'dsht', 'claudecode']));
    expect(sessions.map(row => row.modifiedAt)).toEqual(Array.from({length: 10}, (_, i) => 10000 - i));
    expect((await fs.driver.getNode(sessions[0]!.path))?.metadata.navigationTarget).toBe(conversationResourcePath(sessions[0]!.path));
    expect(recent.every(row => row.parentPath === recentPath)).toBe(true);
    const more = recent.find(row => row.metadata.conversationMore)!;
    expect(conversationResourcePath(more.path)).toBe(projectConversationsPath(project.path));
    const found: string[] = []; let path: string | undefined = conversationResourcePath(more.path);
    while (path) {
        const rows = await fs.driver.getChildren(path);
        expect(rows.every(row => row.parentPath === path)).toBe(true);
        const entries = rows.filter(row => isSession(row.path)); expect(entries.length).toBeLessThanOrEqual(50);
        found.push(...entries.map(row => conversationResourcePath(row.path)));
        path = rows.find(row => row.metadata.conversationMore)?.path;
    }
    expect(found).toHaveLength(140); expect(new Set(found).size).toBe(140);
    expect(peer.close.mock.calls.length).toBe(4);
});

it('keeps healthy harnesses visible after one failure and respects read-only creation capabilities', async () => {
    const {project, peer, mounts, fs} = await setup(), read = peer.list.getMockImplementation()!;
    peer.list.mockImplementation(async (profile, query) => {if (profile === 'codex') throw new Error('offline'); return read(profile, query);});
    const rows = await fs.driver.getChildren(projectConversationsPath(project.path, {recent: true}));
    expect(rows.filter(row => isSession(row.path))).toHaveLength(10);
    expect(rows.some(row => row.metadata._disabled)).toBe(true);
    expect(rows.some(row => row.metadata.harnessKind === 'dsht')).toBe(true);
    mounts[0]!.access = 'ro';
    const all = await fs.driver.getChildren(projectConversationsPath(project.path));
    expect(all.some(row => {const target = resolveBrowserTarget(row.path); return target.kind === 'remote' && target.draft;})).toBe(false);
});

it('reads local and remote archived sessions only in the selected archive list', async () => {
    const {project, peer, fs, archivedLocalId} = await setup(0, true);
    const id = 'archived%name+中文', original = peer.list.getMockImplementation()!;
    peer.list.mockImplementation(async (profile, query) => {
        if ((query as {archived?: boolean})?.archived) return {sessions: profile === 'codex' ? [{id, title: 'Archived',
            updatedAt: 10001, status: 'idle', cwd: null, resumable: false}] : [], nextCursor: null};
        return original(profile, query);
    });
    const view = await browser!.readDirectory!(folderBrowserPath(project.path));
    const archived = (entries: typeof view.nodes) => entries.filter(row => {
        const target = resolveBrowserTarget(row.path);
        return target.kind === 'remote' && target.archived;
    });
    expect(archived(view.nodes)).toHaveLength(0);
    const isLocalArchive = (row: typeof view.nodes[number]) => row.metadata.title === 'NestOS 0';
    expect(view.nodes.some(isLocalArchive)).toBe(false);
    expect((await fs.driver.getChildren(projectConversationsPath(project.path))).some(isLocalArchive)).toBe(false);
    expect(peer.list).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({archived: true}), expect.anything());
    await browser!.setSessionFilter!('remote:' + JSON.stringify(['server', 'dsht']));
    const archives = (await browser!.readDirectory!(projectConversationsPath(project.path, {archived: true}))).nodes;
    expect(archives).toHaveLength(2);
    const [remote] = archived(archives);
    expect(remote).toMatchObject({type: 'file', icon: ACTION_ICONS.archive, metadata: {title: 'Archived'}});
    expect(resolveBrowserTarget(remote!.path)).toMatchObject({kind: 'remote', nativeSessionId: id, archived: true});
    const localRow = archives.find(isLocalArchive)!;
    expect(localRow.icon).toBe(ACTION_ICONS.archive);
    expect(resolveBrowserTarget(localRow.path)).toMatchObject({kind: 'session', sessionId: archivedLocalId});
});

it('filters before recent and full pagination, keeps files/favorites, and isolates another browser view', async () => {
    const {project, fs} = await setup(61), collection = projectConversationsPath(project.path);
    await browser!.setSessionFilter!('writer');
    const root = await fs.driver.getChildren(folderBrowserPath(project.path));
    expect(root.some(row => resolveBrowserTarget(row.path).kind === 'favorites')).toBe(true);
    expect(root.some(row => resolveBrowserTarget(row.path).kind === 'project-files')).toBe(true);
    const recent = (await fs.driver.getChildren(projectConversationsPath(project.path, {recent: true}))).filter(row => isSession(row.path));
    expect(recent).toHaveLength(10); expect(recent.every(row => row.metadata.createdWithAgentId === 'writer')).toBe(true);
    const first = await fs.driver.getChildren(collection), next = first.find(row => row.metadata.conversationMore)!.path;
    expect(first.filter(row => isSession(row.path))).toHaveLength(50);
    expect((await fs.driver.getChildren(next)).filter(row => isSession(row.path))).toHaveLength(11);
    await browser!.setSessionFilter!('other');
    await expect(fs.driver.getChildren(next)).rejects.toThrow();
    const second = await createSessionBrowser({repository: app!.sessionRepository, projects: app!.projects, files: app!.sessionFiles, kernel: app!.kernel.kernel});
    try {expect((await second.fs.driver.getChildren(collection)).filter(row => isSession(row.path))).toHaveLength(50);}
    finally {await second.dispose();}
    await browser!.setSessionFilter!();
    expect((await fs.driver.getChildren(collection)).filter(row => isSession(row.path))).toHaveLength(50);
});

it('shows one fixed new-conversation entry in remote projects and filters the selected remote profile', async () => {
    const {project, fs} = await setup(), rows = await fs.driver.getChildren(folderBrowserPath(project.path));
    const draft = rows.find(row => resolveBrowserTarget(row.path).kind === 'project-draft');
    expect(draft?.metadata._fixedEntry).toBe(true);
    const composer = await app!.projects.drafts.open(project.project.id, await app!.projects.sessionFolder(project));
    await expect(composer.prepare()).rejects.toMatchObject({code: 'EACCES'});
    await browser!.setSessionFilter!('remote:' + JSON.stringify(['server', 'codex']));
    const entries = await fs.driver.getChildren(projectConversationsPath(project.path, {recent: true}));
    expect(entries.filter(row => isSession(row.path))).toHaveLength(10);
    expect(entries.filter(row => isSession(row.path)).every(row => row.metadata.harnessProfileId === 'codex')).toBe(true);
});

it('keeps an unavailable local source visible without parsing its disabled row as a native identity', async () => {
    const {project} = await setup();
    vi.spyOn(app!.sessionRepository, 'listSummariesInFolder').mockRejectedValueOnce(Object.assign(new Error('unavailable'), {code: 'EIO'}));
    const directory = await browser!.readDirectory!(folderBrowserPath(project.path));
    expect(directory.nodes.some(node => node.metadata._disabled)).toBe(true);
    expect(directory.directories.some(seed => seed.path.endsWith('/@recent-conversations'))).toBe(true);
});

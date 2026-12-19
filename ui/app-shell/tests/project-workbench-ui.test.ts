import { createTestWorkbench } from './helpers/application';
// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { t } from '@nestos/common';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { SessionRepository } from '@nestos/llm-session';
import { createApplicationRuntime, DirectoryMountService, SessionFilesService, ProjectService, folderBrowserPath } from '@nestos/app-core';
import { bindApplicationBackend, bindLocalApplicationServices } from '@nestos/app-core/host';
import { projectConversationEntryPath, projectConversationsPath } from '@nestos/app-contracts';
import { SessionWorkbench } from '../src/projects/SessionWorkbench';

it('deletes selected management sessions from the Tags sidebar after one confirmation', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', startupMode: 'interactive', digitalTwinAutoStart: false});
    const backend = bindApplicationBackend(bindLocalApplicationServices(runtime));
    const port = backend.superadmin!;
    await port.workbenchProject!();
    const [first, second] = await Promise.all([port.createSessionDraft({title: 'Managed delete A'}), port.createSessionDraft({title: 'Managed delete B'})]);
    const child = await port.createSessionDraft({title: 'Managed nested child'});
    const grandchild = await port.createSessionDraft({title: 'Managed nested grandchild'});
    await runtime.sessionRepository.updateManifest(child.sessionId, {parentSessionId: first.sessionId});
    await runtime.sessionRepository.updateManifest(grandchild.sessionId, {parentSessionId: child.sessionId});
    const family = [first.sessionId, child.sessionId, grandchild.sessionId];
    const archive = (archived: boolean) => port.setSessionsArchived({sessionIds: [first.sessionId], operationId: archived ? 'archive-family' : 'restore-family', archived});
    for (const archived of [true, false]) {
        const receipt = await archive(archived);
        expect(receipt.items.map(item => item.sessionId)).toEqual(family);
        expect(receipt.items.every(item => item.status === 'succeeded' && !!item.archivedAt === archived)).toBe(true);
    }
    const kept = await runtime.projects.sessions.create('Ordinary retained', null);
    const sidebar = document.createElement('div'), container = document.createElement('div');
    document.body.append(sidebar, container);
    const confirm = vi.fn((_message: string) => false); vi.stubGlobal('confirm', confirm);
    const factory = vi.fn(async (_host: HTMLElement, _options: {mountMoreMenu?(container: HTMLElement): () => void}) => ({destroy() {}}));
    const mcpGrants = {list: vi.fn(), issue: vi.fn(), revoke: vi.fn()};
    const workbench = new SessionWorkbench({backend, repository: runtime.sessionRepository, files: runtime.sessionFiles,
        projects: runtime.projects, kernel: runtime.kernel.kernel, sidebar, container, factory: factory as never, fileFactory: factory as never,
        management: {port, canOperate: false, isAdmin: false, mcpGrants}, onSelect() {}});
    const rows = () => [...sidebar.querySelectorAll<HTMLButtonElement>('.workbench-tag-row__main')];
    const managed = () => rows().filter(row => row.textContent?.includes('Managed delete'));
    try {
        await workbench.start();
        sidebar.querySelector<HTMLButtonElement>('[data-sidebar-view="tags"]')!.click();
        await vi.waitFor(() => expect(managed(), sidebar.textContent ?? '').toHaveLength(2));
        for (const row of managed()) row.dispatchEvent(new MouseEvent('click', {bubbles: true, ctrlKey: true}));
        const remove = sidebar.querySelector<HTMLButtonElement>('[data-bulk-action="bulk-delete"]')!;
        remove.click();
        await vi.waitFor(() => expect(remove.disabled).toBe(false));
        expect((await port.listSessions()).map(row => row.sessionId)).toEqual(expect.arrayContaining([first.sessionId, second.sessionId]));
        confirm.mockReturnValue(true);
        remove.click();
        await vi.waitFor(() => expect(managed()).toHaveLength(0));
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(confirm.mock.lastCall?.[0]).toContain('4');
        await vi.waitFor(async () => {
            await expect(runtime.sessionRepository.getManifest(first.sessionId)).rejects.toMatchObject({code: 'ENOENT'});
            await expect(runtime.sessionRepository.getManifest(second.sessionId)).rejects.toMatchObject({code: 'ENOENT'});
            await expect(runtime.sessionRepository.getManifest(child.sessionId)).rejects.toMatchObject({code: 'ENOENT'});
            await expect(runtime.sessionRepository.getManifest(grandchild.sessionId)).rejects.toMatchObject({code: 'ENOENT'});
        });
        expect((await runtime.sessionRepository.getManifest(kept)).id).toBe(kept);
        const createManaged = vi.spyOn(port, 'createSessionDraft');
        sidebar.querySelector<HTMLButtonElement>('[data-action="create-superadmin-session"]')!.click();
        await vi.waitFor(() => expect(createManaged).toHaveBeenCalledOnce());
        const created = await createManaged.mock.results[0]!.value;
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toContain(created.sessionId));
        expect((await runtime.sessionRepository.getManifest(created.sessionId)).folder).toBe('/@superadmin/@sessions');
        await runtime.sessionRepository.updateUIState(created.sessionId, {branchDrafts: {main: {inputText: '未发送的草稿'}}});
        await vi.waitFor(() => expect(sidebar.querySelector<HTMLButtonElement>('[data-action="create-superadmin-session"]')?.disabled).toBe(false));
        sidebar.querySelector<HTMLButtonElement>('[data-action="create-superadmin-session"]')!.click();
        await vi.waitFor(() => expect(createManaged).toHaveBeenCalledTimes(2));
        expect((await createManaged.mock.results[1]!.value).sessionId).toBe(created.sessionId);
        sidebar.querySelector<HTMLButtonElement>('[data-sidebar-view="navigation"]')!.click();
        await workbench.setNavigationVisible(true);
        await workbench.openResource(folderBrowserPath('/@superadmin'));
        const plus = sidebar.querySelector<HTMLButtonElement>('.workbench-project-navigation__create')!;
        await vi.waitFor(() => expect(plus.hidden || plus.disabled).toBe(false));
        plus.click();
        await vi.waitFor(() => expect(createManaged).toHaveBeenCalledTimes(3));
        expect((await createManaged.mock.results[2]!.value).sessionId).toBe(created.sessionId);
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toContain(created.sessionId));
        expect((await runtime.sessionRepository.getManifest(created.sessionId)).uiState?.branchDrafts?.main?.inputText).toBe('未发送的草稿');
        expect(await port.listSessions()).toHaveLength(1);
        const menu = document.createElement('div');
        const release = factory.mock.lastCall?.[1].mountMoreMenu?.(menu);
        expect(menu.querySelector('[data-action="open-mcp-grants"]')?.textContent).toBe(t('mcpGrants.title'));
        expect(mcpGrants.list).not.toHaveBeenCalled();
        const chains = menu.querySelector<HTMLButtonElement>('[data-action="open-management-room-chains"]')!;
        expect(chains.textContent).toBe(t('room.chain.title'));
        chains.click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe('@room/root/chains'));
        release?.();
    } finally {await workbench.destroy(); await runtime.dispose(); sidebar.remove(); container.remove(); vi.unstubAllGlobals();}
});

it('creates project Sessions from the selected project and edits its files in the same tree', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root, async id => { await projects.initializeSession(id); }); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('admin-home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    const other = await projects.create('Research');
    const allFavorites = vi.spyOn(projects, 'navigationFavorites');
    const projectPath = folderBrowserPath(other.path);
    const owner = await projects.openFiles(other.path);
    await owner.fs.driver.createFile({ parentPath: '/', name: 'notes.md', content: 'research notes' }); await owner.dispose();
    const kernel = { onChanged: () => () => {}, async *listSessions() {},
        closeSession: vi.fn(async () => {}), sessionStat: vi.fn(async () => ({ phase: 'closed' })), removeSession: vi.fn(async () => {}) };
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const appendDraft = vi.fn(async () => {});
    const chat = vi.fn(async (element: HTMLElement, _options: any) => { element.textContent = 'chat'; return { destroy: vi.fn(), commands: {appendDraft} }; });
    const file = vi.fn(async (element: HTMLElement, options: any) => { element.textContent = 'file'; return {
        destroy: vi.fn(), setTitle: vi.fn(), navigateTo: vi.fn(async () => {}), updateNodeId: (path: string) => { options.target.path = path; },
    }; });
    const chatFromFile = vi.fn(async () => {});
    const workbench = createTestWorkbench({ workbenchState: {load: () => ({version: 1, sidebarView: 'navigation'}), save() {}}, sidebar: sidebar, container: main, repository: repository, files: files, factory: chat as any, onSelect: () => {}, hostContext: { chatFromFile, toggleSidebar() {}, navigate: async () => {} }, kernel: kernel as any, fileFactory: file as any, directoryMounts: mounts, sessionSkills: undefined, manageMemory: undefined, flows: undefined, projects: projects });
    try {
        await workbench.start();
        await expect(workbench.createResource({ parentPath: '/' })).rejects.toThrow('请在项目内创建会话');
        await workbench.openResource('/');
        const selector = sidebar.querySelector<HTMLSelectElement>('.vfs-scope-selector')!;
        expect(selector.value).toBe('/');
        const projectHeader = sidebar.querySelector<HTMLElement>(`[data-item-id="${projectPath}"] .vfs-directory-item__header`)!;
        expect(projectHeader).not.toBeNull(); projectHeader.click();
        expect(workbench.getActiveResourceId()).toBe('/');
        projectHeader.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe(projectPath));
        const projectPanel = main.querySelector('.workbench-tabs__panel:not([hidden])')!;
        await vi.waitFor(() => expect(projectPanel.querySelector(`[data-resource-id="${projectPath}/@files"]`)).not.toBeNull());
        expect(selector.value).toBe(projectPath);
        const initialSessions = (await repository.listSummaries()).length;
        expect(projectPanel.querySelector(`[data-resource-id="${projectPath}/@new"]`)).not.toBeNull();
        await workbench.openResource(projectPath + '/@new');
        expect(chat.mock.calls.at(-1)![1].sessionDraft).toBeDefined();
        const save = chat.mock.calls.at(-1)![1].saveProjectAttachment, signal = new AbortController().signal;
        const content = new Uint8Array([0, 255, 20]).buffer;
        expect(await save('paste.bin', content, signal)).toBe('./paste.bin');
        await expect(save('paste.bin', new ArrayBuffer(0), signal)).rejects.toThrow();
        const saved = await projects.openFiles(other.path);
        try {
            expect(await saved.fs.driver.readContent('/paste.bin', {encoding: 'binary'})).toEqual(content);
        } finally {await saved.dispose();}
        expect((await repository.listSummaries()).length).toBe(initialSessions);
        await workbench.openResource(projectPath);
        expect(sidebar.querySelector(`[data-item-id="${folderBrowserPath((await projects.personal()).path)}"]`)).toBeNull();
        selector.value = '/'; selector.dispatchEvent(new Event('change', {bubbles: true}));
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe('/'));
        await workbench.startSessionDraft(projectPath);
        expect(selector.value).toBe('/');
        expect(sidebar.querySelector(`[data-item-id="${folderBrowserPath((await projects.personal()).path)}"]`)).not.toBeNull();
        selector.value = projectPath; selector.dispatchEvent(new Event('change', { bubbles: true }));
        await vi.waitFor(() => expect(selector.value).toBe(projectPath));
        await workbench.openResource(projectPath);
        const navigation = sidebar.querySelector('.vfs-sidebar__navigation')!;
        expect(navigation.textContent).toContain('Research');
        expect(navigation.querySelector(`[data-item-id="${projectPath}/@favorites"]`)).toBeNull();
        expect(navigation.querySelector('[data-favorites-toggle]')).not.toBeNull();
        navigation.querySelector<HTMLButtonElement>('[data-project-scope="files"]')!.click();
        await vi.waitFor(() => {
            expect(navigation.querySelector(`[data-item-id="${projectPath}/@files/notes.md"]`)).not.toBeNull();
            expect(navigation.querySelector(`[data-item-id="${projectPath}/@files"]`)).toBeNull();
        });
        const header = navigation.querySelector('.workbench-project-navigation')!;
        await vi.waitFor(() => {
            expect(selector.value).toBe(projectPath);
            expect(navigation.querySelector<HTMLButtonElement>('[data-action=project-up]')?.hidden).toBe(false);
            expect(navigation.querySelector<HTMLButtonElement>('.workbench-project-resource-actions .workbench-project-navigation__create')?.hidden).toBe(true);
            expect(header.querySelector(':scope > [data-project-action=settings]')).toBeNull();
            expect(header.querySelector('details [data-project-action=settings]')).not.toBeNull();
        });
        expect(header.querySelector('[data-action=refresh]')).toBeNull();
        expect(header.querySelector('details [data-project-action=refresh]')).not.toBeNull();
        expect(header.querySelector<HTMLButtonElement>('[data-action=create-project]')?.hidden ?? true).toBe(true);
        expect(navigation.querySelector('[data-directory-action]')).toBeNull();
        const imported = vi.spyOn(workbench as any, 'importSelection').mockResolvedValue(undefined);
        const exported = vi.spyOn(workbench as any, 'exportSelection').mockResolvedValue(undefined);
        const more = header.querySelector<HTMLElement>('.workbench-project-navigation__menu > summary')!;
        for (const [action, command] of [['import', imported], ['export', exported]] as const) {
            more.click();
            const button = header.querySelector<HTMLButtonElement>(`details [data-project-action="${action}"]`)!;
            expect(button.querySelector('svg')).not.toBeNull();
            button.click();
            await vi.waitFor(() => expect(command).toHaveBeenCalledWith({ selectedIds: [projectPath], activeId: projectPath, parentPath: projectPath }));
        }
        imported.mockRestore(); exported.mockRestore();

        expect(sidebar.querySelector('.vfs-columns')).toBeNull();
        const beforeDraft = (await repository.listSummaries()).length;
        await workbench.startSessionDraft(projectPath);
        expect((await repository.listSummaries()).length).toBe(beforeDraft);
        expect(chat.mock.calls.at(-1)![1].sessionDraft).toBeDefined();
        expect(navigation.querySelector('[aria-current="page"]')?.getAttribute('aria-label')).toBe('新会话');
        await chat.mock.calls.at(-1)![1].sessionDraft.save('persisted composer');
        const personal = await projects.personal();
        await workbench.startSessionDraft(folderBrowserPath(personal.path));
        expect(selector.value).toBe(projectPath);
        const personalSession = await workbench.createResource();
        expect((await repository.getManifest(personalSession)).folder).toBe(await projects.sessionFolder(personal));
        expect(selector.value).toBe(projectPath);
        await workbench.openResource(projectPath);
        const openedDrafts = chat.mock.calls.length;
        await workbench.restoreResource(`draft:${other.project.id}`);
        expect(chat).toHaveBeenCalledTimes(openedDrafts);
        expect(workbench.getActiveResourceId()).toBe(`draft:${other.project.id}`);
        const session = await workbench.createResource();
        expect((await repository.getManifest(session)).folder).toBe(other.path + '/@sessions');
        const beforeSwitch = (await repository.listSummaries()).length;
        const incoming = {text: 'Continue with another executor', files: [new File(['context'], 'context.txt')]};
        const switchTarget = chat.mock.calls.at(-1)![1].onStartConversationDraft;
        expect(switchTarget).toBeTypeOf('function'); await switchTarget(incoming);
        expect(workbench.getActiveResourceId()).toBe(`draft:${other.project.id}`);
        expect(appendDraft).toHaveBeenCalledExactlyOnceWith(incoming);
        expect((await repository.listSummaries()).length).toBe(beforeSwitch);
        await workbench.openResource(projectPath);
        await workbench.openResource(projectPath + '/@files');
        expect(main.querySelector(`[data-resource="${projectPath}"]`)).toBeNull();
        const activePanel = () => main.querySelector('.workbench-tabs__panel:not([hidden])')!;
        expect(activePanel().querySelector('.workbench-directory__table')?.textContent).toContain('notes.md');
        expect(activePanel().textContent).toContain('修改时间');
        expect(activePanel().querySelector<HTMLButtonElement>('.workbench-directory__name')?.title).toContain('创建时间');
        await vi.waitFor(() => expect(navigation.querySelector(`[data-item-id="${projectPath}/@files/notes.md"]`)).not.toBeNull());
        await workbench.openResource(projectPath + '/@files/notes.md');
        expect(file.mock.calls.at(-1)![1].initialContent).toBe('research notes');
        expect(main.querySelector('.project-workbench__context')).toBeNull();
        expect(main.querySelector('.workbench-tabs__tab.is-active .workbench-tabs__context')?.textContent).toBe('Research');
        expect(file.mock.calls.at(-1)![1].title).not.toContain('Research');
        const options = file.mock.calls.at(-1)![1];
        const activeBeforeRefresh = workbench.getActiveResourceId();
        const filePanel = main.querySelector('.workbench-tabs__panel:not([hidden])');
        const refreshButton = header.querySelector<HTMLButtonElement>('details [data-project-action="refresh"]')!;
        const refreshed = vi.spyOn(workbench as any, 'refresh');
        refreshButton.click(); refreshButton.click();
        await vi.waitFor(() => expect(refreshed).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(refreshButton.disabled).toBe(false)); refreshed.mockRestore();
        expect(workbench.getActiveResourceId()).toBe(activeBeforeRefresh);
        expect(main.querySelector('.workbench-tabs__panel:not([hidden])')).toBe(filePanel);
        expect(options.signal.aborted).toBe(false); expect(file).toHaveBeenCalledOnce();
        await options.hostContext.saveContent('/workspace/notes.md', 'edited in workbench');
        const quote = { path: '/workspace/notes.md', content: 'selected', selection: true };
        await options.hostContext.chatFromFile(quote);
        expect(chatFromFile).toHaveBeenCalledWith(quote, { projectFolder: other.path });
        const fileTab = () => main.querySelector<HTMLElement>(`[data-resource="${projectPath}/@files/notes.md"].workbench-tabs__tab`)!;
        expect(fileTab().dataset.tabId).toBe('workbench');
        fileTab().querySelector<HTMLButtonElement>('.workbench-tabs__pin')!.click();
        expect(fileTab().dataset.tabId).toBe(`workbench-${other.project.id}-notes.md`);
        await workbench.openResource(projectPath);
        expect(options.signal.aborted).toBe(false);
        await options.files.fs.driver.rename('/workspace/notes.md', 'renamed.txt');
        await vi.waitFor(() => expect(options.target.path).toBe('/workspace/renamed.txt'));
        await workbench.openResource(projectPath + '/@files/renamed.txt');
        expect(main.querySelector('.workbench-tabs__tab.is-active .workbench-tabs__context')?.textContent).toBe('Research');
        expect((await projects.get(other.project.id))?.name).toBe('Research');
        expect(file).toHaveBeenCalledOnce();
        await options.hostContext.saveContent(options.target.path, 'saved after rename');
        expect(await options.files.fs.driver.readContent('/workspace/renamed.txt', { encoding: 'utf-8' })).toBe('saved after rename');
        expect(await options.files.fs.driver.exists('/workspace/notes.md')).toBe(false);
        await workbench.openResource(projectPath + '/@files');
        const favoriteButton = () => activePanel().querySelector<HTMLButtonElement>(`[data-resource-id="${projectPath}/@files/renamed.txt"] [data-action="favorite-toggle"]`);
        await vi.waitFor(() => expect(favoriteButton()?.getAttribute('aria-label')).toBe('收藏'));
        favoriteButton()!.click();
        await vi.waitFor(async () => expect(await projects.favorites.list(other.project.id)).toHaveLength(1));
        const favorite = (await projects.favorites.list(other.project.id))[0];
        await workbench.openResource(projectPath + '/@favorites');
        expect(activePanel().textContent).toContain('收藏夹');
        await workbench.openResource(projectPath + '/@favorites/' + favorite.id);
        expect(workbench.getActiveResourceId()).toBe(projectPath + '/@files/renamed.txt');
        expect(allFavorites).not.toHaveBeenCalled();
        allFavorites.mockResolvedValueOnce([{projectId: other.project.id, projectName: 'Research', folder: other.path, error: 'read-failed'}]);
        sidebar.querySelector<HTMLButtonElement>('[data-favorites-toggle]')!.click();
        const retry = () => sidebar.querySelector<HTMLButtonElement>('[data-section="favorites"] .workbench-favorites button');
        await vi.waitFor(() => expect(retry()?.textContent).toBe(t('workbench.favorites.retry', {project: 'Research'})));
        retry()!.click();
        const shortcut = () => sidebar.querySelector<HTMLButtonElement>('[data-section="favorites"] .workbench-favorites button[aria-label="Research · /renamed.txt"]');
        await vi.waitFor(() => expect(shortcut()?.textContent).toContain('Research'));
        await workbench.openResource('/');
        shortcut()!.click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe(projectPath + '/@files/renamed.txt'));
        sidebar.querySelector<HTMLButtonElement>('[data-favorites-toggle]')!.click();
        expect(file).toHaveBeenCalledOnce();
        const child = await workbench.createChild(session);
        const sibling = await workbench.createChild(session);
        expect((await repository.getManifest(child)).parentSessionId).toBe(session);
        expect((await repository.getManifest(sibling)).parentSessionId).toBe(session);
        await workbench.openResource(projectPath);
        navigation.querySelector<HTMLButtonElement>('[data-project-scope="sessions"]')!.click();
        const parentPath = projectConversationEntryPath(projectConversationsPath(other.path, {recent: true}), folderBrowserPath((await repository.getManifest(session)).folder!) + '/' + session);
        const familyToggle = () => sidebar.querySelector<HTMLButtonElement>(`[data-item-id="${parentPath}"] .vfs-node-item__children-toggle`);
        await vi.waitFor(() => expect(familyToggle()?.textContent).toContain('2'));
        await workbench.openResource(folderBrowserPath((await repository.getManifest(child)).folder!) + '/' + child);
        await vi.waitFor(() => expect(familyToggle()?.getAttribute('aria-expanded')).toBe('true'));
        for (const id of [session, child, sibling]) {
            const path = projectConversationEntryPath(projectConversationsPath(other.path, {recent: true}), folderBrowserPath((await repository.getManifest(id)).folder!) + '/' + id);
            await vi.waitFor(() => expect(sidebar.querySelector(`[data-item-id="${path}"]`)).not.toBeNull());
        }
        expect(main.querySelector('.session-family__toolbar')).toBeNull();
        expect(chat.mock.calls.at(-1)![1].mountMoreMenu).toBeTypeOf('function');
        expect(sidebar.querySelector('.vfs-columns')).toBeNull();
        await workbench.openResource('/');
        expect(selector.value).toBe('/');
        expect(navigation.textContent).toContain('Research');
        await workbench.openResource(projectPath + '/@files/renamed.txt');
        expect(selector.value).toBe('/');
        expect(file).toHaveBeenCalledOnce();
        const linked = await projects.openFiles(other.path);
        await linked.fs.driver.createFile({ parentPath: '/', name: 'linked.md', content: '# Intro\nLinked content' }); await linked.dispose();
        await workbench.openResource(projectPath + '/@favorites/' + favorite.id);
        await options.hostContext.openFile('/workspace/linked.md', 'intro');
        expect(workbench.getActiveResourceId()).toBe(projectPath + '/@files/linked.md');
        expect(file.mock.calls.at(-1)![1].initialContent).toContain('Linked content');
        expect(file.mock.results.at(-1)!.value && (await file.mock.results.at(-1)!.value).navigateTo).toHaveBeenCalledWith({ elementId: 'intro' });
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        document.body.replaceChildren(); vi.unstubAllGlobals();
    }
});

it('restores a bookmark inside an unreachable remote project without aborting bootstrap', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root, async id => { await projects.initializeSession(id); }); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('admin-home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    const remote = await projects.create('Remote');
    const existing = await repository.createSession('Existing history', await projects.sessionFolder(remote));
    // Only the affected project is offline; the rest of the workbench must keep working.
    projects.remoteMounts = {
        onChange: () => () => {}, async compose(_id: string, owner: unknown) { return owner; }, async checkConnections() {}, projectOffline: () => true, degraded: () => true,
        list: () => [], status: () => 'offline', connectionStatus: () => 'offline', connection: () => { throw new Error('none'); },
        projectStatus: async () => ({mounts: [{failure: {code: 'ETIMEDOUT', reason: 'timeout'}}]}),
        connections: () => [], assertUnmountable: async () => {}, forgetProject: async () => {}, dispose: async () => {},
    } as never;
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const workbench = createTestWorkbench({ workbenchState: {load: () => ({version: 1, sidebarView: 'navigation'}), save() {}}, sidebar, container: main, repository, files, factory: (async () => ({ destroy: vi.fn() })) as never,
        onSelect: () => {}, hostContext: { chatFromFile: async () => {}, toggleSidebar() {}, navigate: async () => {} }, kernel: { onChanged: () => () => {}, async *listSessions() {} } as never,
        fileFactory: (async () => ({ destroy: vi.fn() })) as never, directoryMounts: mounts, sessionSkills: undefined, manageMemory: undefined, flows: undefined, projects });
    try {
        await workbench.start();
        await expect(workbench.restoreResource(folderBrowserPath(remote.path))).resolves.toBeUndefined();
        const panel = () => main.querySelector<HTMLElement>('.workbench-tabs__panel:not([hidden])')!;
        expect(panel().inert).not.toBe(true);
        const create = sidebar.querySelector<HTMLButtonElement>('.workbench-project-navigation__create');
        expect(create?.disabled).toBe(true);
        await expect(workbench.createResource({ parentPath: folderBrowserPath(remote.path) })).rejects.toThrow();
        await workbench.openResource(folderBrowserPath(remote.path) + '/@files');
        expect(panel().inert).not.toBe(true);
        expect(workbench.getActiveResourceId()).toBe(folderBrowserPath(remote.path) + '/@files');
        expect(main.textContent).toContain('远程文件无法连接');
        expect(main.textContent).toContain('ETIMEDOUT');
        expect([...main.querySelectorAll('button')].map(button => button.textContent)).toEqual(expect.arrayContaining([t('diagnostics.check'), t('diagnostics.projectStatus')]));
        await workbench.openResource(`${folderBrowserPath(await projects.sessionFolder(remote))}/${existing}`);
        expect(panel().inert).not.toBe(true);
        expect(workbench.getActiveResourceId()).toContain(existing);
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        document.body.replaceChildren(); vi.unstubAllGlobals();
    }
});

it('follows the active editor when showing child sessions in Tags', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', startupMode: 'interactive', digitalTwinAutoStart: false});
    const backend = bindApplicationBackend(bindLocalApplicationServices(runtime));
    const port = backend.superadmin!;
    await port.workbenchProject!();
    const parent = await port.createSessionDraft({title: 'Family parent'});
    const child = await port.createSessionDraft({title: 'Family child'});
    const other = await port.createSessionDraft({title: 'Other session'});
    await runtime.sessionRepository.updateManifest(child.sessionId, {parentSessionId: parent.sessionId});
    const sidebar = document.createElement('div'), container = document.createElement('div');
    document.body.append(sidebar, container);
    const factory = vi.fn(async () => {
        expect(t('superadmin.batch.goal', {goal: 'Overview'})).toContain('Overview');
        return {destroy() {}};
    });
    const workbench = new SessionWorkbench({backend, repository: runtime.sessionRepository, files: runtime.sessionFiles,
        projects: runtime.projects, kernel: runtime.kernel.kernel, sidebar, container, factory: factory as never,
        management: {port, canOperate: false, isAdmin: false}, onSelect() {}});
    const expanded = () => sidebar.querySelector('.workbench-tag-family__toggle')?.getAttribute('aria-expanded');
    try {
        await workbench.start();
        sidebar.querySelector<HTMLButtonElement>('[data-sidebar-view="tags"]')!.click();
        await vi.waitFor(() => expect(expanded()).toBe('false'));
        await workbench.openResource(parent.sessionId);
        expect(factory).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(sidebar.textContent).toContain('Family child'));
        expect(expanded()).toBe('true');
        await workbench.openResource(other.sessionId);
        expect(expanded()).toBe('false');
        await workbench.openResource(parent.sessionId);
        expect(expanded()).toBe('true');
    } finally {await workbench.destroy(); await runtime.dispose(); sidebar.remove(); container.remove();}
});

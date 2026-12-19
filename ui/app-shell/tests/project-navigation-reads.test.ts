import { createTestWorkbench } from './helpers/application';
// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createVFS, MemoryBackend, type IFileSystem } from '@nestos/vfs-core';
import { SessionRepository } from '@nestos/llm-session';
import { DirectoryMountService, ProjectService, SessionFilesService, folderBrowserPath } from '@nestos/app-core';
import { ProjectNavigation } from '../src/projects/ProjectNavigation';
import { projectDreamResource, projectItems } from '../src/projects/navigation-policy';
import {refreshDirectoryList} from '@nestos/vfs-ui';
import { conversationResourcePath } from '@nestos/app-contracts';
import type { DreamService, SessionBrowserPort } from '@nestos/app-contracts/services';
import { t } from '@nestos/common';
import type { EditorOptions } from '@nestos/ui-common-adapter';

const navigationState = {load: () => ({version: 1 as const, sidebarView: 'navigation'}), save() {}};

function actions() {
    return { createProject: vi.fn(), createSession: vi.fn(), createChild: vi.fn(), importItems: vi.fn(),
        exportItems: vi.fn(), report: vi.fn(), retryDeletions: vi.fn(), contentChanged: vi.fn() };
}

async function projectServices(root: IFileSystem, repository: SessionRepository) {
    const files = new SessionFilesService(root); await files.initialize();
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    return { files, mounts, projects: new ProjectService(root, repository, mounts, files) };
}

function holdProjectNavigation(projects: ProjectService, path: string) {
    let release!: () => void, ready = false;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const read = projects.navigation.bind(projects);
    const navigation = vi.spyOn(projects, 'navigation').mockImplementation(async request => {
        const snapshot = await read(request);
        if (request.path === path) {ready = true; await gate;}
        return snapshot;
    });
    return {navigation, isReady: () => ready, release};
}

function observeSidebarReads(workbench: unknown, state: string, project: NonNullable<ReturnType<ProjectNavigation['currentProject']>>) {
    const {browser, directorySeeds, projectNavigation} = workbench as {
        browser: Required<Pick<SessionBrowserPort, 'fs' | 'readDirectory'>>;
        directorySeeds: {readonly generation: number};
        projectNavigation: ProjectNavigation;
    };
    const read = browser.readDirectory.bind(browser);
    const directory = vi.spyOn(browser, 'readDirectory').mockImplementation(async (...args) => {
        const snapshot = await read(...args);
        if (state === 'event') vi.spyOn(directorySeeds, 'generation', 'get').mockReturnValue(directorySeeds.generation + 1);
        if (state === 'project') vi.spyOn(projectNavigation, 'currentProject').mockReturnValueOnce(project);
        return {...snapshot, directories: snapshot.directories.map(item => ({...item, stale: state === 'stale'}))};
    });
    return {directory, list: vi.spyOn(browser.fs.driver, 'getChildren')};
}

it.each(['fresh', 'stale', 'event', 'project'])('prepares the visible Session sidebar once and rejects stale directories (%s)', async state => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const {projects, files, mounts} = await projectServices(root, repository);
    const project = await projects.create('Session sidebar'), folder = await projects.sessionFolder(project);
    const id = await repository.createSession('Visible session', folder);
    const sidebar = document.createElement('aside'), main = document.createElement('main'); document.body.append(sidebar, main);
    const factory = async () => ({destroy() {}}) as never;
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: {onChanged: () => () => {}, async *listSessions() {}} as never, factory, fileFactory: factory,
        hostContext: undefined, onSelect() {}, deferNavigation: true});
    try {
        await workbench.start();
        const {directory, list} = observeSidebarReads(workbench, state, project);
        await workbench.openResource(id);
        expect(directory).not.toHaveBeenCalled();
        await workbench.setNavigationVisible(true);
        await vi.waitFor(() => expect(sidebar.textContent).toContain('Visible session'));
        expect(directory).toHaveBeenCalledExactlyOnceWith(folderBrowserPath(folder), {projectId: null, includeAncestors: true});
        expect(list.mock.calls.some(([path]) => path === '/' || path === folderBrowserPath(project.path))).toBe(state !== 'fresh');
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        sidebar.remove(); main.remove();
    }
});

it('keeps all-project sidebar sessions after refresh and shares project rows with the directory', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository); await projects.ensureStartup();
    const project = await projects.create('Visible'), hidden = await projects.create('Collapsed');
    await projects.sessions.create('Visible conversation', await projects.sessionFolder(project));
    await projects.sessions.create('Collapsed conversation', await projects.sessionFolder(hidden));
    const path = folderBrowserPath(project.path), sidebar = document.createElement('aside'), main = document.createElement('main');
    document.body.append(sidebar, main);
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: { onChanged: () => () => {}, async *listSessions() {} } as never, factory: async () => ({ destroy() {} }) as never, onSelect() {} });
    try {
        await workbench.start();
        const ui = (workbench as unknown as { sidebarUI: import('@nestos/vfs-ui').VFSUIShell }).sidebarUI;
        await ui.expandPath(path); await workbench.refresh();
        expect(sidebar.textContent).toContain('Visible conversation');
        expect(sidebar.querySelector<HTMLSelectElement>('select.vfs-scope-selector')!.value).toBe('/');
        await workbench.openResource(path); await (workbench as unknown as { fileNavigation: Promise<void> }).fileNavigation;
        const panel = main.querySelector<HTMLElement>('.workbench-tabs__panel:not([hidden])')!;
        expect(panel.querySelector('.workbench-directory')?.hasAttribute('data-compact-activity')).toBe(true);
        expect(panel.querySelector('.workbench-directory__activity-time > span > svg')).not.toBeNull();
        await projects.sessions.create('Fresh conversation', await projects.sessionFolder(project));
        await refreshDirectoryList(panel);
        const expected = projectItems(ui.getNode(path)!.children ?? []).map(node => conversationResourcePath(node.id));
        expect([...panel.querySelectorAll<HTMLElement>('[data-resource-id]')].map(row => conversationResourcePath(row.dataset.resourceId!)).filter(id => !id.endsWith('/@favorites')).sort())
            .toEqual([...expected, path + '/@new'].sort());
        expect(panel.textContent).toContain('Visible conversation');
        expect(panel.textContent).toContain('Fresh conversation');
        expect(sidebar.textContent).toContain('Fresh conversation');
    } finally { await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); sidebar.remove(); main.remove(); }
});

it('refreshes both sidebar views after a saved title without a repository notification', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const {projects, mounts, files} = await projectServices(root, repository); await projects.ensureStartup();
    const project = await projects.create('Rename project'), path = folderBrowserPath(project.path);
    const sessionId = await projects.sessions.create('Original title', await projects.sessionFolder(project));
    const sidebar = document.createElement('aside'), main = document.createElement('main');
    document.body.append(sidebar, main);
    const factory = vi.fn(async (_host: HTMLElement, _options: EditorOptions) => ({commands: {}, destroy() {}}));
    const notifications = vi.spyOn(repository, 'subscribe').mockReturnValue(() => {});
    const readWorkbenchTags = vi.fn(async () => {
        const manifest = await repository.getManifest(sessionId);
        const sessionPath = folderBrowserPath(manifest.folder) + '/' + sessionId;
        return {rows: [{key: 'session:' + sessionId, kind: 'session' as const, path: sessionPath, tags: [], activityAt: manifest.updatedAt,
            projectId: project.project.id, projectName: project.name, title: manifest.title}], failures: []};
    });
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: {onChanged: () => () => {}, async *listSessions() {}} as never, factory: factory as never, onSelect() {}}, {readWorkbenchTags});
    try {
        await workbench.start(); await workbench.openResource(path); await workbench.openResource(sessionId);
        const projectView = sidebar.querySelector('[data-section=navigation]')!;
        const tagRows = sidebar.querySelector('.workbench-tags-drawer__list')!;
        await vi.waitFor(() => expect(projectView.textContent).toContain('Original title'));
        sidebar.querySelector<HTMLButtonElement>('[data-sidebar-view=tags]')!.click();
        await vi.waitFor(() => expect(tagRows.textContent).toContain('Original title'));
        const beforeRename = readWorkbenchTags.mock.calls.length;
        await repository.updateManifest(sessionId, {title: 'Saved replacement'});
        const notifyTitle = factory.mock.lastCall![1].onConversationTitle!;
        notifyTitle('Saved replacement'); notifyTitle('Saved replacement');
        await vi.waitFor(() => expect(tagRows.textContent).toContain('Saved replacement'));
        expect(readWorkbenchTags).toHaveBeenCalledTimes(beforeRename + 1);
        sidebar.querySelector<HTMLButtonElement>('[data-sidebar-view=navigation]')!.click();
        await vi.waitFor(() => expect(projectView.textContent).toContain('Saved replacement'), {timeout: 4000});
        expect(factory).toHaveBeenCalledTimes(1);
    } finally {
        await workbench.destroy(); notifications.mockRestore(); await mounts.dispose(); await files.dispose();
        await repository.dispose(); await manager.dispose(); sidebar.remove(); main.remove();
    }
});

it('reconciles the open transcript when a persisted reply advances the session summary', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const {projects, mounts, files} = await projectServices(root, repository); await projects.ensureStartup();
    const project = await projects.create('Replies'), sessionId = await projects.sessions.create('Active chat', await projects.sessionFolder(project));
    const sidebar = document.createElement('aside'), main = document.createElement('main');
    document.body.append(sidebar, main);
    const refreshCommittedResponse = vi.fn(async (_completedAt: number) => {});
    const factory = vi.fn(async () => ({commands: {refreshCommittedResponse}, destroy() {}}));
    const workbench = createTestWorkbench({sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: {onChanged: () => () => {}, async *listSessions() {}} as never, factory: factory as never, onSelect() {}});
    try {
        await workbench.start(); await workbench.openResource(sessionId);
        expect(refreshCommittedResponse).not.toHaveBeenCalled();
        const completedAt = Date.now();
        await repository.writeDocument(sessionId, 'round-test.json', JSON.stringify({id: 'test', status: 'completed', completedAt,
            output: [{role: 'assistant', content: 'Committed answer'}]}));
        await vi.waitFor(() => expect(refreshCommittedResponse).toHaveBeenCalledWith(completedAt), {timeout: 4000});
        expect(factory).toHaveBeenCalledTimes(1);
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        sidebar.remove(); main.remove();
    }
});

it('resolves project folders from one organization snapshot per sync and refresh', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository);
    let navigation: ProjectNavigation | undefined;
    try {
        const project = await projects.create('Demo');
        const commands = actions(); commands.createProject.mockResolvedValue(undefined);
        navigation = new ProjectNavigation(projects, () => undefined, commands);
        expect(navigation.header.querySelector('[data-action="create-project"]')).toBeNull();
        expect(navigation.toolbarContainer.hidden).toBe(false);

        const list = vi.spyOn(repository, 'listSummaries'), folders = vi.spyOn(repository, 'listFolders');
        list.mockClear(); folders.mockClear();
        await navigation.sync(folderBrowserPath(project.path));
        expect(list).not.toHaveBeenCalled();
        expect(folders).toHaveBeenCalledTimes(1);
        expect(navigation.currentProject()?.path).toBe('/Demo');
        expect(navigation.toolbarContainer.hidden).toBe(false);
        expect(navigation.header.querySelector<HTMLButtonElement>('[data-project-action="settings"]')?.hidden).toBe(false);
        expect(navigation.header.querySelector('[data-project-action="settings"]')).not.toBeNull();
        const selector = navigation.context.querySelector('select')!;
        expect(selector.querySelector('option[value="/"]')?.textContent).toBe('所有项目');
        expect(selector.querySelector('option[value="@new-project"]')).toBeNull();
        await navigation.refresh();
        expect(list).not.toHaveBeenCalled();
        expect(folders).toHaveBeenCalledTimes(2);
        expect(navigation.currentProject()?.path).toBe('/Demo');
        list.mockClear();
        await navigation.sync(folderBrowserPath(project.path) + '/@files/notes.md');
        await navigation.refresh();
        expect(list).not.toHaveBeenCalled();
        expect(navigation.currentProject()?.path).toBe('/Demo');
        const unrelated = await projects.create('Unrelated');
        const navigationReads = vi.spyOn(projects.sessions, 'navigation');
        navigationReads.mockClear();
        navigation.showDraft(unrelated);
        expect(navigation.currentProject()?.path).toBe('/Demo');
        expect(selector.value).toBe(folderBrowserPath('/Demo'));
        expect(navigationReads).not.toHaveBeenCalled();
        expect(navigation.resourceActions.querySelector('.workbench-project-navigation__create')?.getAttribute('aria-current')).toBe('false');
        navigation.showDraft(project);
        expect(navigation.resourceActions.querySelector('.workbench-project-navigation__create')?.getAttribute('aria-current')).toBe('page');
        expect(navigationReads).not.toHaveBeenCalled();
    } finally { navigation?.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); }
});

it('boots when the persisted selection names a route this build no longer serves', async () => {
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('admin-home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    // `/@flows` was only a route while Flows were mounted at the root without a project service.
    const restored = { activeId: '/@flows', expandedFolderIds: ['/@flows'], selectedItemIds: [] };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const factory = vi.fn(async () => ({ destroy: vi.fn() }));
    const kernel = { onChanged: () => () => {}, async *listSessions() {} };
    const workbench = createTestWorkbench({  sidebar: sidebar, container: main, repository: repository, files: files,
        factory: factory as never, onSelect: () => {}, hostContext: undefined, kernel: kernel as never,
        fileFactory: factory as never, directoryMounts: mounts, projects: projects, uiPersistence: { load: () => restored, save() {} } });
    try {
        await workbench.start();
        expect(sidebar.querySelector('.vfs-sidebar__navigation')).toBeTruthy();
        expect(sidebar.querySelector('.vfs-columns')).toBeNull();
        expect(workbench.getActiveResourceId()).not.toBe('/@flows');
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        document.body.replaceChildren(); warn.mockRestore(); vi.unstubAllGlobals();
    }
});

it('opens project files before blocked navigation and discards stale navigation on another route', async () => {
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('admin-home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    const startupProject = (await projects.current())!;
    const startupPath = folderBrowserPath(startupProject.path);
    const otherProject = await projects.create('Another project');
    const restored = { expandedFolderIds: [startupPath, startupPath + '/@files', startupPath + '/@files/old'], selectedItemIds: [] };
    const openFiles = vi.spyOn(projects, 'openWorkspace');
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const factory = vi.fn(async () => ({ destroy: vi.fn() }));
    const kernel = { onChanged: () => () => {}, async *listSessions() {} };
    const sync = vi.spyOn(ProjectNavigation.prototype, 'sync');
    let blocked: ReturnType<typeof holdProjectNavigation> | undefined;
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files,
        factory: factory as never, onSelect: () => {}, hostContext: undefined, kernel: kernel as never,
        fileFactory: factory as never, directoryMounts: mounts, projects: projects, uiPersistence: { load: () => restored, save() {} } });
    try {
        await workbench.start();
        expect(openFiles).not.toHaveBeenCalled();
        await workbench.openResource(startupPath);
        // Expand remembered descendants only after the user enters a project.
        await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        expect(openFiles).toHaveBeenCalled();
        const startup = await projects.current();
        expect(startup).toBeDefined();
        expect(sync).toHaveBeenCalledWith(folderBrowserPath(startup!.path), expect.objectContaining({reveal: true}),
            expect.objectContaining({path: folderBrowserPath(startup!.path), project: expect.objectContaining({path: startup!.path})}));
        const owner = await projects.openFiles(startup!.path);
        await owner.fs.driver.createFile({ parentPath: '/', name: 'notes.md', content: 'body before navigation' });
        await owner.dispose();
        await workbench.openResource(folderBrowserPath(otherProject.path));
        await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        const filePath = folderBrowserPath(startup!.path) + '/@files/notes.md';
        blocked = holdProjectNavigation(projects, filePath);
        let ready = false;
        const opening = workbench.openResource(filePath).then(() => { ready = true; });
        await vi.waitFor(() => expect(ready).toBe(true));
        await opening;
        expect(factory).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ initialContent: 'body before navigation' }));
        expect(workbench.getActiveResourceId()).toBe(filePath);
        await vi.waitFor(() => expect(blocked?.isReady()).toBe(true));
        const fileNavigation = (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        await workbench.openResource(folderBrowserPath(startup!.path));
        blocked.release();
        await fileNavigation;
        await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        expect(workbench.getActiveResourceId()).toBe(folderBrowserPath(startup!.path));
        expect(workbench.getNavigationScope()).toBe(startupPath);
        expect(sidebar.querySelector('.vfs-columns')).toBeNull();
        await projects.favorites.toggle(startup!.project.id, { kind: 'file', path: '/workspace/notes.md', nodeType: 'file' }, 'Notes');
        const favorite = (await projects.favorites.list(startup!.project.id))[0];
        let releaseFavorite!: () => void, started!: () => void;
        const favoriteReady = new Promise<void>(resolve => { started = resolve; });
        const gate = new Promise<void>(resolve => { releaseFavorite = resolve; });
        const listFavorites = projects.favorites.list.bind(projects.favorites);
        const listSpy = vi.spyOn(projects.favorites, 'list').mockImplementationOnce(async id => {
            started(); await gate; return listFavorites(id);
        });
        const favoriteOpen = workbench.openResource(startupPath + '/@favorites/' + favorite.id);
        try {
            await favoriteReady;
            await workbench.openResource('/');
        } finally { releaseFavorite(); }
        await favoriteOpen; listSpy.mockRestore();
        expect(workbench.getActiveResourceId()).toBe('/');

    } finally {
        blocked?.release(); blocked?.navigation.mockRestore();
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        document.body.replaceChildren(); vi.unstubAllGlobals(); sync.mockRestore();
    }
});

it('hides an accepted deletion from navigation and shows retry only after cleanup fails', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const style = document.createElement('style');
    style.textContent = readFileSync('src/styles/workspace.css', 'utf8')
        + readFileSync('src/styles/project-sidebar.css', 'utf8'); document.head.append(style);
    const { projects, mounts, files } = await projectServices(root, repository);
    const navigation = new ProjectNavigation(projects, () => undefined, actions());
    document.body.append(navigation.header, navigation.context);
    try {
        await navigation.sync('/');
        const cleanup = navigation.overflow.content.querySelector<HTMLButtonElement>('[data-project-action=retry-deletion]')!;
        const status = navigation.context.querySelector<HTMLElement>('[role=status]')!;
        expect(cleanup.hidden).toBe(true); expect(getComputedStyle(cleanup).display).toBe('none');
        expect(status.hidden).toBe(true);
        const session = await repository.createSession('Pending');
        const operation = await repository.requestSessionDeletion(session, 'navigation-cleanup-test');
        await navigation.refresh();
        expect((await repository.listSummaries()).some(item => item.id === session)).toBe(false);
        expect(cleanup.hidden).toBe(true);
        expect(status.hidden).toBe(true);
        await repository.recordSessionDeletionFailure(session, operation, 'EIO');
        await navigation.refresh();
        expect(cleanup.textContent).toBe(t('project.retryDeletion', {count: 1})); expect(cleanup.hidden).toBe(false);
        expect(getComputedStyle(cleanup).display).not.toBe('none');
        expect(status.textContent).toBe(t('project.deletionFailed', {count: 1})); expect(status.hidden).toBe(false);
        await repository.deleteSession(session); await navigation.refresh();
        expect(cleanup.hidden).toBe(true); expect(getComputedStyle(cleanup).display).toBe('none');
        expect(status.hidden).toBe(true);
    } finally { navigation.destroy(); navigation.header.remove(); navigation.context.remove(); style.remove(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); }
});

it('renders directory entries before blocked sidebar navigation and ignores its late result after another route opens', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/'), repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository);
    files.registerSource('home', await manager.openFileSystem('/home/admin')); await projects.ensureStartup();
    const project = (await projects.current())!, path = folderBrowserPath(project.path);
    const source = await projects.openFiles(project.path);
    await source.fs.driver.createDirectory({parentPath: '/', name: 'docs'});
    await source.fs.driver.createFile({parentPath: '/docs', name: 'ready.md', content: 'Ready'}); await source.dispose();
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const kernel = {onChanged: () => () => {}, async *listSessions() {}};
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: kernel as never, factory: async () => ({destroy() {}}) as never, onSelect() {}});
    let blocked: ReturnType<typeof holdProjectNavigation> | undefined;
    try {
        await workbench.start(); await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        const directory = path + '/@files/docs';
        blocked = holdProjectNavigation(projects, directory);
        const opening = workbench.openResource(directory);
        await vi.waitFor(() => expect(main.querySelector('.workbench-tabs__panel:not([hidden])')?.textContent).toContain('ready.md'));
        await opening; expect(workbench.getActiveResourceId()).toBe(directory);
        await vi.waitFor(() => expect(blocked?.isReady()).toBe(true));
        const fileNavigation = (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        await workbench.openResource('/'); blocked.release();
        await fileNavigation;
        await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        expect(workbench.getActiveResourceId()).toBe('/');
        expect(sidebar.querySelector<HTMLSelectElement>('select.vfs-scope-selector')!.value).toBe('/');
        blocked.navigation.mockRestore();
        const ui = (workbench as unknown as {sidebarUI: import('@nestos/vfs-ui').VFSUIShell}).sidebarUI;
        await ui.selectPath(directory); await ui.refresh();
        expect(workbench.getActiveResourceId()).toBe('/');
    } finally {
        blocked?.release(); blocked?.navigation.mockRestore();
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        sidebar.remove(); main.remove();
    }
});

it('keeps project selection separate from entry and exposes creation only in its proper scope', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/'), repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository); await projects.ensureStartup();
    const project = (await projects.current())!, path = folderBrowserPath(project.path);
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: { onChanged: () => () => {}, async *listSessions() {} } as never,
        factory: async () => ({ destroy() {} }) as never, onSelect() {} });
    try {
        await workbench.start();
        const selector = sidebar.querySelector<HTMLSelectElement>('select.vfs-scope-selector')!;
        const createProject = () => sidebar.querySelector<HTMLButtonElement>('[data-action="create-project"]')!;
        const up = () => sidebar.querySelector<HTMLButtonElement>('[data-action="project-up"]')!;
        const createSession = () => sidebar.querySelector<HTMLButtonElement>('.workbench-project-navigation__create')!;
        expect(selector.value).toBe('/'); expect(createProject().hidden).toBe(false); expect(createSession().hidden).toBe(true);
        expect(createProject().closest('details')).toBe(sidebar.querySelector('.workbench-project-navigation__menu'));
        expect(up().hidden).toBe(true);
        const row = () => sidebar.querySelector<HTMLElement>(`[data-item-id="${path}"] .vfs-directory-item__header`)!;
        row().click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe(path));
        expect(main.querySelector('.workbench-directory')).not.toBeNull();
        expect(selector.value).toBe(path); expect(createProject().hidden).toBe(true); expect(createSession().hidden).toBe(false);
        expect(selector.querySelector('[value="@new-project"]')).toBeNull();
        expect(up().hidden).toBe(false);
        expect(up().closest('details')).toBeNull();
        expect(up().querySelector('.vfs-node-list__button-label')).toBeNull();
        up().click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe('/'));
        expect(selector.value).toBe('/'); expect(up().hidden).toBe(true);
        expect(createProject().hidden).toBe(false); expect(createSession().hidden).toBe(true);
        await expect(workbench.createResource()).rejects.toThrow('请在项目内创建会话');
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        sidebar.remove(); main.remove();
    }
});

it('runs transfer actions from the more menu without navigating or changing the selection', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/'), repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository), commands = { ...actions(), navigate: vi.fn() };
    const selectedIds = ['/project/session'], ui = { getSnapshot: () => ({ selectedIds, activeId: null }), refreshList() {}, setTitle() {} };
    const navigation = new ProjectNavigation(projects, () => ui as never, commands); document.body.append(navigation.header);
    try {
        const menu = navigation.header.querySelector('details')!, button = menu.querySelector<HTMLButtonElement>('[data-project-action="export"]')!;
        menu.open = true; button.click();
        await vi.waitFor(() => expect(commands.exportItems).toHaveBeenCalledWith({ selectedIds, activeId: null, parentPath: '/' }));
        expect(menu.open).toBe(false); expect(commands.navigate).not.toHaveBeenCalled(); expect(selectedIds).toEqual(['/project/session']);
        menu.open = true; document.body.click(); expect(menu.open).toBe(false);
    } finally {
        navigation.destroy(); navigation.header.remove(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
    }
});

it('ignores a cached project choice cancelled before its navigation commits without another lookup', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/'), repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository), commands = { ...actions(), navigate: vi.fn() };
    const project = await projects.create('Demo'), navigation = new ProjectNavigation(projects, () => undefined, commands);
    try {
        await navigation.refresh();
        const lookup = vi.spyOn(projects, 'forFolder');
        const selector = navigation.context.querySelector('select')!; selector.value = folderBrowserPath(project.path);
        selector.dispatchEvent(new Event('change')); await Promise.resolve(); navigation.cancelPending(); await vi.waitFor(() => expect(selector.disabled).toBe(false));
        expect(commands.navigate).not.toHaveBeenCalled(); expect(navigation.currentProject()).toBeUndefined(); expect(selector.value).toBe('/');
        expect(lookup).not.toHaveBeenCalled(); lookup.mockRestore();
    } finally {
        navigation.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
    }
});

it('restores the original project scope without opening a parent directory or replacing the file editor', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const { projects, mounts, files } = await projectServices(root, repository); await projects.ensureStartup();
    const project = await projects.create('Origin'), projectPath = folderBrowserPath(project.path);
    const seed = await projects.openFiles(project.path);
    await seed.fs.driver.createFile({parentPath: '/', name: 'note.md', content: '# Content'}); await seed.dispose();
    const sidebar = document.createElement('aside'), main = document.createElement('main'); document.body.append(sidebar, main);
    const destroy = vi.fn(async () => {}), factory = vi.fn(async (mount: HTMLElement) => {
        mount.textContent = 'Retained file'; return {destroy, flushPendingSave: async () => {}, on: () => () => {}};
    });
    const before = vi.fn();
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: {onChanged: () => () => {}, async *listSessions() {}} as never, fileFactory: factory as never,
        factory: factory as never, onSelect() {}, onBeforeNavigate: before});
    try {
        await workbench.start(); expect(workbench.getNavigationScope()).toBe('/');
        await workbench.openResource(projectPath); await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        expect(workbench.getNavigationScope()).toBe(projectPath);
        const route = projectPath + '/@files/note.md';
        await workbench.openResource(route);
        const file = main.querySelector('.workbench-tabs__panel:not([hidden])');
        await workbench.restoreNavigationScope('/');
        await (workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
        expect(workbench.getNavigationScope()).toBe('/'); expect(sidebar.inert).toBe(false);
        expect(sidebar.querySelector<HTMLSelectElement>('select.vfs-scope-selector')!.value).toBe('/');
        expect(workbench.getActiveResourceId()).toBe(route);
        expect(main.querySelector('.workbench-tabs__panel:not([hidden])')).toBe(file);
        expect(factory).toHaveBeenCalledOnce(); expect(destroy).not.toHaveBeenCalled(); expect(before).toHaveBeenCalledTimes(2);
        await workbench.restoreNavigationScope(projectPath); expect(workbench.getNavigationScope()).toBe(projectPath);
    } finally {await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); sidebar.remove(); main.remove();}
});

it('selects the known project for an absent native row without probing native route directories',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()}),root=await manager.openFileSystem('/');
    const repository=new SessionRepository(root);await repository.init();
    const {projects,mounts,files}=await projectServices(root,repository);await projects.ensureStartup();
    const project=await projects.create('Native target'),projectRoot=folderBrowserPath(project.path);
    const sidebar=document.createElement('aside'),main=document.createElement('main');document.body.append(sidebar,main);
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel:{onChanged:()=>()=>{},async *listSessions(){}} as never,factory:async()=>({destroy(){}}) as never,onSelect(){}});
    try{
        await workbench.start();await workbench.setNavigationVisible(true);
        const internal=workbench as unknown as {sidebarUI:import('@nestos/vfs-ui').VFSUIShell;navigationFiles:IFileSystem;selectPath(path:string):Promise<void>;fileNavigation:Promise<void>};
        await internal.fileNavigation;
        const selection=vi.spyOn(internal.sidebarUI,'selectPath'),children=vi.spyOn(internal.navigationFiles.driver,'getChildren'),type=vi.spyOn(internal.navigationFiles.driver,'getNodeType');
        await internal.selectPath(projectRoot+'/@harness/codex/not-in-recent-items');
        expect(selection).toHaveBeenLastCalledWith(projectRoot);
        expect(children.mock.calls.some(args=>args[0].includes('@harness'))).toBe(false);
        expect(type.mock.calls.some(args=>args[0].includes('@harness'))).toBe(false);
    }finally{await workbench.destroy();await mounts.dispose();await files.dispose();await repository.dispose();await manager.dispose();sidebar.remove();main.remove();}
});

it('updates connection health without reloading directories and still reloads on configuration changes',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()}),root=await manager.openFileSystem('/');
    const repository=new SessionRepository(root);await repository.init();
    const {projects,mounts,files}=await projectServices(root,repository);await projects.ensureStartup();
    const listeners=new Set<(change?:{kind:'status'|'configuration'})=>void>();
    const remote={list:()=>[],projectOffline:()=>false,degraded:()=>false,diagnostics:new Map(),loadWarnings:[],connections:()=>[],onChange:(listener:(change?:{kind:'status'|'configuration'})=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};}};
    Object.assign(projects,{remoteMounts:remote});
    const sidebar=document.createElement('aside'),main=document.createElement('main');document.body.append(sidebar,main);
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel:{onChanged:()=>()=>{},async *listSessions(){}} as never,factory:async()=>({destroy(){}}) as never,onSelect(){}});
    try{
        await workbench.start();await workbench.setNavigationVisible(true);await new Promise(resolve=>setTimeout(resolve,150));
        const internal=workbench as unknown as {sidebarUI:import('@nestos/vfs-ui').VFSUIShell;browser:{invalidateNavigation():Promise<void>}};
        const refresh=vi.spyOn(internal.sidebarUI,'refresh'),invalidate=vi.spyOn(internal.browser,'invalidateNavigation');
        for(const listener of listeners)listener({kind:'status'});
        await new Promise(resolve=>setTimeout(resolve,150));
        expect(refresh).not.toHaveBeenCalled();expect(invalidate).not.toHaveBeenCalled();
        const availability=vi.spyOn(workbench as never,'applyRemoteAvailability' as never);
        await workbench.setVisible(false); availability.mockClear();
        for(const listener of listeners)listener({kind:'status'});
        expect(availability).not.toHaveBeenCalled();
        await workbench.setVisible(true);
        await vi.waitFor(()=>expect(availability).toHaveBeenCalled());
        expect(refresh).not.toHaveBeenCalled();expect(invalidate).not.toHaveBeenCalled();
        for(const listener of listeners)listener();
        await vi.waitFor(()=>expect(refresh).toHaveBeenCalled());expect(invalidate).toHaveBeenCalledOnce();
    }finally{await workbench.destroy();await mounts.dispose();await files.dispose();await repository.dispose();await manager.dispose();sidebar.remove();main.remove();}
});


it('opens Dream only on selection and retains pinned and file tabs across projects', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const root = await manager.openFileSystem('/'), repository = new SessionRepository(root);
    await repository.init();
    const {projects, mounts, files} = await projectServices(root, repository);
    await projects.ensureStartup();
    const first = (await projects.current())!, second = await projects.create('Other project');
    const sidebar = document.createElement('aside'), main = document.createElement('main');
    document.body.append(sidebar, main);
    const list = vi.fn(async () => ({items: [], scanned: 0, truncated: false}));
    const workbench = createTestWorkbench({workbenchState: navigationState, sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: {onChanged: () => () => {}, async *listSessions() {}} as never,
        factory: async () => ({destroy() {}}) as never, fileFactory: async () => ({destroy() {}}) as never, onSelect() {},
        projectDream: {service: {list} as unknown as DreamService, openSession: vi.fn(), openTask: vi.fn(), openDecision: vi.fn()}});
    try {
        await workbench.start();
        const defaultTab = () => main.querySelector<HTMLElement>('[data-tab-id="workbench"]')!;
        expect(main.querySelector('.workbench-tabs__tab')).toBeNull();
        expect(sidebar.querySelector('[data-item-id^="@dream/"]')).toBeNull();
        await workbench.openResource(folderBrowserPath(first.path));
        await vi.waitFor(() => expect(sidebar.querySelector<HTMLSelectElement>('select.vfs-scope-selector')?.value).toBe(folderBrowserPath(first.path)));
        const firstDream = projectDreamResource(first.project.id);
        const row = () => sidebar.querySelector<HTMLElement>(`[data-item-id="${firstDream}"]`)!;
        expect(sidebar.querySelector(`[data-item-id="${firstDream}"]`)).toBeNull();
        sidebar.querySelector<HTMLButtonElement>('[data-project-scope="dream"]')!.click();
        await vi.waitFor(() => expect(row().textContent).toContain(t('dream.title')));
        expect(list).not.toHaveBeenCalled();
        row().click();
        await vi.waitFor(() => expect(main.querySelector('[data-dream-page]')).not.toBeNull());
        expect(workbench.getActiveResourceId()).toBe(firstDream);
        expect(list.mock.calls).toEqual([[first.project.id]]);
        await vi.waitFor(() => expect(defaultTab()?.dataset.resource).toBe(firstDream));
        defaultTab().querySelector<HTMLButtonElement>('.workbench-tabs__pin')!.click();
        expect(main.querySelector(`[data-tab-id="workbench-dream-${first.project.id}"] [aria-pressed="true"]`)).not.toBeNull();
        await workbench.openResource(projectDreamResource(second.project.id));
        expect(defaultTab().dataset.resource).toBe(projectDreamResource(second.project.id));
        const workspace = await projects.openWorkspace(second.path);
        try { await workspace.fs.driver.createFile({parentPath: '/workspace', name: 'probe.md', content: 'probe'}); }
        finally { await workspace.dispose(); }
        const file = folderBrowserPath(second.path) + '/@files/probe.md';
        await workbench.openResource(file);
        expect(defaultTab().dataset.resource).toBe(file);
        expect(main.querySelector(`.workbench-tabs__tab[data-resource="${projectDreamResource(second.project.id)}"]`)).toBeNull();
        await workbench.openResource(projectDreamResource(second.project.id));
        expect(defaultTab().dataset.resource).toBe(projectDreamResource(second.project.id));
        expect(main.querySelector(`.workbench-tabs__tab[data-resource="${file}"]:not(.is-active)`)).not.toBeNull();
        expect(main.querySelector(`[data-tab-id="workbench-dream-${first.project.id}"] [aria-pressed="true"]`)).not.toBeNull();
        expect(workbench.getActiveResourceId()).toBe(projectDreamResource(second.project.id));
        await vi.waitFor(() => expect(list.mock.calls).toEqual([[first.project.id], [second.project.id], [second.project.id]]));
        await vi.waitFor(() => expect(sidebar.querySelector(`[data-item-id="${projectDreamResource(second.project.id)}"]`)).not.toBeNull());
        expect(row()).toBeNull();
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        sidebar.remove(); main.remove();
    }
});

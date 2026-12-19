// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {SessionRepository} from '@nestos/llm-session';
import {DirectoryMountService, SessionFilesService, ProjectService, folderBrowserPath} from '@nestos/app-core';
import {createTestWorkbench} from './helpers/application';

it('shows ten root files directly and opens complete file and favorite directories in the main pane', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value)});
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root, async id => {await projects.initializeSession(id);}); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('admin-home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    const project = await projects.create('Research'), path = folderBrowserPath(project.path);
    const owner = await projects.openFiles(project.path);
    for (let i = 0; i < 17; i++) {
        const name = `item-${i}.md`;
        await owner.fs.driver.createFile({parentPath: '/', name, content: `File ${i}`});
        await projects.favorites.toggle(project.project.id, {kind: 'file', path: `/workspace/${name}`, nodeType: 'file'}, name);
    }
    await owner.dispose();
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const kernel = {onChanged: () => () => {}, async *listSessions() {}, closeSession: vi.fn(async () => {}),
        sessionStat: vi.fn(async () => ({phase: 'closed'})), removeSession: vi.fn(async () => {})};
    const workbench = createTestWorkbench({sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        workbenchState: {load: () => ({version: 1, sidebarView: 'navigation'}), save() {}},
        kernel: kernel as any, factory: vi.fn(async () => ({destroy() {}})) as any, onSelect() {}});
    try {
        await workbench.start(); await workbench.openResource(path);
        const filesPath = path + '/@files', favoritesPath = path + '/@favorites';
        const rows = () => sidebar.querySelectorAll(`[data-item-id^="${filesPath}/"][data-item-type="file"]`);
        const activeRows = () => [...main.querySelectorAll<HTMLElement>('.workbench-tabs__panel:not([hidden]) tbody tr[data-resource-id]')];
        const action = (id: string) => sidebar.querySelector<HTMLButtonElement>(`[data-project-action="${id}"]`)!;
        const sessionCreate = sidebar.querySelector<HTMLButtonElement>('.workbench-project-navigation__create')!;
        await vi.waitFor(() => expect(action('toggle-archive').hidden).toBe(false));
        sidebar.querySelector<HTMLButtonElement>('[data-project-scope=files]')!.click();
        await vi.waitFor(() => expect(rows()).toHaveLength(10));
        expect(action('toggle-archive').hidden).toBe(true);
        expect(action('session-status').hidden).toBe(true);
        expect(sessionCreate.hidden).toBe(true);
        for (const id of ['create-file', 'create-directory', 'upload-file']) {
            expect(action(id).hidden).toBe(false);
            expect(action(id).disabled).toBe(false);
        }
        sidebar.querySelector<HTMLButtonElement>('[data-project-scope=sessions]')!.click();
        expect(action('toggle-archive').hidden).toBe(false);
        expect(sessionCreate.hidden).toBe(false);
        expect(action('upload-file').hidden).toBe(true);
        sidebar.querySelector<HTMLButtonElement>('[data-project-scope=files]')!.click();
        expect(sidebar.querySelector(`[data-item-id="${filesPath}"]`)).toBeNull();
        expect(workbench.getActiveResourceId()).toBe(path);
        const more = sidebar.querySelector<HTMLButtonElement>('[data-project-action=more-files]')!;
        expect(more.hidden).toBe(false);
        expect(more.textContent).toBe('… ' + t('project.moreFiles')); more.click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe(filesPath));
        await vi.waitFor(() => expect(activeRows()).toHaveLength(17));
        expect(activeRows().every(row => row.dataset.resourceId?.startsWith(filesPath + '/'))).toBe(true);
        expect(rows()).toHaveLength(10);
        expect(sidebar.querySelector(`[data-item-id="${favoritesPath}"]`)).toBeNull();
        await workbench.openResource(favoritesPath);
        await vi.waitFor(() => expect(activeRows()).toHaveLength(17));
        expect(activeRows().every(row => row.dataset.resourceId?.startsWith(favoritesPath + '/'))).toBe(true);
        expect(await projects.favorites.list(project.project.id)).toHaveLength(17);
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        document.body.replaceChildren(); vi.unstubAllGlobals();
    }
});

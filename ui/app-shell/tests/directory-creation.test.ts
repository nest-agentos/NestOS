// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { SessionRepository } from '@nestos/llm-session';
import { DirectoryMountService, ProjectService, SessionFilesService } from '@nestos/app-core';
import { folderBrowserPath, projectConversationsPath } from '@nestos/app-contracts';
import { createTestWorkbench } from './helpers/application';
import { t } from '@nestos/common';

it('creates files and drafted conversations from their directory actions', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    const project = await projects.create('Empty'), path = folderBrowserPath(project.path);
    const sidebar = document.createElement('aside'), main = document.createElement('main'), style = document.createElement('style');
    style.textContent = readFileSync('../../libraries/vfs-ui/src/styles/directory.css', 'utf8')
        + readFileSync('src/styles/workspace.css', 'utf8'); document.head.append(style); document.body.append(sidebar, main);
    const modal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal'), close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {configurable: true, value() {this.open = true;}});
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {configurable: true, value() {this.open = false;}});
    const factory = vi.fn(async () => ({destroy() {}, commands: {}}) as never);
    const workbench = createTestWorkbench({sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        workbenchState: {load: () => ({version: 1, sidebarView: 'navigation'}), save() {}},
        kernel: {onChanged: () => () => {}, async *listSessions() {}} as never, factory, fileFactory: factory, onSelect() {}});
    const panel = () => main.querySelector<HTMLElement>('.workbench-tabs__panel:not([hidden])')!;
    try {
        await workbench.start(); await workbench.setNavigationVisible(false); await workbench.openResource(path + '/@files');
        expect(getComputedStyle(panel().querySelector<HTMLElement>('.workbench-directory__heading')!).display).toBe('none');
        expect(panel().textContent).not.toContain('搜索目录及子目录');
        const navigation = main.querySelector('.workbench-tabs__navigation .ui-content-titlebar__custom-title')!;
        expect(navigation.querySelector('strong')).toBeNull();
        expect(navigation.querySelector('[aria-current="page"]')?.textContent).toBe('文件');
        expect(navigation.textContent).toContain('所有项目');
        expect(panel().querySelector('.workbench-directory')?.getAttribute('data-compact-path')).toBe('true');
        expect(panel().querySelector('[data-action="directory-menu"]')).not.toBeNull();
        expect(panel().querySelector('[aria-label="上一级"]')).toBeNull();
        const toolbar = panel().querySelector('.workbench-directory__toolbar')!;
        expect(toolbar.lastElementChild?.getAttribute('data-action')).toBe('directory-menu');
        expect(toolbar.getAttribute('data-overflow')).toBe('true');
        panel().querySelector<HTMLButtonElement>('[data-action="directory-menu"]')!.click();
        await vi.waitFor(() => expect(document.querySelector('.vfs-context-menu [data-action="create-file"]')).not.toBeNull());
        document.body.click();
        panel().querySelector<HTMLButtonElement>('[data-action="directory-menu"]')!.click();
        await vi.waitFor(() => expect(document.querySelector('.vfs-context-menu [data-action="create-file"]')).not.toBeNull());
        const menuAction = document.querySelector<HTMLButtonElement>('.vfs-context-menu [data-action="create-file"]')!;
        expect(menuAction.querySelector('svg')).not.toBeNull(); expect(menuAction.textContent).toBe('新建文件'); expect(menuAction.getAttribute('aria-label')).toBe('新建文件');
        document.body.click();
        for (const [action, name] of [['create-file', 'created.md'], ['create-folder', 'child']] as const) {
            const button = panel().querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
            expect(button.disabled).toBe(false); expect(button.getAttribute('aria-label')).toBeTruthy(); expect(button.children).toHaveLength(1);
            expect(button.querySelector('svg')).not.toBeNull(); expect(getComputedStyle(button.querySelector('svg')!).width).toBe('18px'); expect(getComputedStyle(button).display).toBe('inline-flex');
            if (action === 'create-file') {
                panel().querySelector<HTMLButtonElement>('[data-action="directory-menu"]')!.click();
                await vi.waitFor(() => expect(document.querySelector('.vfs-context-menu [data-action="create-file"]')).not.toBeNull());
                document.querySelector<HTMLButtonElement>('.vfs-context-menu [data-action="create-file"]')!.click();
            } else button.click();
            await vi.waitFor(() => expect(document.querySelector('dialog')).not.toBeNull());
            document.querySelector<HTMLInputElement>('dialog input')!.value = name;
            document.querySelector('dialog form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
            await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull());
            if (action === 'create-file') {
                expect(workbench.getActiveResourceId()).toBe(`${path}/@files/${name}`);
                expect(panel().querySelector('.session-editor-mount')).not.toBeNull();
                await workbench.openResource(path + '/@files');
            }
            expect(panel().querySelector(`[data-resource-id="${path}/@files/${name}"]`)).not.toBeNull();
        }
        const more = panel().querySelector<HTMLButtonElement>('.workbench-directory__row-action')!;
        expect(getComputedStyle(more).opacity).toBe('1');
        more.click(); await vi.waitFor(() => expect(document.querySelector('.vfs-context-menu')).not.toBeNull());
        document.body.click();
        const browse = {directory: true, fromSidebar: true};
        const filesPath = path + '/@files';
        const filePath = filesPath + '/created.md';
        await workbench.openResource(filesPath + '/child', browse);
        expect(main.querySelector(`[data-tab-id="${filesPath}"]`)).toBeNull();
        await workbench.openResource(filesPath, browse);
        main.querySelector<HTMLButtonElement>(`[data-tab-id="${filesPath}"] .workbench-tabs__pin`)!.click();
        await workbench.openResource(filesPath + '/child', browse);
        expect(main.querySelector(`[data-tab-id="${filesPath}"] [aria-pressed=true]`)).not.toBeNull();
        await workbench.openResource(filesPath, browse);
        await workbench.openResource(filePath, {fromSidebar: true});
        expect(main.querySelector(`[data-tab-id="${filesPath}"]`)).not.toBeNull();
        expect(workbench.getActiveResourceId()).toBe(filePath);
        await workbench.openResource(filesPath + '/child', browse);
        expect(main.querySelector(`.workbench-tabs__tab[data-resource="${filePath}"]`)).not.toBeNull();
        await workbench.openResource(projectConversationsPath(project.path));
        const create = panel().querySelector<HTMLButtonElement>('[data-action="create-session"]')!;
        expect(create.disabled).toBe(false); expect(create.textContent).toBe(t('workbench.action.newSession')); create.click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe('draft:' + project.project.id));
        expect(factory.mock.calls.at(-1)?.[1]).toMatchObject({sessionDraft: expect.any(Object)});
        expect(await repository.listSummariesInFolder(await projects.sessionFolder(project))).toEqual([]);
    } finally {
        await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose();
        sidebar.remove(); main.remove(); style.remove(); document.querySelectorAll('dialog').forEach(dialog => dialog.remove());
        if (modal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', modal); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
        if (close) Object.defineProperty(HTMLDialogElement.prototype, 'close', close); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
    }
});

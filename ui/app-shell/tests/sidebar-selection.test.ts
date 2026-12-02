// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { getLogger } from '@nestos/common';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import type { EditorOptions } from '@nestos/ui-common-adapter';
import { Workbench } from '../src/core/Workbench';

it('keeps the shared sidebar file and directory creation actions usable', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    const createFile = vi.spyOn(fs.driver, 'createFile');
    const sidebar = document.createElement('div'), main = document.createElement('div');
    document.body.append(sidebar, main);
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main,
        uiOptions: { title: 'Minds', fileCreation: { content: 'created from sidebar' } },
        editorFactory: async () => ({ destroy() {} }) as never });
    try {
        await workbench.start();
        expect(sidebar.querySelector('.vfs-sidebar__title')?.textContent).toBe('Minds');
        expect(sidebar.querySelector('.vfs-node-list--hide-title')).not.toBeNull();
        const root = sidebar.querySelector<HTMLButtonElement>('[data-action="open-root"]')!;
        expect(root.firstElementChild?.textContent).toBe('/');
        expect(root.closest('details')).toBeNull();
        expect(sidebar.querySelector('[data-action="refresh"]')!.closest('details')).not.toBeNull();
        sidebar.querySelector<HTMLButtonElement>('[data-action="create-directory"]')!.click();
        await vi.waitFor(() => expect(sidebar.querySelector('.vfs-node-list__item-creator-input')).not.toBeNull());
        const input = sidebar.querySelector<HTMLInputElement>('.vfs-node-list__item-creator-input')!;
        input.value = 'created-directory';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await vi.waitFor(async () => expect(await fs.driver.exists('/created-directory')).toBe(true));
        await vi.waitFor(() => expect(sidebar.querySelector('.vfs-node-list__item-creator-input')).toBeNull());
        sidebar.querySelector<HTMLButtonElement>('[data-action="create-file"]')!.click();
        await vi.waitFor(() => expect(createFile).toHaveBeenCalledOnce());
        const created = await createFile.mock.results[0]!.value;
        expect(await fs.driver.readContent(created.path, { encoding: 'utf-8' })).toBe('created from sidebar');
        await vi.waitFor(() => expect(workbench.getActiveFilePath()).toBe(created.path));
    } finally { await workbench.destroy(); sidebar.remove(); main.remove(); await manager.dispose(); }
});

it.each(['directory page', 'sidebar directory row'])('opens the created file from the %s and retries only the editor', async source => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    await fs.driver.createDirectory({parentPath: '/', name: 'notes'});
    const createFile = vi.spyOn(fs.driver, 'createFile');
    const sidebar = document.createElement('aside'), main = document.createElement('main'); document.body.append(sidebar, main);
    const prototype = HTMLDialogElement.prototype;
    const showModal = Object.getOwnPropertyDescriptor(prototype, 'showModal'), close = Object.getOwnPropertyDescriptor(prototype, 'close');
    Object.defineProperty(prototype, 'showModal', {configurable: true, value() {this.open = true;}});
    Object.defineProperty(prototype, 'close', {configurable: true, value() {this.open = false;}});
    const select = vi.fn();
    const factory = vi.fn(async (mount: HTMLElement, options: EditorOptions) => {
        mount.textContent = options.initialContent ?? '';
        return {destroy() {}} as never;
    }).mockRejectedValueOnce(Object.assign(new Error('Editor unavailable'), {code: 'EDITOR_UNAVAILABLE'}));
    const workbench = new Workbench({files: {fs, cwd: '/'}, sidebarContainer: sidebar, editorContainer: main,
        defaultWindowId: source === 'directory page' ? 'notebook' : undefined, onSessionChange: select,
        uiOptions: {fileCreation: {content: 'New file body'}}, editorFactory: factory});
    const dialog = () => document.querySelector<HTMLDialogElement>('.project-dialog');
    const submit = () => dialog()!.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));
    const panel = () => main.querySelector('.workbench-tabs__panel:not([hidden])');
    try {
        await workbench.start(); await workbench.openFile('/notes');
        const create = source === 'directory page' ? panel()!.querySelector<HTMLButtonElement>('[aria-label="新建文件"]')
            : sidebar.querySelector<HTMLButtonElement>('[data-item-id="/notes"] [data-row-create="file"]');
        create!.click(); await vi.waitFor(() => expect(dialog()).not.toBeNull());
        dialog()!.querySelector('input')!.value = 'created'; submit();
        await vi.waitFor(() => expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('Editor unavailable'));
        expect(dialog()!.querySelector('input')!.readOnly).toBe(true);
        await vi.waitFor(() => expect(sidebar.textContent).toContain('created.md'));
        expect(workbench.getActiveFilePath()).toBe('/notes');
        expect(select).not.toHaveBeenCalledWith('/notes/created.md');
        const logs = getLogger().query({modules: ['file-window']});
        expect(logs).toContainEqual(expect.objectContaining({message: 'file.entry.create', data: expect.objectContaining({
            stage: 'open', result: 'failure', code: 'EDITOR_UNAVAILABLE', operationId: expect.any(String), durationMs: expect.any(Number)})}));
        submit(); await vi.waitFor(() => expect(dialog()).toBeNull());
        expect(createFile).toHaveBeenCalledOnce(); expect(factory).toHaveBeenCalledTimes(2);
        expect(workbench.getActiveFilePath()).toBe('/notes/created.md');
        expect(select).toHaveBeenLastCalledWith('/notes/created.md');
        expect(panel()?.textContent).toContain('New file body');
        await workbench.openFile('/notes');
        expect(panel()?.querySelector('[data-resource-id="/notes/created.md"]')).not.toBeNull();
    } finally {
        await workbench.destroy(); sidebar.remove(); main.remove(); dialog()?.remove();
        if (showModal) Object.defineProperty(prototype, 'showModal', showModal); else Reflect.deleteProperty(prototype, 'showModal');
        if (close) Object.defineProperty(prototype, 'close', close); else Reflect.deleteProperty(prototype, 'close');
        await manager.dispose();
    }
});

it.each(['create-file', 'create-directory'] as const)('respects an explicit host override hiding %s', async action => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    const sidebar = document.createElement('div'), main = document.createElement('div');
    document.body.append(sidebar, main);
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main,
        uiOptions: { toolbarOptions: { hiddenActions: [action] } },
        editorFactory: async () => ({ destroy() {} }) as never });
    try {
        await workbench.start();
        expect(sidebar.querySelector(`[data-action="${action}"]`)).toBeNull();
        const visible = action === 'create-file' ? 'create-directory' : 'create-file';
        expect(sidebar.querySelector(`[data-action="${visible}"]`)).not.toBeNull();
    } finally { await workbench.destroy(); sidebar.remove(); main.remove(); await manager.dispose(); }
});

it('keeps read-only settings navigation free of creation controls with refresh in the menu', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), fs = await manager.openFileSystem('/');
    const sidebar = document.createElement('aside'), main = document.createElement('main'); document.body.append(sidebar, main);
    const workbench = new Workbench({files: {fs, cwd: '/'}, sidebarContainer: sidebar, editorContainer: main, uiOptions: {readOnly: true, title: 'Settings'}});
    try {
        await workbench.start();
        for (const action of ['create-file', 'create-directory', 'import']) expect(sidebar.querySelector(`[data-action="${action}"]`)).toBeNull();
        expect(sidebar.querySelector('[data-action="open-root"]')!.closest('details')).toBeNull();
        expect(sidebar.querySelector('[data-action="refresh"]')!.closest('details')).not.toBeNull();
        expect(sidebar.querySelector('.vfs-window-management')).not.toBeNull();
    } finally {await workbench.destroy(); sidebar.remove(); main.remove(); await manager.dispose();}
});

it('keeps file-page select-all and sidebar checkbox toggles in sync', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    for (const name of ['a.md', 'b.md']) await fs.driver.createFile({ parentPath: '/', name, content: '' });
    const sidebar = document.createElement('div'), main = document.createElement('div');
    document.body.append(sidebar, main);
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main,
        editorFactory: async () => ({ destroy() {} }) as never });
    try {
        await workbench.start(); sidebar.querySelector<HTMLButtonElement>('[data-action="open-root"]')!.click();
        const all = () => main.querySelector<HTMLInputElement>('.workbench-tabs__panel:not([hidden]) thead input')!;
        await vi.waitFor(() => expect(all()).not.toBeNull());
        all().click();
        const side = (id: string) => sidebar.querySelector<HTMLInputElement>(`[data-item-id="${id}"] .vfs-node-item__checkbox`)!;
        expect(side('/a.md').checked).toBe(true); expect(side('/b.md').checked).toBe(true);
        side('/a.md').click();
        expect(side('/a.md').checked).toBe(false); expect(side('/b.md').checked).toBe(true);
        expect(main.querySelector<HTMLInputElement>('[data-selection-id="/a.md"]')!.checked).toBe(false);
        expect(main.querySelector<HTMLInputElement>('[data-selection-id="/b.md"]')!.checked).toBe(true);
        expect(all().indeterminate).toBe(true);
        all().click(); expect(side('/a.md').checked).toBe(true); expect(side('/b.md').checked).toBe(true);
    } finally { await workbench.destroy(); sidebar.remove(); main.remove(); await manager.dispose(); }
});

it('exports selected page files and opens the shared Copy to picker from the selection bar', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({ parentPath: '/', name: 'a.md', content: 'exported' });
    await fs.driver.createDirectory({ parentPath: '/', name: 'target' });
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const urls = vi.fn(() => 'blob:download'), revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: urls, revokeObjectURL: revoke }));
    const downloads: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { downloads.push(this.download); });
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main,
        editorFactory: async () => ({ destroy() {} }) as never });
    try {
        await workbench.start(); sidebar.querySelector<HTMLButtonElement>('[data-action="open-root"]')!.click();
        await vi.waitFor(() => expect(main.querySelector('[data-selection-id="/a.md"]')).not.toBeNull());
        main.querySelector<HTMLInputElement>('[data-selection-id="/a.md"]')!.click();
        const exportButton = main.querySelector<HTMLButtonElement>('[data-action="bulk-export"]')!;
        expect(exportButton.disabled).toBe(false); exportButton.click();
        await vi.waitFor(() => expect(downloads).toEqual(['a.md']));
        expect(urls).toHaveBeenCalledOnce(); expect(revoke).toHaveBeenCalledWith('blob:download');
        await vi.waitFor(() => expect(main.querySelector<HTMLButtonElement>('[data-action="bulk-copy"]')!.disabled).toBe(false));
        main.querySelector<HTMLButtonElement>('[data-action="bulk-copy"]')!.click();
        await vi.waitFor(() => expect(document.querySelector('.vfs-move-modal__header')?.textContent).toContain('复制'));
        const modal = document.querySelector<HTMLElement>('.vfs-move-modal-overlay')!;
        modal.querySelector<HTMLElement>('[data-folder-id="/target"] .vfs-move-modal__folder-title')!.click();
        modal.querySelector<HTMLElement>('[data-action="confirm-move"]')!.click();
        await vi.waitFor(async () => expect(await fs.driver.exists('/target/a.md')).toBe(true));
        expect(await fs.driver.exists('/a.md')).toBe(true);
    } finally { await workbench.destroy(); click.mockRestore(); vi.unstubAllGlobals(); sidebar.remove(); main.remove(); await manager.dispose(); }
});

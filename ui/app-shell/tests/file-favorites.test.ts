// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {Workbench} from '../src/core/Workbench';
import {FileFavorites} from '../src/browser/file-favorites';
import {WS_NOTES, WS_PRIVATE} from '../src/workspaces';

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

function documents() {
    const saved: Record<string, unknown> = {};
    const readUiDocuments = vi.fn(async (_keys: string[]) => structuredClone(saved));
    const writeUiDocuments = vi.fn(async (next: Record<string, unknown>) => {Object.assign(saved, structuredClone(next));});
    return {saved, readUiDocuments, writeUiDocuments};
}

async function fixture(deferNavigation = false) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    await fs.driver.createDirectory({parentPath: '/', name: 'docs'});
    await fs.driver.createFile({parentPath: '/docs', name: 'a.mind', content: 'Intro'});
    await fs.driver.createFile({parentPath: '/', name: 'a.mind', content: 'Other'});
    const sidebar = document.createElement('div'), main = document.createElement('div');
    document.body.append(sidebar, main);
    const storage = documents();
    const editorFactory = vi.fn(async () => ({destroy() {}, on: () => () => {}}));
    const create = () => new Workbench({files: {fs, cwd: '/'}, sidebarContainer: sidebar, editorContainer: main,
        scopeId: WS_NOTES.elementId, deferNavigation, defaultWindowId: 'notebook', editorFactory: editorFactory as never,
        favoriteDocuments: storage});
    const star = (path: string) => sidebar.querySelector<HTMLButtonElement>(`[data-item-id="${path}"] [data-action="favorite-toggle"]`)!;
    const shortcut = (path: string) => sidebar.querySelector<HTMLButtonElement>(`[data-section="favorites"] [aria-label="${path}"]`);
    const workbench = create();
    return {sidebar, main, workbench, storage, star, shortcut, fs, editorFactory, create, manager};
}

it('shares committed stars across the tree, directory and shortcuts and reopens both resource types', async () => {
    expect(WS_NOTES.fileFavorites).toBe(true);
    expect(WS_PRIVATE.fileFavorites).toBeUndefined();
    const {workbench, main, star, shortcut, editorFactory, manager} = await fixture();
    try {
        await workbench.start();
        star('/docs').click();
        await vi.waitFor(() => expect(shortcut('/docs')).toBeTruthy());
        expect(workbench.getActiveFilePath()).toBeNull();
        expect(star('/docs').getAttribute('aria-pressed')).toBe('true');
        shortcut('/docs')!.click();
        const child = () => main.querySelector<HTMLButtonElement>('[data-resource-id="/docs/a.mind"] [data-action="favorite-toggle"]');
        await vi.waitFor(() => expect(child()).toBeTruthy());
        child()!.focus();
        child()!.click();
        await vi.waitFor(() => expect(shortcut('/docs/a.mind')).toBeTruthy());
        expect(document.activeElement).toBe(child());
        expect(child()!.getAttribute('aria-pressed')).toBe('true');
        expect(star('/a.mind').getAttribute('aria-pressed')).toBe('false');
        expect(editorFactory).not.toHaveBeenCalled();
        shortcut('/docs/a.mind')!.click();
        await vi.waitFor(() => expect(workbench.getActiveFilePath()).toBe('/docs/a.mind'));
        expect(editorFactory).toHaveBeenCalledOnce();
        shortcut('/docs/a.mind')!.parentElement!.querySelector<HTMLButtonElement>('[data-action="unfavorite"]')!.click();
        await vi.waitFor(() => expect(child()!.getAttribute('aria-pressed')).toBe('false'));
        expect(workbench.getActiveFilePath()).toBe('/docs/a.mind');
    } finally {await workbench.destroy(); await manager.dispose();}
});

it('defers reads for a file deep link and keeps descendants aligned across rename, move, restart and delete', async () => {
    const {workbench, manager, storage, fs, shortcut, create} = await fixture(true);
    const key = WS_NOTES.elementId + '.favorites';
    storage.saved[key] = [{path: '/docs', directory: true}, {path: '/docs/a.mind', directory: false}];
    await workbench.start('/a.mind');
    expect(storage.readUiDocuments).not.toHaveBeenCalled();
    await workbench.setNavigationVisible(true);
    expect(shortcut('/docs/a.mind')).toBeTruthy();
    await fs.driver.createDirectory({parentPath: '/', name: 'target'});
    await fs.driver.rename('/docs', 'renamed');
    await fs.driver.move(['/renamed'], '/target');
    await workbench.destroy();
    const reopened = create();
    try {
        await reopened.start();
        await reopened.setNavigationVisible(true);
        expect(shortcut('/target/renamed')).toBeTruthy();
        expect(shortcut('/target/renamed/a.mind')).toBeTruthy();
        await fs.driver.delete(['/target'], {recursive: true});
        await vi.waitFor(() => expect(storage.saved[key]).toEqual([]));
        expect(shortcut('/target/renamed')).toBeNull();
    } finally {await reopened.destroy(); await manager.dispose();}
});

it('keeps unread favorites intact, retries loading and publishes changes only after a successful write', async () => {
    const storage = documents();
    storage.saved.test = [{path: '/old', directory: true}];
    storage.readUiDocuments.mockRejectedValueOnce(new Error('offline'));
    const favorites = new FileFavorites(storage, 'test', vi.fn(), vi.fn());
    const entry = {id: '/new', name: 'new', type: 'file'};
    try {
        await favorites.load();
        expect(favorites.directory.state('/old')).toBeUndefined();
        const retry = favorites.section.body.querySelector('button')!;
        expect(retry.textContent).toContain('offline');
        retry.click();
        await vi.waitFor(() => expect(favorites.directory.state('/old')).toBe(true));
        storage.writeUiDocuments.mockRejectedValueOnce(Object.assign(new Error('denied'), {code: 'EACCES'}));
        if (!('toggleEntry' in favorites.directory)) throw new Error('missing entry action');
        await expect(favorites.directory.toggleEntry(entry)).rejects.toThrow('denied');
        expect(favorites.directory.state('/new')).toBe(false);
        await Promise.all([favorites.directory.toggleEntry(entry), favorites.directory.toggleEntry({...entry, id: '/two'})]);
        expect(storage.saved.test).toEqual([{path: '/two', directory: false}, {path: '/new', directory: false}, {path: '/old', directory: true}]);
    } finally {await favorites.destroy();}
});

it('updates stars when returning from a mobile directory and skips unrelated structural events', async () => {
    const {workbench, manager, main, storage, fs, star} = await fixture();
    try {
        await workbench.start();
        await workbench.openFile('/');
        await workbench.setNavigationVisible(false);
        const button = main.querySelector<HTMLButtonElement>('[data-resource-id="/a.mind"] [data-action="favorite-toggle"]')!;
        button.click();
        await vi.waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
        await workbench.setNavigationVisible(true);
        expect(star('/a.mind').getAttribute('aria-pressed')).toBe('true');
        storage.readUiDocuments.mockClear();
        await fs.driver.rename('/docs', 'other');
        await Promise.resolve();
        expect(storage.readUiDocuments).not.toHaveBeenCalled();
    } finally {await workbench.destroy(); await manager.dispose();}
});

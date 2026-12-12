// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {FILE_ICONS} from '@nestos/common';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import {connectEditorLifecycle} from '../src/browser/editor-connector';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of cleanup.splice(0).reverse()) await close(); document.body.replaceChildren(); sessionStorage.clear(); vi.restoreAllMocks();});

async function fixture(readOnly = false) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}); cleanup.push(() => manager.dispose());
    const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({parentPath: '/', name: 'note.txt', content: 'Study reference'});
    const host = document.createElement('div'); document.body.append(host);
    const switchToMode = vi.fn(async (_mode: 'edit' | 'render') => {}), focus = vi.fn();
    const file = vi.fn(async (_container: HTMLElement, options: EditorOptions) => ({destroy: vi.fn(async () => {}),
        flushPendingSave: async () => {}, on: () => () => {}, getText: () => options.initialContent ?? '', switchToMode, focus}));
    const destroyStudy = vi.fn(async () => {}), study = document.createElement('div'); study.textContent = 'Study manager';
    const createStudy = vi.fn(async (container: HTMLElement) => {container.append(study); return {destroy: destroyStudy, flushPendingSave: async () => {}} as never;});
    const vfs = {on: () => () => {}, getResourceIcon: () => FILE_ICONS.folder};
    const game = document.createElement('div');
    const mountGame = vi.fn(async (container: HTMLElement) => {
        container.append(game);
        return {setVisible() {}, dispose() {game.remove();}};
    });
    const lifecycle = connectEditorLifecycle(vfs as never, fs, host, file as never, {readOnly,
        virtualViews: [{id: '@study', title: 'Study', icon: FILE_ICONS.folder, preview: false, create: createStudy},
            {id: 'games/xiangqi', title: 'Chess', icon: FILE_ICONS.folder, preview: false, floatingMobileWindows: true, mount: mountGame}]});
    cleanup.push(lifecycle);
    return {host, lifecycle, file, fs, createStudy, destroyStudy, study, switchToMode, focus, game, mountGame};
}

it('keeps the study manager mounted while opening a file and reuses it on return', async () => {
    const f = await fixture(); await f.lifecycle.openResource('@study');
    expect(f.host.querySelector('[data-tab-id="@study"]')?.classList.contains('is-preview')).toBe(false);
    await f.lifecycle.openResource('/note.txt');
    expect(f.study.isConnected).toBe(true); expect(f.study.closest<HTMLElement>('.workbench-tabs__panel')?.hidden).toBe(true);
    expect(f.destroyStudy).not.toHaveBeenCalled();
    await f.lifecycle.openResource('@study');
    expect(f.createStudy).toHaveBeenCalledOnce(); expect(f.lifecycle.getActiveResourceId()).toBe('@study');
    expect(f.study.closest<HTMLElement>('.workbench-tabs__panel')?.hidden).toBe(false);
});

it.each(['edit', 'render'] as const)('opens a file in %s mode without recreating an existing editor', async mode => {
    const f = await fixture(); await f.lifecycle.openResource('/note.txt');
    expect(f.switchToMode).not.toHaveBeenCalled();
    await f.lifecycle.openResource('/note.txt', mode);
    expect(f.file).toHaveBeenCalledOnce(); expect(f.switchToMode).toHaveBeenCalledWith(mode); expect(f.focus).toHaveBeenCalled();
});


it('mounts a titleless game with the shared window-list button on mobile', async () => {
    const f = await fixture();
    await f.lifecycle.openResource('games/xiangqi');
    const controls = f.game.parentElement?.querySelector<HTMLElement>('.workbench-floating-windows');
    expect(controls?.dataset.editorMobileNavigation).toBe('embedded');
    expect(controls?.querySelector('.workbench-window-list')).not.toBeNull();
    expect(controls?.children).toHaveLength(1);
    f.host.querySelector<HTMLButtonElement>('.workbench-tabs__maximize')!.click();
    const titleBar = f.host.querySelector<HTMLElement>('.workbench-tabs__maximized-titlebar')!;
    expect(titleBar.hidden).toBe(false);
    expect(titleBar.textContent).toContain('Chess');
    expect(f.host.querySelector('.workbench-tabs__bar')).toBeNull();
    titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__title-pin')!.click();
    expect(f.game.isConnected).toBe(true);
    titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__restore')!.click();
    expect(titleBar.hidden).toBe(true);
    expect(f.host.querySelector('[data-tab-id="games/xiangqi"] .workbench-tabs__pin')?.getAttribute('aria-pressed')).toBe('true');
    await f.lifecycle.openResource('/note.txt');
    expect(controls?.closest<HTMLElement>('.workbench-tabs__panel')?.hidden).toBe(true);
    await f.lifecycle.openResource('games/xiangqi');
    expect(f.mountGame).toHaveBeenCalledOnce();
});

it('resolves editor links once within the read-only file view', async () => {
    const f = await fixture(true);
    await f.lifecycle.openResource('/note.txt');
    const context = f.file.mock.calls[0][1].hostContext!;
    expect(context.saveContent).toBeUndefined();
    const get = vi.spyOn(f.fs.driver, 'getNode');
    await context.openFile!('/note.txt');
    expect(get).toHaveBeenCalledOnce();
    await expect(context.openFile!('/missing.txt')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(context.openFile!('@study')).rejects.toMatchObject({code: 'EINVAL'});
    expect(f.createStudy).not.toHaveBeenCalled();
});

it('releases previously registered handlers when filesystem subscription fails', async () => {
    const stops = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    let count = 0;
    const browser = {on: () => stops[count++]};
    const fs = {onAny: () => {throw new Error('unavailable');}};
    expect(() => connectEditorLifecycle(browser as never, fs as never, document.createElement('div'),
        undefined, {onSidebarToggle: vi.fn()})).toThrow('unavailable');
    for (const stop of stops) expect(stop).toHaveBeenCalledOnce();
});

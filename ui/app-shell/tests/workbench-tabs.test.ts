// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { WorkbenchTabs } from '../src/workbench/tabs';
import { WorkbenchWindows, type WorkbenchWindowBinding } from '../src/workbench/windows';
import { WindowMaximizationState } from '../src/workbench/window-maximization';
import { WorkbenchSidebar } from '../src/workbench/sidebar';
import {createDirectoryView} from '../src/workbench/directory-list';
import {createDirectoryBreadcrumbs, refreshDirectoryList, refreshDirectorySelection} from '@nestos/vfs-ui';
import { readWorkbenchSnapshot, type WorkbenchSnapshot } from '@nestos/workbench';
import { connectEditorLifecycle } from '../src/browser/editor-connector';
import { LatestViewLoad } from '../src/lifecycle/view-load';
import {compactNavigation} from '../src/workbench/compact-navigation';
import { Workbench } from '../src/core/Workbench';
import { FILE_ICONS } from '@nestos/common';
import {formatDateTime} from '@nestos/ui-common';
import { createVFS, MemoryBackend, FSError } from '@nestos/vfs-core';

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

it('shortens window labels while searching and activating by the complete name and identity', async () => {
    const f = tabsFixture(), title = '开发任务'.repeat(30) + 'distinctive-tail';
    try {
        await f.tabs.open('stable-id', title, false);
        const row = f.tabs.opened.querySelector<HTMLElement>('[data-opened-id="stable-id"]')!;
        expect(row.querySelector('.workbench-tabs__opened-text > span')!.textContent).toBe('开发任务'.repeat(9) + '开发任…');
        const label = row.querySelector<HTMLButtonElement>('.workbench-tabs__opened-label')!;
        expect(label.title).toContain(title); expect(label.getAttribute('aria-label')).toContain(title);
        const search = f.tabs.opened.querySelector<HTMLInputElement>('input[type="search"]')!;
        search.value = 'distinctive-tail'; search.dispatchEvent(new Event('input'));
        expect(row.hidden).toBe(false); label.click();
        await vi.waitFor(() => expect(f.tabs.current?.id).toBe('stable-id'));
        expect(f.tabs.current?.title).toBe(title);
    } finally {await f.tabs.destroy();}
});

it('closes the workbench entry alongside sessions and restores it after the last session closes', async () => {
    const container = document.createElement('div'), dispose = vi.fn(async () => {});
    document.body.append(container);
    const tabs = new WorkbenchTabs(container, {defaultWindow: {id: 'workbench', title: 'Workbench'},
        activate: async id => { tabs.activate(id); }, dispose, empty() {}, error: vi.fn()});
    try {
        const entry = tabs.get('workbench');
        const header = () => container.querySelector('[data-tab-id="workbench"]')!;
        expect(header().querySelector('.workbench-tabs__close, .workbench-tabs__maximize')).toBeNull();
        expect(tabs.opened.querySelector<HTMLInputElement>('[data-opened-id="workbench"] input')?.disabled).toBe(true);
        await tabs.close('workbench');
        expect(tabs.get('workbench')).toBe(entry);
        expect(dispose).not.toHaveBeenCalled();
        await tabs.open('session-first', 'First', false);
        await tabs.open('session', 'Session', false);
        const session = container.querySelector('[data-tab-id="session"]')!;
        expect(session.querySelector('.workbench-tabs__maximize')).not.toBeNull();
        tabs.activate('workbench');
        expect(header().querySelector('.workbench-tabs__maximize')).toBeNull();
        header().querySelector<HTMLButtonElement>('.workbench-tabs__close')!.click();
        await vi.waitFor(() => expect(tabs.current?.id).toBe('session'));
        expect(tabs.get('workbench')).toBeUndefined();
        session.querySelector<HTMLButtonElement>('.workbench-tabs__close')!.click();
        await vi.waitFor(() => expect(tabs.current?.id).toBe('session-first'));
        expect(tabs.get('workbench')).toBeUndefined();
        await tabs.close('session-first');
        expect(tabs.current?.id).toBe('workbench');
        expect(header().querySelector('.workbench-tabs__close')).toBeNull();
    } finally {await tabs.destroy();}
});

it('shows project context once when a restored conversation title already includes it', () => {
    const container = document.createElement('div'), view = compactNavigation(container, 'Project', () => {}, () => {});
    try {
        view.update('Project · Session', 1);
        expect(container.querySelector<HTMLElement>('.ui-content-titlebar__context')!.hidden).toBe(true);
        expect(container.querySelector('strong')!.textContent).toBe('Project · Session');
        view.update('Session', 1);
        expect(container.querySelector<HTMLElement>('.ui-content-titlebar__context')!.hidden).toBe(false);
        expect(container.querySelector('strong')!.textContent).toBe('Session');
    } finally {view.destroy();}
});

it('clears a removed directory view, disables creation and recovers without hiding IO failures', async () => {
    const refresh = vi.fn(async () => [{ id: '/docs/a.md', name: 'a.md', type: 'file' }]);
    const list = createDirectoryView({ title: 'Docs', path: '/docs', entries: await refresh(), open() {}, refresh,
        actions: [{ label: 'Create', run() {} }] }).element;
    refresh.mockRejectedValueOnce(new FSError('EIO', 'wrapped', undefined, undefined, new FSError('ENOENT', 'gone')));
    await refreshDirectoryList(list);
    expect(list.querySelector('[data-resource-id]')).toBeNull();
    expect(list.querySelector<HTMLElement>('[role="status"]')!.hidden).toBe(false);
    expect(list.querySelector<HTMLButtonElement>('[data-directory-action]')!.disabled).toBe(true);
    await refreshDirectoryList(list);
    expect(list.querySelector('[data-resource-id="/docs/a.md"]')).not.toBeNull();
    expect(list.querySelector<HTMLButtonElement>('[data-directory-action]')!.disabled).toBe(false);
    refresh.mockRejectedValueOnce(new FSError('EIO', 'offline'));
    await expect(refreshDirectoryList(list)).rejects.toMatchObject({ code: 'EIO' });
});

it('shares selection with its owner across select-all, sidebar changes and list recreation', () => {
    let ids: readonly string[] = ['/docs/a.md'];
    const options = { title: 'Docs', path: '/docs', entries: [
        { id: '/docs/a.md', name: 'a.md', type: 'file' }, { id: '/docs/b.md', name: 'b.md', type: 'file' },
    ], open() {}, select: (next: string[]) => { ids = next; }, selectedIds: () => ids };
    const list = createDirectoryView(options).element;
    document.body.append(list);
    const checked = () => [...list.querySelectorAll<HTMLInputElement>('[data-selection-id]')].filter(c => c.checked).map(c => c.dataset.selectionId);
    expect(checked()).toEqual(['/docs/a.md']);
    list.querySelector<HTMLInputElement>('thead input')!.click();
    expect(ids).toEqual(['/docs/a.md', '/docs/b.md']); expect(checked()).toEqual(ids);
    ids = ['/docs/b.md', '/other/file']; refreshDirectorySelection(list);
    expect(checked()).toEqual(['/docs/b.md']); expect(ids).toContain('/other/file');
    const restored = createDirectoryView(options).element;
    expect(restored.querySelector<HTMLInputElement>('[data-selection-id="/docs/b.md"]')!.checked).toBe(true);
});

function tabsFixture(recovery?: Pick<WorkbenchWindowBinding, 'maximization' | 'recoveryResource'>) {
    const container = document.createElement('div'); document.body.append(container);
    const dispose = vi.fn(async () => {}), empty = vi.fn(), error = vi.fn();
    const windows = recovery && {registry: new WorkbenchWindows(), id: 'settings', isActive: () => true, navigate: async () => {}, ...recovery};
    const tabs = new WorkbenchTabs(container, { activate: async id => { tabs.activate(id); }, dispose, empty, error }, undefined, windows);
    return { tabs, container, dispose, empty, error };
}

it('keeps the original tab button mounted through a background title update during a click', async () => {
    const {tabs, container} = tabsFixture();
    try {
        await tabs.open('first', 'First', false);
        await tabs.open('second', 'Second', false);
        const label = container.querySelector<HTMLButtonElement>('[data-resource="first"] [role="tab"]')!;
        const pointer = (type: string) => Object.assign(new MouseEvent(type, {bubbles: true}), {pointerId: 1});
        label.dispatchEvent(pointer('pointerdown'));
        tabs.title('first', 'Updated');
        expect(label.isConnected).toBe(true);
        label.dispatchEvent(pointer('pointerup'));
        label.click();
        expect(tabs.current?.id).toBe('first');
        await vi.waitFor(() => expect(container.querySelector('[data-resource="first"] [role="tab"]')?.getAttribute('aria-selected')).toBe('true'));
        expect(container.querySelector('[data-resource="first"] [role="tab"]')?.textContent).toContain('Updated');
    } finally {await tabs.destroy();}
});

it('activates a tab when its project context is clicked', async () => {
    const {tabs, container} = tabsFixture();
    try {
        await tabs.open('first', 'First', false);
        tabs.context('first', 'Project');
        await tabs.open('second', 'Second', false);
        container.querySelector<HTMLElement>('[data-resource="first"] .workbench-tabs__context')!.click();
        expect(tabs.current?.id).toBe('first');
    } finally {await tabs.destroy();}
});
it('moves restore and pin into the active title bar and restores from the button, Escape or tab change', async () => {
    const {tabs, container} = tabsFixture();
    try {
        await tabs.open('first', 'First', false);
        const inactiveTitle = document.createElement('header'); tabs.current!.panel.append(inactiveTitle);
        tabs.mountTitleBar(inactiveTitle);
        await tabs.open('/second', 'Second', false);
        const panel = tabs.current!.panel;
        const titleBar = document.createElement('header'); panel.append(titleBar);
        const menu = document.createElement('details');
        tabs.mountTitleBar(titleBar, {menu});
        const navigation = container.querySelector<HTMLElement>(':scope > .workbench-tabs__navigation')!;
        expect(container.querySelector('.workbench-tabs__restore')).toBeNull();
        expect(titleBar.contains(menu)).toBe(true);
        const bar = container.querySelector<HTMLElement>('.workbench-tabs__bar')!;
        const draft = document.createElement('textarea');
        draft.value = 'Unsaved'; panel.append(draft);
        const maximize = () => container.querySelector<HTMLButtonElement>('.workbench-tabs__maximize')!;
        const button = maximize();
        expect(button.previousElementSibling?.classList.contains('workbench-tabs__pin')).toBe(true);
        expect(button.nextElementSibling?.classList.contains('workbench-tabs__close')).toBe(true);
        button.click();
        expect(container.dataset.maximized).toBe('true');
        expect(container.querySelector('.workbench-tabs__bar')).toBeNull();
        expect(navigation.hidden).toBe(true);
        const restore = titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__restore')!;
        const pin = titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__title-pin')!;
        expect(pin.nextElementSibling).toBe(restore);
        expect(pin.parentElement?.dataset.windowControls).toBe('true');
        expect(restore.querySelector('rect')).toBeNull();
        expect(pin.parentElement?.nextElementSibling).toBe(menu);
        expect(inactiveTitle.querySelector('.workbench-tabs__restore')).toBeNull();
        expect(container.querySelectorAll('.workbench-tabs__restore')).toHaveLength(1);
        expect(document.activeElement).toBe(restore);
        restore.click();
        expect(container.dataset.maximized).toBeUndefined();
        expect(container.querySelector('.workbench-tabs__bar')).toBe(bar);
        expect(navigation.hidden).toBe(false);
        expect(restore.isConnected).toBe(false);
        expect(titleBar.querySelector('[data-window-controls]')).toBeNull();
        expect(document.activeElement).toBe(button);
        button.click();
        draft.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        expect(container.dataset.maximized).toBeUndefined();
        expect(tabs.current!.panel.querySelector('textarea')).toBe(draft);
        expect(draft.value).toBe('Unsaved');
        button.click();
        pin.click();
        expect(pin.getAttribute('aria-pressed')).toBe('true');
        expect(tabs.current!.pinned).toBe(true);
        pin.click();
        expect(pin.getAttribute('aria-pressed')).toBe('false');
        tabs.activate('first');
        expect(container.dataset.maximized).toBeUndefined();
    } finally { await tabs.destroy(); }
});

it('restores the same maximized window across reload and clears the record when the layout is restored', async () => {
    const first = tabsFixture({maximization: new WindowMaximizationState('reload-test')});
    try {
        await first.tabs.open('terminal', 'Terminal', false);
        first.container.querySelector<HTMLButtonElement>('.workbench-tabs__maximize')!.click();
    } finally {await first.tabs.destroy();}

    const differentAccount = new WindowMaximizationState('another-account');
    expect(differentAccount.current).toBeNull();
    const saved = new WindowMaximizationState('reload-test');
    const other = tabsFixture({maximization: saved, recoveryResource: () => 'other'});
    try {
        await other.tabs.open('other', 'Other', false);
        await other.tabs.open('terminal', 'Terminal', false);
        expect(other.container.dataset.maximized).toBeUndefined();
    } finally {await other.tabs.destroy();}

    const same = tabsFixture({maximization: saved, recoveryResource: () => 'terminal'});
    try {
        await same.tabs.open('terminal', 'Terminal', false);
        expect(same.container.dataset.maximized).toBe('true');
        expect(same.container.querySelector('.workbench-tabs__bar')).toBeNull();
        same.container.querySelector<HTMLButtonElement>('.workbench-tabs__restore')!.click();
        expect(same.container.dataset.maximized).toBeUndefined();
        expect(new WindowMaximizationState('reload-test').current).toBeNull();
    } finally {await same.tabs.destroy();}
});

it('restores a mobile terminal from the recovery checkpoint after its title bar mounts', async () => {
    vi.stubGlobal('matchMedia', () => ({matches: true, addEventListener() {}}));
    const state = new WindowMaximizationState('mobile-checkpoint', {workspace: 'settings', resource: 'terminal'});
    const {tabs, container} = tabsFixture({maximization: state, recoveryResource: () => 'terminal'});
    try {
        const tab = await tabs.open('terminal', 'Terminal', false);
        const title = document.createElement('header'), input = document.createElement('input');
        tab.panel.append(title, input); input.focus();
        expect(container.dataset.maximized).toBeUndefined();
        tabs.mountTitleBar(title, {}, undefined, true);
        expect(container.dataset.maximized).toBe('true');
        expect(title.querySelector('.workbench-tabs__restore')).not.toBeNull();
        expect(document.activeElement).toBe(input);
    } finally {await tabs.destroy(); vi.unstubAllGlobals();}
});

it('keeps the maximization checkpoint usable when browser storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {throw new DOMException('Blocked', 'SecurityError');});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {throw new DOMException('Full', 'QuotaExceededError');});
    const first = new WindowMaximizationState('blocked-storage');
    first.remember('settings', 'terminal');
    const checkpoint = new WindowMaximizationState('blocked-storage', first.current);
    expect(checkpoint.current).toEqual({workspace: 'settings', resource: 'terminal'});
    checkpoint.forget('settings', 'terminal');
    expect(checkpoint.current).toBeNull();
});

it('keeps project context separate from resource names and rename persistence', async () => {
    const f = tabsFixture();
    await f.tabs.open('/note.md', 'note.md', false); f.tabs.context('/note.md', 'Personal');
    f.tabs.rename('/note.md', '/renamed.md', 'renamed.md');
    const header = f.container.querySelector('.workbench-tabs__tab')!;
    expect(header.querySelector('.workbench-tabs__context')?.textContent).toBe('Personal');
    expect(header.querySelector('.workbench-tabs__label')?.getAttribute('aria-label')).toBe('renamed.md');
    expect(f.tabs.snapshot()).toEqual([{id: '/renamed.md', title: 'renamed.md', pinned: false, context: 'Personal', createdAt: expect.any(Number), modifiedAt: expect.any(Number), accessedAt: expect.any(Number) }]);
    expect(f.tabs.get('/renamed.md')?.context).toBe('Personal'); await f.tabs.destroy();
});
it('switches opened documents from the compact header without replacing retained editor DOM', async () => {
    HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    HTMLDialogElement.prototype.close ??= function () { this.open = false; this.dispatchEvent(new Event('close')); };
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; this.dispatchEvent(new Event('close')); });
    const f = tabsFixture(), back = vi.fn(), sidebar = document.createElement('aside');
    sidebar.append(f.tabs.opened); document.body.append(sidebar);
    const first = await f.tabs.open('a', 'First', false); first.panel.innerHTML = '<textarea>Keep this draft</textarea>';
    await f.tabs.open('b', 'Second', false); f.tabs.activate('a');
    const slot = document.createElement('div'); first.panel.append(slot);
    const release = f.tabs.mountCompactNavigation(slot, 'Project', back);
    const buttons = slot.querySelectorAll<HTMLButtonElement>('button'); buttons[0].click(); expect(back).toHaveBeenCalledOnce();
    expect(slot.textContent).toContain('First'); expect(slot.textContent).toContain('Project');
    slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click(); const dialog = document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
    expect(dialog.open).toBe(true); expect(dialog.contains(f.tabs.opened)).toBe(true);
    dialog.querySelector<HTMLButtonElement>('[data-opened-id="b"] .workbench-tabs__opened-label')!.click();
    await vi.waitFor(() => expect(f.tabs.current?.id).toBe('b'));
    await vi.waitFor(() => expect(document.querySelector('.workbench-opened-sheet')).toBeNull());
    expect(first.panel.querySelector('textarea')?.value).toBe('Keep this draft');
    expect(f.tabs.opened.parentElement).toBe(sidebar);
    release(); await f.tabs.destroy();
});

it('locates same-named windows by project and path and retains their context across restoration', async () => {
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; this.dispatchEvent(new Event('close')); });
    const f = tabsFixture(), sidebar = document.createElement('aside'); sidebar.append(f.tabs.opened); document.body.append(sidebar);
    await f.tabs.open('one', 'New conversation', false); f.tabs.context('one', 'Alpha'); f.tabs.location('one', '/work/research');
    await f.tabs.open('two', 'New conversation', false); f.tabs.context('two', 'Beta'); f.tabs.location('two', '/work/design');
    const slot = document.createElement('div'); f.tabs.content.append(slot);
    const release = f.tabs.mountCompactNavigation(slot, 'Beta', () => {});
    try {
        slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click();
        const dialog = document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
        expect(dialog.querySelector('[data-opened-id="one"] small')!.textContent).toBe('Alpha · /work/research');
        const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
        search.value = 'research'; search.dispatchEvent(new Event('input'));
        expect(dialog.querySelector<HTMLElement>('[data-opened-id="one"]')!.hidden).toBe(false);
        expect(dialog.querySelector<HTMLElement>('[data-opened-id="two"]')!.hidden).toBe(true);
        f.tabs.title('one', 'Renamed'); expect(f.tabs.current?.id).toBe('two');
        expect(dialog.querySelector<HTMLElement>('[data-opened-id="two"]')!.hidden).toBe(true);
        dialog.close(); expect(sidebar.querySelector<HTMLElement>('[data-opened-id="two"]')!.hidden).toBe(true);
        const saved = readWorkbenchSnapshot({ version: 1, tabs: f.tabs.snapshot() });
        expect(saved!.tabs![0]).toMatchObject({ id: 'one', title: 'Renamed', context: 'Alpha', location: '/work/research' });
        const restoredHost = document.createElement('div'); document.body.append(restoredHost);
        const restored = new WorkbenchTabs(restoredHost, { activate: vi.fn(), dispose: async () => {}, empty() {}, error() {} }, saved!.tabs);
        expect(restored.opened.querySelector('[data-opened-id="one"] small')!.textContent).toBe('Alpha · /work/research');
        await restored.destroy();
    } finally { release(); await f.tabs.destroy(); }
});

it('lists windows immediately and closes a filtered multi-selection while retaining failed and pinned windows', async () => {
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; this.dispatchEvent(new Event('close')); });
    const host = document.createElement('div'), slot = document.createElement('div'); document.body.append(host, slot);
    const dispose = vi.fn(async () => {}), error = vi.fn();
    const tabs = new WorkbenchTabs(host, { navigation: 'Workbench', activate: async id => {tabs.activate(id);}, dispose, error, empty() {} });
    for (const id of ['one', 'two', 'three', 'pinned']) {
        await tabs.open(id, id + '.md', false); tabs.context(id, id === 'three' ? 'Beta' : 'Alpha'); tabs.location(id, '/notes/' + id + '.md');
    }
    tabs.pin('pinned'); const release = tabs.mountWindowList(slot);
    try {
        slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click();
        const dialog = document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
        expect(dialog.querySelectorAll('[data-opened-id]')).toHaveLength(4);
        expect([...dialog.querySelectorAll<HTMLElement>('[data-opened-id]')].every(row => !row.hidden)).toBe(true);
        expect(dialog.querySelector('[data-opened-id="one"] small')!.textContent).toBe('Workbench · Alpha · /notes/one.md');
        const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
        search.value = 'alpha'; search.dispatchEvent(new Event('input'));
        expect(dialog.querySelector<HTMLElement>('[data-opened-id="three"]')!.hidden).toBe(true);
        dialog.querySelector<HTMLInputElement>('.workbench-tabs__opened-toolbar input')!.click();
        expect(dialog.querySelector<HTMLInputElement>('[data-opened-id="one"] input')!.checked).toBe(true);
        expect(dialog.querySelector<HTMLInputElement>('[data-opened-id="two"] input')!.checked).toBe(true);
        expect(dialog.querySelector<HTMLInputElement>('[data-opened-id="three"] input')!.checked).toBe(false);
        expect(dialog.querySelector<HTMLInputElement>('[data-opened-id="pinned"] input')!.disabled).toBe(true);
        dispose.mockRejectedValueOnce(new Error('save failed'));
        dialog.querySelector<HTMLButtonElement>('[data-action="close-selected-tabs"]')!.click();
        await vi.waitFor(() => expect(tabs.get('two')).toBeUndefined());
        expect(tabs.get('one')!.failed).toBe(true); expect(tabs.get('three')).toBeDefined(); expect(tabs.get('pinned')).toBeDefined();
        expect(error).toHaveBeenCalledOnce(); expect(dialog.open).toBe(true);
        search.value = ''; search.dispatchEvent(new Event('input'));
        expect(dialog.querySelector<HTMLElement>('[data-opened-id="three"]')!.hidden).toBe(false);
    } finally { release(); await tabs.destroy(); }
});

it('fills legacy window locations on demand without opening their editors', async () => {
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; this.dispatchEvent(new Event('close')); });
    const host = document.createElement('div'), slot = document.createElement('div'); document.body.append(host, slot);
    const activate = vi.fn(), describe = vi.fn(async () => ({ context: 'Legacy project', location: '/old/project' }));
    const tabs = new WorkbenchTabs(host, { activate, describe, dispose: async () => {}, empty() {}, error() {} }, [
        { id: 'old-session', title: 'New conversation', pinned: false },
    ]);
    const release = tabs.mountCompactNavigation(slot, '', () => {});
    try {
        expect(describe).not.toHaveBeenCalled(); slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click();
        await vi.waitFor(() => expect(document.querySelector('.workbench-tabs__opened-text small')!.textContent).toBe('Legacy project · /old/project'));
        expect(activate).not.toHaveBeenCalled(); expect(describe).toHaveBeenCalledOnce();
    } finally { release(); await tabs.destroy(); }
});

it.each(['context', 'location', 'route-roundtrip'] as const)('discards late descriptions after a newer %s update', async field => {
    HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    HTMLDialogElement.prototype.close ??= function () { this.open = false; this.dispatchEvent(new Event('close')); };
    let finish!: (info: { context: string; location: string }) => void;
    const host = document.createElement('div'), slot = document.createElement('div'); document.body.append(host, slot);
    const tabs = new WorkbenchTabs(host, { describe: () => new Promise(resolve => { finish = resolve; }),
        activate: vi.fn(), dispose: async () => {}, empty() {}, error() {} }, [
        { id: 'session', title: 'Conversation', pinned: false },
    ]);
    const release = tabs.mountCompactNavigation(slot, '', () => {});
    try {
        slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click();
        if (field === 'route-roundtrip') { tabs.rename('session', 'temporary', 'Conversation'); tabs.rename('temporary', 'session', 'Conversation'); }
        else { tabs[field]('session', 'fresh'); if (field === 'context') tabs.context('session', undefined); }
        const before = tabs.snapshot();
        finish({ context: 'Old project', location: '/stale' }); await Promise.resolve(); await Promise.resolve();
        expect(tabs.snapshot()).toEqual(before);
        expect(tabs.get('session')!.location).not.toBe('/stale');
    } finally { release(); await tabs.destroy(); }
});

it('does not apply a late location lookup after the window route changes', async () => {
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () { this.open = true; });
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () { this.open = false; this.dispatchEvent(new Event('close')); });
    let finish!: (value: { location: string }) => void;
    const host = document.createElement('div'), slot = document.createElement('div'); document.body.append(host, slot);
    const describe = vi.fn(() => new Promise<{ location: string }>(resolve => { finish = resolve; }));
    const tabs = new WorkbenchTabs(host, { describe, activate: vi.fn(), dispose: async () => {}, empty() {}, error() {} }, [
        { id: '/old/name.md', title: 'name.md', pinned: false },
    ]);
    const release = tabs.mountCompactNavigation(slot, '', () => {});
    try {
        slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click(); expect(describe).toHaveBeenCalledOnce();
        tabs.rename('/old/name.md', '/new/name.md', 'name.md'); finish({ location: '/old/name.md' });
        await Promise.resolve(); await Promise.resolve();
        expect(tabs.get('/new/name.md')!.location).toBeUndefined(); expect(tabs.get('/old/name.md')).toBeUndefined();
    } finally { release(); await tabs.destroy(); }
});
it('promotes an edited preview, preserves its DOM and does not demote it after saving', async () => {
    const f = tabsFixture(), events = new Map<string, () => void>();
    const a = await f.tabs.open('/a.md', 'a.md'); a.panel.textContent = 'cursor and undo owner';
    f.tabs.bind(a, { on: (name: string, callback: () => void) => { events.set(name, callback); return () => {}; } } as never);
    events.get('interactiveChange')!(); expect(a.preview).toBe(false); expect(a.dirty).toBe(true);
    await f.tabs.open('/b.md', 'b.md'); expect(a.panel.isConnected).toBe(true); expect(a.panel.hidden).toBe(true);
    events.get('saved')!(); expect(a.preview).toBe(false); expect(a.dirty).toBe(false);
    await f.tabs.open('/a.md', 'a.md'); expect(f.tabs.current).toBe(a); expect(a.panel.textContent).toBe('cursor and undo owner');
    await f.tabs.destroy();
});
it('replaces only the preview and protects pinned tabs during close-saved', async () => {
    const f = tabsFixture(); await f.tabs.open('/a', 'a'); await f.tabs.open('/b', 'b');
    expect(f.tabs.get('/a')).toBeUndefined(); f.tabs.pin('/b');
    await f.tabs.open('/c', 'c');
    f.tabs.opened.querySelector<HTMLButtonElement>('[data-action=close-saved-tabs]')!.click();
    await vi.waitFor(() => expect(f.tabs.get('/c')).toBeUndefined()); expect(f.tabs.get('/b')?.pinned).toBe(true);
    await f.tabs.destroy();
});
it('selects open tabs, keeps pinned files and continues closing when one save fails', async () => {
    const f = tabsFixture(); document.body.append(f.tabs.opened);
    await f.tabs.open('/a', 'a'); f.tabs.keep('/a'); await f.tabs.open('/reference', 'reference'); f.tabs.pin('/reference');
    await f.tabs.open('/c', 'c'); f.tabs.keep('/c'); f.dispose.mockRejectedValueOnce(new Error('save failed'));
    f.tabs.opened.querySelector<HTMLInputElement>('.workbench-tabs__opened-toolbar input')!.click();
    f.tabs.opened.querySelector<HTMLButtonElement>('[data-action="close-selected-tabs"]')!.click();
    await vi.waitFor(() => expect(f.tabs.get('/c')).toBeUndefined());
    expect(f.tabs.get('/a')?.failed).toBe(true); expect(f.tabs.get('/reference')?.pinned).toBe(true);
    expect(f.tabs.opened.querySelector('[data-opened-id="/reference"] [aria-pressed="true"] svg')).not.toBeNull();
    await f.tabs.destroy();
});
it('retains failed saves, shares concurrent close requests and lets the user retry', async () => {
    const f = tabsFixture(), tab = await f.tabs.open('/draft', 'draft');
    f.dispose.mockRejectedValueOnce(new Error('disk full'));
    const first = f.tabs.close('/draft'); expect(f.tabs.close('/draft')).toBe(first);
    await expect(first).rejects.toThrow('disk full'); expect(f.tabs.current).toBe(tab); expect(tab.panel.isConnected).toBe(true);
    expect(tab.preview).toBe(false); expect(tab.failed).toBe(true);
    await f.tabs.close('/draft'); expect(f.tabs.get('/draft')).toBeUndefined(); await f.tabs.destroy();
});
it('remaps an inactive renamed file and preserves pinned metadata during shutdown', async () => {
    const f = tabsFixture(); await f.tabs.open('/old.md', 'old.md'); f.tabs.pin('/old.md');
    await f.tabs.open('/other.md', 'other.md'); f.tabs.rename('/old.md', '/new.md', 'new.md');
    expect(f.tabs.get('/new.md')?.pinned).toBe(true); expect(f.tabs.get('/old.md')).toBeUndefined();
    expect(f.tabs.snapshot()).toEqual([{ id: '/new.md', title: 'new.md', pinned: true, createdAt: expect.any(Number), modifiedAt: expect.any(Number), accessedAt: expect.any(Number) }]); await f.tabs.destroy();
});
it('shares the same search input and query between the sidebar and the window dialog', async () => {
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () {this.open = true;});
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function () {this.open = false; this.dispatchEvent(new Event('close'));});
    const f = tabsFixture(), sidebar = document.createElement('aside'), slot = document.createElement('div');
    sidebar.append(f.tabs.opened); document.body.append(sidebar, slot);
    await f.tabs.open('one', 'First', false); await f.tabs.open('two', 'Second', false);
    const search = sidebar.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'First'; search.dispatchEvent(new Event('input'));
    expect(sidebar.querySelector<HTMLElement>('[data-opened-id="two"]')!.hidden).toBe(true);
    const release = f.tabs.mountWindowList(slot); slot.querySelector<HTMLButtonElement>('[aria-haspopup]')!.click();
    const dialog = document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
    expect(dialog.querySelector('input[type="search"]')).toBe(search);
    dialog.close(); expect(sidebar.querySelector('input[type="search"]')).toBe(search); expect(search.value).toBe('First');
    release(); await f.tabs.destroy();
});
it('restores sidebar width while ignoring obsolete collapsed sections', () => {
    let state: WorkbenchSnapshot = {version: 1, width: 320, navigationHeight: 60, navigationCollapsed: true, openedCollapsed: false};
    const host = document.createElement('div'); document.body.append(host);
    const port = {load: () => state, save: (value: WorkbenchSnapshot) => {state = value;}};
    const sidebar = new WorkbenchSidebar(host, document.createElement('div'), port);
    host.querySelector('[aria-orientation="vertical"]')!.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
    expect(state.width).toBe(336); expect(host.querySelector('[data-section="opened"]')).toBeNull();
    expect(host.querySelector<HTMLElement>('[data-section="navigation"]')!.hidden).toBe(false);
    sidebar.destroy(); const restored = new WorkbenchSidebar(host, document.createElement('div'), port);
    expect(host.style.getPropertyValue('--vfs-sidebar-width')).toBe('336px'); restored.destroy();
});
it('filters full filenames and preserves its query across a metadata refresh', async () => {
    const open = vi.fn(), name = '完整文件名称'.repeat(30) + '隐藏尾部.md';
    const list = createDirectoryView({ title: 'Docs', path: '/docs', entries: [
        { id: '/docs/long.md', name, type: 'file', created: 1, modified: 2 },
        { id: '/docs/other.md', name: 'other.md', type: 'file' },
    ], open, refresh: async () => [{ id: '/docs/long.md', name, type: 'file', modified: 3 }] }).element;
    const label = list.querySelector<HTMLButtonElement>('[data-resource-id="/docs/long.md"] .workbench-directory__name')!;
    expect(Array.from(label.lastElementChild!.textContent!).length).toBe(40);
    expect(label.lastElementChild!.textContent).toMatch(/…$/);
    expect(label.getAttribute('aria-label')).toBe(name); expect(label.title).toContain(name);
    const input = list.querySelector<HTMLInputElement>('input[type="search"]')!; input.value = '隐藏尾部'; input.dispatchEvent(new Event('input'));
    expect(list.querySelectorAll('tbody tr')).toHaveLength(1);
    await refreshDirectoryList(list); expect(input.value).toBe('隐藏尾部');
    list.querySelector<HTMLButtonElement>('.workbench-directory__name')!.click(); expect(open).toHaveBeenCalledWith('/docs/long.md');
});
it('selects filtered directory rows, preserves checks across sorting and gates bulk mutations', async () => {
    const select = vi.fn(), move = vi.fn(async () => {}), remove = vi.fn(async () => {});
    const list = createDirectoryView({ title: 'Docs', path: '/docs', entries: [
        { id: '/docs/a.md', name: 'a.md', type: 'file' }, { id: '/docs/b.md', name: 'b.md', type: 'file' },
    ], open() {}, select, bulkActions: [{ id: 'move', label: '移动', allows: () => true, run: move },
        { id: 'delete', label: '删除', allows: () => false, run: remove }] }).element; document.body.append(list);
    const search = list.querySelector<HTMLInputElement>('input[type="search"]')!; search.value = 'a.md'; search.dispatchEvent(new Event('input'));
    list.querySelector<HTMLInputElement>('thead input')!.click();
    expect(select).toHaveBeenLastCalledWith(['/docs/a.md']);
    search.value = ''; search.dispatchEvent(new Event('input'));
    list.querySelector<HTMLButtonElement>('th[data-column="name"] button')!.click();
    expect(list.querySelector<HTMLInputElement>('[data-selection-id="/docs/a.md"]')?.checked).toBe(true);
    expect(list.querySelector<HTMLInputElement>('thead input')?.indeterminate).toBe(true);
    expect(list.querySelector<HTMLButtonElement>('[data-action="bulk-delete"]')?.disabled).toBe(true);
    list.querySelector<HTMLButtonElement>('[data-action="bulk-move"]')!.click();
    await vi.waitFor(() => expect(move).toHaveBeenCalledWith(['/docs/a.md'])); expect(remove).not.toHaveBeenCalled();
    expect(list.querySelector('[data-resource-id="/docs/a.md"] [data-file-icon="document"]')).not.toBeNull();
});
it('keeps completed editor signals alive across new reads and cancels unfinished reads', () => {
    const loads = new LatestViewLoad(), first = loads.begin(), cancel = loads.detach(first), second = loads.begin();
    expect(first.signal.aborted).toBe(false); loads.begin(); expect(second.signal.aborted).toBe(true); cancel(); expect(first.signal.aborted).toBe(true);
});
it('validates restored layout and rejects unknown versions without breaking startup', () => {
    expect(readWorkbenchSnapshot({ version: 2 })).toBeUndefined();
    expect(readWorkbenchSnapshot({ version: 1, width: 9999, tabs: [{ id: 1 }, { id: '/a', title: 'a', pinned: true }] }))
        .toMatchObject({ width: 600, tabs: [{ id: '/a', title: 'a', pinned: true }] });
});
it('switches edited files through the real connector without recreating their editors', async () => {
    const listeners = new Map<string, (payload: any) => void>(), changes = new Map<string, Map<string, () => void>>();
    const ui = { on: (event: string, callback: any) => { listeners.set(event, callback); return () => {}; }, getNode: () => undefined };
    const container = document.createElement('div'); document.body.append(container);
    const factory = vi.fn(async (mount: HTMLElement, options: any) => {
        mount.textContent = options.initialContent; const events = new Map<string, () => void>(); changes.set(options.target.path, events);
        return { on: (name: string, callback: () => void) => { events.set(name, callback); return () => {}; }, flushPendingSave: vi.fn(), destroy: vi.fn() };
    });
    const driver = {readContent: async (id: string) => new TextEncoder().encode(id).buffer};
    const lifecycle = connectEditorLifecycle(ui as never, {driver} as never, container, factory as never);
    const select = (id: string) => listeners.get('sessionSelected')!({ item: { id, type: 'file', metadata: { title: id, custom: { _extension: '.md' } } } });
    select('/a'); await vi.waitFor(() => expect(changes.has('/a')).toBe(true)); changes.get('/a')!.get('interactiveChange')!();
    select('/b'); await vi.waitFor(() => expect(changes.has('/b')).toBe(true));
    select('/a'); await vi.waitFor(() => expect(container.querySelector('.workbench-tabs__panel:not([hidden])')?.textContent).toBe('/a'));
    expect(factory).toHaveBeenCalledTimes(2); await lifecycle();
});
it('opens files from the root details, filters ignored files and returns to the retained root tab', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    await fs.driver.createDirectory({ parentPath: '/', name: 'docs' });
    await fs.driver.createFile({ parentPath: '/docs', name: 'linked.md', content: '# Intro\nLinked body' });
    await fs.driver.createFile({ parentPath: '/', name: '.gitignore', content: '*.log' });
    await fs.driver.createFile({ parentPath: '/', name: 'hidden.log', content: 'hidden' });
    await fs.driver.createFile({ parentPath: '/', name: '完整文件名称.md', content: 'body' });
    const sidebar = document.createElement('div'), main = document.createElement('div'); document.body.append(sidebar, main);
    const factory = vi.fn(async (mount: HTMLElement, _options: any) => {
        mount.textContent = 'file body'; return { destroy: vi.fn(), flushPendingSave: vi.fn(), navigateTo: vi.fn(async () => {}), on: () => () => {} };
    });
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main, editorFactory: factory as never, fileTypes: [{ extensions: ['.md'], icon: FILE_ICONS.code }] });
    try {
        await workbench.start();
        expect(factory).not.toHaveBeenCalled();
        sidebar.querySelector<HTMLButtonElement>('[data-action="open-root"]')!.click();
        await vi.waitFor(() => expect(main.querySelector('[data-resource-id="/完整文件名称.md"]'), main.innerHTML).not.toBeNull());
        const refresh = sidebar.querySelector<HTMLButtonElement>('.vfs-sidebar__navigation [data-action="refresh"]')!;
        expect(refresh).not.toBeNull(); expect(refresh.hidden).toBe(false);
        expect(refresh.closest('[hidden]')).toBeNull(); expect(refresh.disabled).toBe(false);
        expect(refresh.title).toBe('刷新'); expect(refresh.querySelector('svg')).not.toBeNull();
        const read = vi.spyOn(fs.driver, 'getChildren');
        refresh.click();
        await vi.waitFor(() => expect(read).toHaveBeenCalledWith('/'));
        await vi.waitFor(() => expect(refresh.disabled).toBe(false)); read.mockRestore();
        expect(main.querySelector('[data-resource-id="/hidden.log"]')).toBeNull(); expect(sidebar.textContent).toContain('完整文件名称.md');
        const toolbar = main.querySelector('.workbench-directory__toolbar')!;
        expect([...toolbar.querySelectorAll(':scope > button')].map(button => button.title)).toEqual(['刷新列表', '新建文件', '新建目录']);
        expect(main.querySelector('.workbench-directory__heading button')).toBeNull();
        expect(main.querySelector('[data-resource-id="/docs"] [data-row-create]')).toBeNull();

        expect(sidebar.querySelector('[data-item-id="/完整文件名称.md"] [data-file-icon="code"]')).not.toBeNull();
        expect(main.querySelector('[data-resource-id="/完整文件名称.md"] .file-type-icon [data-file-icon="code"]')).not.toBeNull();
        main.querySelector<HTMLButtonElement>('[data-resource-id="/完整文件名称.md"] .workbench-directory__name')!.click();
        await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
        expect(sidebar.querySelector('[data-opened-id]')).toBeNull();
        HTMLDialogElement.prototype.showModal ??= function () {this.open = true;};
        HTMLDialogElement.prototype.close ??= function () {this.open = false; this.dispatchEvent(new Event('close'));};
        main.querySelector<HTMLButtonElement>('.workbench-tabs__bar-windows')!.click();
        const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(dialog.querySelector('[data-opened-id="/完整文件名称.md"] .file-type-icon [data-file-icon="code"]')).not.toBeNull();
        dialog.close();
        main.querySelector<HTMLButtonElement>('[data-tab-id="/"] .workbench-tabs__label')!.click();
        await vi.waitFor(() => expect(main.querySelector('.workbench-tabs__panel:not([hidden]) .workbench-directory')).not.toBeNull());
        expect(sidebar.querySelector('[data-item-type="file"] [data-row-create]')).toBeNull();
        expect(sidebar.querySelector('[data-item-type="directory"] [data-row-create="file"] svg')).not.toBeNull();
        expect(await fs.driver.readContent('/hidden.log', { encoding: 'utf-8' })).toBe('hidden');
        await factory.mock.calls[0][1].hostContext.openFile('/docs/linked.md', 'intro');
        expect(factory.mock.calls.at(-1)![1].target.path).toBe('/docs/linked.md');
        expect(factory.mock.calls.at(-1)![1].initialContent).toContain('Linked body');
        expect((await factory.mock.results.at(-1)!.value).navigateTo).toHaveBeenCalledWith({ elementId: 'intro' });
    } finally { await workbench.destroy(); await manager.dispose(); }
});
it('uses deletion confirmation and refreshes root details after a bulk delete', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }); const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({ parentPath: '/', name: 'a.md', content: 'a' });
    await fs.driver.createFile({ parentPath: '/', name: 'b.md', content: 'b' });
    const main = document.createElement('div'), sidebar = document.createElement('div'); document.body.append(sidebar, main);
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main, editorFactory: (async () => ({ destroy() {} })) as never });
    const confirm = vi.fn(() => false); vi.stubGlobal('confirm', confirm);
    try {
        await workbench.start(); sidebar.querySelector<HTMLButtonElement>('[data-action="open-root"]')!.click();
        await vi.waitFor(() => expect(main.querySelector('[data-resource-id="/a.md"]')).not.toBeNull());
        main.querySelector<HTMLInputElement>('[data-selection-id="/a.md"]')!.click(); main.querySelector<HTMLInputElement>('[data-selection-id="/b.md"]')!.click();
        main.querySelector<HTMLButtonElement>('[data-action="bulk-delete"]')!.click();
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce()); expect(await fs.driver.exists('/a.md')).toBe(true);
        await vi.waitFor(() => expect(main.querySelector<HTMLButtonElement>('[data-action="bulk-delete"]')?.disabled).toBe(false));
        confirm.mockReturnValue(true); main.querySelector<HTMLButtonElement>('[data-action="bulk-delete"]')!.click();
        await vi.waitFor(async () => expect(await fs.driver.exists('/a.md')).toBe(false));
        await vi.waitFor(() => expect(main.querySelector('[data-resource-id="/b.md"]')).toBeNull());
    } finally { await workbench.destroy(); await manager.dispose(); vi.unstubAllGlobals(); }
});
it('moves a pinned open file through the shared picker and saves to its new path', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }); const fs = await manager.openFileSystem('/');
    await fs.driver.createDirectory({ parentPath: '/', name: 'destination' });
    await fs.driver.createFile({ parentPath: '/', name: 'source.md', content: 'body' });
    const main = document.createElement('div'), sidebar = document.createElement('div'); document.body.append(sidebar, main);
    const factory = vi.fn(async (_mount: HTMLElement, options: any) => ({ destroy() {}, flushPendingSave: async () => {}, on: () => () => {},
        updateNodeId: (path: string) => { options.target.path = path; } }));
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main, editorFactory: factory as never });
    try {
        await workbench.start(); sidebar.querySelector<HTMLButtonElement>('[data-action="open-root"]')!.click();
        await vi.waitFor(() => expect(main.querySelector('[data-resource-id="/source.md"]')).not.toBeNull());
        main.querySelector<HTMLButtonElement>('[data-resource-id="/source.md"] .workbench-directory__name')!.click();
        await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
        main.querySelector<HTMLButtonElement>('[data-tab-id="/source.md"] .workbench-tabs__pin')!.click();
        main.querySelector<HTMLButtonElement>('[data-tab-id="/"] .workbench-tabs__label')!.click();
        await vi.waitFor(() => expect(main.querySelector('.workbench-tabs__panel:not([hidden]) [data-selection-id="/source.md"]')).not.toBeNull());
        const sourceSelection = main.querySelector<HTMLInputElement>('[data-selection-id="/source.md"]')!;
        if (!sourceSelection.checked) sourceSelection.click();
        main.querySelector<HTMLButtonElement>('[data-action="bulk-move"]')!.click();
        await vi.waitFor(() => expect(document.querySelector('.vfs-move-modal [data-folder-id="/destination"]')).not.toBeNull());
        document.querySelector<HTMLElement>('.vfs-move-modal [data-folder-id="/destination"]')!.click();
        document.querySelector<HTMLButtonElement>('.vfs-move-modal [data-action="confirm-move"]')!.click();
        await vi.waitFor(async () => expect(await fs.driver.exists('/destination/source.md')).toBe(true));
        await vi.waitFor(() => expect(main.querySelector('[data-tab-id="/destination/source.md"]')).not.toBeNull());
        const write = vi.spyOn(fs.driver, 'writeContent');
        const options = factory.mock.calls[0][1]; await options.hostContext.saveContent(options.target.path, '移动后的笔记');
        const [savedPath, bytes] = write.mock.calls[0]!;
        expect(savedPath).toBe('/destination/source.md');
        expect(Object.prototype.toString.call(bytes)).toBe('[object ArrayBuffer]');
        expect(await fs.driver.readContent('/destination/source.md', { encoding: 'utf-8' })).toBe('移动后的笔记');
        expect(factory).toHaveBeenCalledOnce();
    } finally { await workbench.destroy(); await manager.dispose(); }
});

it('shows readable file sizes before modified time and keeps unknown directory sizes empty', () => {
    const list = createDirectoryView({ title: 'Docs', path: '/', open() {}, entries: [
        { id: '/folder', name: 'folder', type: 'directory' },
        { id: '/empty.txt', name: 'empty.txt', type: 'file', size: 0 },
        { id: '/note.md', name: 'note.md', type: 'file', size: 1536, created: 1700000000000, modified: 1700000100000, description: '说明' },
        { id: '/image.png', name: 'image.png', type: 'file', size: 2097152 },
    ] }).element;
    expect([...list.querySelectorAll('th')].map(cell => (cell as HTMLElement).dataset.column)).toEqual(['name', 'size', 'modified', 'type', 'created']);
    expect(list.querySelector('details')).toBeNull();
    expect(list.querySelector('[data-resource-id="/note.md"]')?.children).toHaveLength(5);
    const tooltip = list.querySelector<HTMLButtonElement>('[data-resource-id="/note.md"] .workbench-directory__name')!.title;
    expect(tooltip).toContain('note.md\n说明'); expect(tooltip).toContain('创建时间:'); expect(tooltip).toContain('修改时间:');
    expect(tooltip).toContain(formatDateTime(new Date(1700000000000), 'zh-CN'));
    expect(list.querySelector<HTMLButtonElement>('[data-resource-id="/folder"] .workbench-directory__name')!.title).toContain('创建时间: —');
    const size = (id: string) => list.querySelector<HTMLElement>(`[data-resource-id="${id}"] [data-column="size"]`)!;
    expect(size('/empty.txt').textContent).toBe('0 B'); expect(size('/note.md').textContent).toBe('1.5 KiB');
    expect(size('/image.png').textContent).toBe('2 MiB'); expect(size('/folder').textContent).toBe('—');
    expect(size('/note.md').title.replace(/[,\s]/g, '')).toBe('1536B');
});

it('restores layout and tab entries without opening the saved file; an explicit open waits for its editor', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }); const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({ parentPath: '/', name: 'saved.md', content: 'saved file body' });
    const main = document.createElement('div'), sidebar = document.createElement('div'); document.body.append(sidebar, main);
    const snapshot = { activeId: '/saved.md', expandedFolderIds: [], selectedItemIds: ['/saved.md'] };
    const factory = vi.fn(async (mount: HTMLElement) => { await new Promise(resolve => setTimeout(resolve, 10)); mount.textContent = 'editor ready'; return { destroy() {} }; });
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: main, editorFactory: factory as never,
        uiPersistence: { load: () => snapshot, save() {} },
        workbenchState: { load: () => ({ version: 1, tabs: [{ id: '/saved.md', title: 'Saved tab', pinned: true }] }), save() {} } });
    try {
        await workbench.start();
        expect(factory).not.toHaveBeenCalled(); expect(workbench.getActiveFilePath()).toBeNull();
        expect(main.textContent).toContain('Saved tab'); expect(main.textContent).not.toContain('editor ready');
        expect(snapshot.activeId).toBe('/saved.md'); expect(snapshot.selectedItemIds).toEqual(['/saved.md']);
        await workbench.openFile('/saved.md');
        expect(factory).toHaveBeenCalledOnce(); expect(main.textContent).toContain('editor ready');
    } finally { await workbench.destroy(); await manager.dispose(); }
});

it('uses a display-only path in compact directory navigation and restores document titles on activation', async () => {
    const f = tabsFixture(), open = vi.fn();
    const dir = await f.tabs.open('directory', '文件', false);
    f.tabs.context(dir.id, '个人');
    f.tabs.setNavigationLabel(dir.id, createDirectoryBreadcrumbs([{id: '/', label: '所有项目'}, {id: '/p', label: '个人'}, {id: '/p/files', label: '文件'}], open));
    const label = () => f.container.querySelector('.workbench-tabs__navigation .ui-content-titlebar__identity')!;
    try {
        expect(label().textContent).toBe('所有项目 / 个人 / 文件');
        expect(label().querySelector('strong')).toBeNull();
        label().querySelector<HTMLButtonElement>('[data-directory-path="/p"]')!.click(); expect(open).toHaveBeenCalledWith('/p');
        expect(f.tabs.snapshot()[0]).toEqual({id: 'directory', title: '文件', pinned: false, context: '个人', createdAt: expect.any(Number), modifiedAt: expect.any(Number), accessedAt: expect.any(Number) });
        await f.tabs.open('doc', 'notes.md', false); expect(label().querySelector('nav')).toBeNull(); expect(label().textContent).toContain('notes.md');
        f.tabs.activate(dir.id); expect(label().textContent).toBe('所有项目 / 个人 / 文件');
    } finally { await f.tabs.destroy(); }
});

it('reveals activated tabs horizontally, preserves manual browsing on metadata updates and cancels retired work', async () => {
    let frameId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {frames.set(++frameId, callback); return frameId;});
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => {frames.delete(id);});
    const flush = () => {for (const [id, callback] of [...frames]) {frames.delete(id); callback(0);}};
    const f = tabsFixture(), bar = f.container.querySelector<HTMLElement>('.workbench-tabs__bar')!;
    Object.defineProperty(bar, 'clientWidth', {value: 100});
    const scroll = vi.fn((options: ScrollToOptions) => {bar.scrollLeft += options.left ?? 0;});
    bar.scrollBy = scroll;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
        const index = ['a', 'b', 'c'].indexOf(this.dataset.tabId ?? '');
        return new DOMRect(index < 0 ? 0 : index * 70 - bar.scrollLeft, 0, index < 0 ? 100 : 70, 40);
    });
    try {
        await f.tabs.open('a', 'First', false); await f.tabs.open('b', 'Second', false);
        const last = await f.tabs.open('c', 'Last', false);
        f.container.scrollTop = 25; last.panel.scrollTop = 50; flush();
        expect(scroll).toHaveBeenLastCalledWith({left: 110, behavior: 'smooth'});
        expect(f.container.scrollTop).toBe(25); expect(last.panel.scrollTop).toBe(50);
        scroll.mockClear(); bar.scrollLeft = 0;
        f.tabs.title('b', 'Background title'); flush(); expect(scroll).not.toHaveBeenCalled();
        f.tabs.activate('c'); flush(); expect(bar.scrollLeft).toBe(110);
        f.tabs.activate('a'); flush(); expect(bar.scrollLeft).toBe(0);
        scroll.mockClear(); f.tabs.activate('c'); await f.tabs.destroy(); flush();
        expect(scroll).not.toHaveBeenCalled(); expect(frames.size).toBe(0);
    } finally {await f.tabs.destroy();}
});

it('moves one editable draft label between desktop and mobile navigation without replacing its DOM', async () => {
    const handlers = new Set<() => void>(), media = {matches: false, addEventListener: (_: string, run: () => void) => handlers.add(run), removeEventListener: (_: string, run: () => void) => handlers.delete(run)};
    vi.stubGlobal('matchMedia', () => media);
    const host = document.createElement('div'), header = document.createElement('div'), slot = document.createElement('div'), label = document.createElement('input');
    document.body.append(host, header); header.append(label, slot); label.value = 'Keep title';
    const tabs = new WorkbenchTabs(host, {activate: vi.fn(), dispose: async () => {}, empty() {}, error() {}});
    const close = tabs.mountCompactNavigation(slot, 'Project', () => {}, label);
    try {
        expect(label.parentElement).toBe(header);
        media.matches = true; handlers.forEach(run => run()); expect(label.closest('.workbench-compact-navigation')).not.toBeNull();
        await tabs.open('draft:project', 'Old title', false); tabs.title('draft:project', 'Updated tab title');
        expect(label.value).toBe('Keep title'); expect(label.closest('.workbench-compact-navigation')).not.toBeNull();
        media.matches = false; handlers.forEach(run => run()); expect(label.parentElement).toBe(header);
    } finally {close(); await tabs.destroy(); vi.unstubAllGlobals();}
});

it('retains recent notebook files and preserves pinned resources and failed saves', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    for (const owner of ['a', 'b']) {
        await fs.driver.createDirectory({parentPath: '/', name: owner});
        await fs.driver.createDirectory({parentPath: '/' + owner, name: 'notes'});
        await fs.driver.createFile({parentPath: '/' + owner + '/notes', name: 'same.md', content: owner});
    }
    for (const name of ['third.md', 'fourth.md', 'failure.md']) await fs.driver.createFile({parentPath: '/', name, content: name});
    const main = document.createElement('main'), sidebar = document.createElement('aside');
    document.body.append(sidebar, main);
    const flush = vi.fn(async () => {}), destroy = vi.fn(async () => {});
    const factory = vi.fn(async (mount: HTMLElement, options: {initialContent: string}) => {
        if (options.initialContent === 'failure.md') throw new FSError('EIO', 'Could not load note');
        mount.textContent = options.initialContent;
        return {flushPendingSave: flush, destroy};
    });
    const set = vi.fn(async () => {}).mockRejectedValueOnce(new FSError('EIO', 'Pin write failed'));
    const registry = new WorkbenchWindows(undefined, {set, list: async () => [], navigate: async () => {}});
    const workbench = new Workbench({files: {fs, cwd: '/'}, sidebarContainer: sidebar, editorContainer: main,
        editorFactory: factory as never, defaultWindowId: 'notebook',
        windows: {registry, id: 'notes', isActive: () => true, navigate: async () => {}}});
    const active = () => main.querySelector<HTMLElement>('.workbench-tabs__tab.is-active')!;
    const pin = () => active().querySelector<HTMLButtonElement>('.workbench-tabs__pin')!.click();
    try {
        await workbench.start();
        pin();
        expect(active().dataset.tabId).toBe('notebook');
        await expect(workbench.openFile('/a/notes/same.md')).rejects.toThrow('Pin write failed');
        expect(active().querySelector('[aria-pressed="true"]')).not.toBeNull();
        expect(workbench.getActiveFilePath()).toBeNull();
        await workbench.openFile('/a/notes/same.md');
        expect(active().dataset.tabId).toBe('notebook-a/notes/same.md');
        await workbench.openFile('/b/notes/same.md');
        expect(active().dataset.tabId).toBe('notebook');
        pin();
        await vi.waitFor(() => expect(active().dataset.tabId).toBe('notebook-b/notes/same.md'));
        await workbench.openFile('/third.md');
        await workbench.openFile('/fourth.md');
        expect(active().dataset.tabId).toBe('notebook');
        expect(main.querySelector('[data-tab-id][data-resource="/third.md"]')).not.toBeNull();
        expect(destroy).toHaveBeenCalledTimes(1);
        flush.mockRejectedValueOnce(new Error('Disk full'));
        await expect(workbench.openFile('/third.md')).rejects.toThrow('Disk full');
        await expect(workbench.openFile('/failure.md')).rejects.toThrow();
        expect(workbench.getActiveFilePath()).toBe('/fourth.md');
        expect(main.querySelector('.workbench-tabs__panel:not([hidden]) .session-editor-mount')?.textContent).toBe('fourth.md');
        await workbench.openFile('/a/notes/same.md');
        expect(active().dataset.tabId).toBe('notebook-a/notes/same.md');
        expect(factory).toHaveBeenCalledTimes(6);
    } finally { await workbench.destroy(); await manager.dispose(); }
});

it('protects unresolved workflow commands during default replacement and close-saved', async () => {
    const registry = new WorkbenchWindows(), host = document.createElement('main');
    let pending = true;
    const tabs = new WorkbenchTabs(host, {defaultWindow: {id: 'workbench', title: 'Workbench', placeholder: false},
        canEvict: tab => tab.id !== 'chains' || !pending, retention: tab => tab.id === 'room' ? 'conversation' : undefined,
        activate: async id => tabs.activate(id), dispose: vi.fn(), empty() {}, error: vi.fn()},
    undefined, {registry, id: 'chat', isActive: () => true, navigate: vi.fn()});
    try {
        const index = await tabs.open('chains', 'Workflows', false, true);
        await tabs.commitDefault(index, 'workflows');
        const room = await tabs.open('room', 'Room', false, true);
        await tabs.commitDefault(room, 'discussion');
        expect(tabs.get('chains')).toBe(index);
        await registry.closeSaved();
        expect(tabs.get('chains')).toBe(index);
        expect(tabs.get('room')).toBeUndefined();
        pending = false;
        await registry.closeSaved();
        expect(tabs.get('chains')).toBeUndefined();
    } finally {await tabs.destroy();}
});

it('evicts least recently accessed clean files and caps sessions and swarms independently of files', async () => {
    const host = document.createElement('main'), dispose = vi.fn(async () => {});
    const tabs = new WorkbenchTabs(host, {defaultWindow: {id: 'workbench', title: 'Workbench'},
        retention: tab => tab.defaultLabel ? 'file' : /^(session|room)/.test(tab.id) ? 'conversation' : undefined,
        activate: async id => tabs.activate(id), dispose, empty() {}, error: vi.fn()});
    async function file(id: string) {
        const tab = await tabs.open(id, id, true, true);
        await tabs.commitDefault(tab, id);
        return tab;
    }
    try {
        for (const id of ['a', 'b', 'c', 'd', 'pinned', 'edited']) {
            const tab = await tabs.open(id, id, true, true);
            if (id === 'pinned') tab.pinned = true;
            if (id === 'edited') tab.modifiedAt = tab.createdAt! + 1;
            await tabs.commitDefault(tab, id);
        }
        tabs.activate('a');
        await file('e');
        expect(tabs.get('b')).toBeUndefined();
        expect(tabs.values().map(tab => tab.id)).toEqual(['a', 'c', 'd', 'pinned', 'edited', 'e']);
        for (const id of ['session-draft', 'session-saved', 'session-pinned', 'session1', 'room1', 'session2', 'session3', 'room2', 'room3']) {
            if (id === 'room3') tabs.activate('room1');
            const tab = await tabs.open(id, id, false);
            if (id === 'session-draft') tab.dirty = true;
            if (id === 'session-saved') tabs.bind(tab, {canAutoClose: () => false, isDirty: () => false} as never);
            if (id === 'session-pinned') tab.pinned = true;
            await tabs.trimRecent(tab);
        }
        expect(tabs.get('session1')).toBeUndefined();
        expect(tabs.values().map(tab => tab.id)).toEqual([
            'a', 'c', 'd', 'pinned', 'edited', 'e', 'session-draft', 'session-saved', 'session-pinned', 'room1', 'session2', 'session3', 'room2', 'room3',
        ]);
    } finally {await tabs.destroy();}
});

it('offers retry on slow reads and removes the status when superseded', async () => {
    const {tabs, container} = tabsFixture(), abort = new AbortController(), retry = vi.fn();
    vi.useFakeTimers();
    try {
        tabs.showLoading(abort.signal, retry);
        const hint = container.querySelector('.workbench-tabs__loading')!;
        expect(hint.querySelector('button')).toBeNull();
        await vi.advanceTimersByTimeAsync(2000);
        hint.querySelector('button')!.click();
        expect(retry).toHaveBeenCalledOnce();
        abort.abort();
        expect(container.contains(hint)).toBe(false);
    } finally {vi.useRealTimers(); await tabs.destroy();}
});

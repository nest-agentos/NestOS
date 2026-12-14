// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {WorkbenchTabs} from '../src/workbench/tabs';
import {setupMobileWorkspaceView} from '../src/navigation/mobile-workspace-view';
import {WorkbenchWindows} from '../src/workbench/windows';
import {mountApplicationNavigation} from '../src/navigation/window-navigation';
import {t, getLogger} from '@nestos/common';

afterEach(() => {document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals();});
it('returns to the mobile list after closing all resources and ignores legacy empty slots', async () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), {matches: true}));
    HTMLDialogElement.prototype.showModal ??= function () {this.open = true;};
    HTMLDialogElement.prototype.close ??= function () {this.open = false;};
    const registry = new WorkbenchWindows(), layout = document.createElement('div');
    const host = document.createElement('main'), sidebar = document.createElement('aside');
    layout.append(sidebar, host); document.body.append(layout);
    const tabs = new WorkbenchTabs(host, {
        defaultWindow: {id: 'workbench', title: 'Workbench', placeholder: false},
        activate: async id => {tabs.activate(id);}, dispose: async () => {}, empty() {}, error: vi.fn(),
    }, [{id: 'workbench', title: 'Workbench', pinned: true}], {registry, id: 'chat', isActive: () => true, navigate: async () => {}});
    const stop = setupMobileWorkspaceView(layout, sidebar, host);
    try {
        sidebar.append(tabs.opened);
        expect(registry.items()).toHaveLength(0);
        await tabs.open('first', 'First', false); await tabs.open('second', 'Second', false);
        expect(layout.dataset.mobileView).toBe('detail');
        tabs.windowManagement.open?.(sidebar);
        expect(document.querySelector('dialog[open]')).not.toBeNull();
        registry.selectAll(true); await registry.closeSelected();
        expect(document.querySelector('dialog[open]')).toBeNull();
        expect(layout.dataset.mobileView).toBe('list');
        expect(registry.items()).toHaveLength(0); expect(tabs.snapshot()).toEqual([]);
        expect(tabs.opened.textContent).toContain(t('workbench.empty'));
        await tabs.open('third', 'Third', false);
        expect(registry.items().map(item => item.id)).toEqual(['third']);
        expect(layout.dataset.mobileView).toBe('detail');
    } finally {stop(); await tabs.destroy();}
});

function fixture() {
    const registry = new WorkbenchWindows(); let active = 'chat';
    const source = (id: string) => {
        const container = document.createElement('section'); document.body.append(container);
        const dispose = vi.fn(async () => {}), error = vi.fn();
        const navigate = vi.fn(async (target: string) => {active = id; tabs.activate(target); registry.changed();});
        const tabs = new WorkbenchTabs(container, {navigation: id, activate: async target => {tabs.activate(target);}, dispose, empty() {}, error},
            undefined, {registry, id, isActive: () => active === id, navigate});
        document.body.append(tabs.opened);
        return {container, tabs, navigate, dispose, error};
    };
    return {registry, chat: source('chat'), toolbox: source('toolbox')};
}
it('shares windows, selection and multi-term search while preserving independent IDs and editor DOM', async () => {
    const {registry, chat, toolbox} = fixture();
    const a = await chat.tabs.open('/same', 'Draft', false), b = await toolbox.tabs.open('/same', 'Connection', false);
    const input = document.createElement('textarea'); input.value = 'unsaved text'; a.panel.append(input);
    chat.tabs.location('/same', 'Project A'); toolbox.tabs.location('/same', 'Provider B');
    expect(chat.container.querySelectorAll('[role=tab]')).toHaveLength(2);
    expect(toolbox.tabs.opened.querySelectorAll('[data-opened-id]')).toHaveLength(2);
    registry.setQuery('toolbox Provider');
    expect([...chat.tabs.opened.querySelectorAll<HTMLElement>('[data-opened-id]')].filter(row => !row.hidden)).toHaveLength(1);
    chat.tabs.opened.querySelector<HTMLButtonElement>('[data-opened-id]:not([hidden]) .workbench-tabs__opened-label')!.click();
    await vi.waitFor(() => expect(toolbox.navigate).toHaveBeenCalledWith('/same'));
    expect(a.panel.querySelector('textarea')).toBe(input); expect(input.value).toBe('unsaved text'); expect(b.panel.isConnected).toBe(true);
    toolbox.tabs.pin('/same'); registry.selectAll(true); expect(registry.items().some(item => item.selected)).toBe(false);
    registry.setQuery(''); registry.selectAll(true);
    expect(registry.items().filter(item => item.selected).map(item => item.scope)).toEqual(['chat']);
    await registry.closeSelected(); expect(chat.tabs.get('/same')).toBeUndefined(); expect(toolbox.tabs.get('/same')).toBe(b);
    await chat.tabs.destroy(); await toolbox.tabs.destroy(); expect(registry.items()).toHaveLength(0);
});
it('maximizes the selected window from another workspace after activating it', async () => {
    const {chat, toolbox} = fixture();
    try {
        await chat.tabs.open('/draft', 'Draft', false);
        await toolbox.tabs.open('/settings', 'Settings', false);
        const fullscreen = chat.tabs.opened.querySelector<HTMLButtonElement>('[data-resource="/settings"] .workbench-tabs__opened-maximize')!;
        expect(fullscreen.previousElementSibling?.classList.contains('workbench-tabs__opened-pin')).toBe(true);
        toolbox.navigate.mockRejectedValueOnce(new Error('Unavailable'));
        fullscreen.click();
        await vi.waitFor(() => expect(toolbox.error).toHaveBeenCalledWith(expect.objectContaining({message: 'Unavailable'})));
        expect(toolbox.container.dataset.maximized).toBeUndefined();
        chat.tabs.opened.querySelector<HTMLButtonElement>('[data-resource="/settings"] .workbench-tabs__opened-maximize')!.click();
        await vi.waitFor(() => expect(toolbox.container.dataset.maximized).toBe('true'));
        expect(toolbox.navigate).toHaveBeenCalledWith('/settings');
        expect(chat.container.dataset.maximized).toBeUndefined();
    } finally { await chat.tabs.destroy(); await toolbox.tabs.destroy(); }
});
it('leaves full screen at mobile width and rejects reentry', async () => {
    const viewport = Object.assign(new EventTarget(), {matches: false});
    vi.stubGlobal('matchMedia', () => viewport);
    const {chat, toolbox} = fixture();
    try {
        await chat.tabs.open('/draft', 'Draft', false);
        const maximize = chat.container.querySelector<HTMLButtonElement>('.workbench-tabs__maximize')!;
        maximize.click();
        expect(chat.container.querySelector('[role="tablist"]')).toBeNull();
        viewport.matches = true;
        viewport.dispatchEvent(new Event('change'));
        expect(chat.container.dataset.maximized).toBeUndefined();
        expect(chat.container.querySelector('[role="tablist"]')).not.toBeNull();
        maximize.click();
        expect(chat.container.dataset.maximized).toBeUndefined();
    } finally { await chat.tabs.destroy(); await toolbox.tabs.destroy(); }
});
it('retains a failed window when closing selected windows across workspaces', async () => {
    const {registry, chat, toolbox} = fixture();
    const a = await chat.tabs.open('a', 'Draft', false); await toolbox.tabs.open('b', 'Configuration', false);
    chat.dispose.mockRejectedValueOnce(new Error('Storage unavailable'));
    registry.selectAll(true); await expect(registry.closeSelected()).rejects.toThrow('Storage unavailable');
    expect(chat.tabs.get('a')).toBe(a); expect(a.failed).toBe(true); expect(toolbox.tabs.get('b')).toBeUndefined();
    expect(chat.tabs.opened.querySelector('.workbench-tabs__opened-label')?.textContent).toContain('Draft');
    expect(chat.container.querySelector('.workbench-tabs__state')?.getAttribute('aria-label')).toBe(t('workbench.saveFailed'));
    await chat.tabs.destroy(); await toolbox.tabs.destroy();
});
it('navigates home and to the current parent without closing windows, and hides up on the root page', async () => {
    const layout = document.createElement('div'), sidebar = document.createElement('aside'), container = document.createElement('section');
    layout.className = 'mm-layout'; sidebar.className = 'mm-sidebar is-collapsed'; layout.dataset.mobileView = 'detail'; layout.append(sidebar, container); document.body.append(layout);
    const activate = vi.fn(async (id: string) => {tabs.activate(id);});
    const tabs = new WorkbenchTabs(container, {activate, dispose: async () => {}, empty() {}, error: vi.fn()});
    const header = document.createElement('div'); container.append(header);
    const release = tabs.mountWindowList(header);
    await tabs.open('/', 'Home', false); const file = await tabs.open('/notes/draft.md', 'Draft', false);
    const input = document.createElement('textarea'); input.value = 'unsaved'; file.panel.append(input);
    const up = header.querySelector<HTMLButtonElement>('[data-window-navigation=parent]')!;
    expect(up.hidden).toBe(false); up.click();
    await vi.waitFor(() => expect(activate).toHaveBeenCalledWith('/notes'));
    tabs.activate('/notes/draft.md'); tabs.rename('/notes/draft.md', '/moved/draft.md', 'Draft'); up.click();
    await vi.waitFor(() => expect(activate).toHaveBeenCalledWith('/moved'));
    tabs.activate('/moved/draft.md');
    expect(header.querySelector('[data-window-navigation=home]')).toBeNull();
    const home = tabs.opened.querySelector<HTMLButtonElement>('[data-window-navigation=home]')!;
    expect(home.parentElement?.nextElementSibling?.matches('input[type=search]')).toBe(true); home.click();
    await vi.waitFor(() => expect(layout.dataset.mobileView).toBe('list'));
    expect(sidebar.classList.contains('is-collapsed')).toBe(false); expect(activate).not.toHaveBeenCalledWith('/');
    expect(tabs.current).toBe(file); tabs.activate('/'); expect(up.hidden).toBe(true); expect(file.panel.querySelector('textarea')).toBe(input); expect(input.value).toBe('unsaved');
    expect(tabs.values()).toHaveLength(2);
    release(); expect(header.children).toHaveLength(0); await tabs.destroy();
});
it('reports a parent navigation failure with a specific diagnostic and keeps the current window', async () => {
    const container = document.createElement('section'); document.body.append(container);
    const error = vi.fn(); getLogger().clear();
    const parent = vi.fn(async () => {throw Object.assign(new Error('Directory unavailable'), {code: 'ENOENT'});});
    const tabs = new WorkbenchTabs(container, {activate: async () => {}, parent, canGoUp: () => true, dispose: async () => {}, empty() {}, error});
    const tab = await tabs.open('/private/file.md', 'File', false);
    const release = tabs.mountWindowList(container);
    container.querySelector<HTMLButtonElement>('[data-window-navigation=parent]')!.click();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.objectContaining({code: 'ENOENT'})));
    expect(tabs.current).toBe(tab);
    const logs = getLogger().query({modules: ['window-navigation']});
    expect(logs).toEqual(expect.arrayContaining([expect.objectContaining({data: expect.objectContaining({code: 'ENOENT', result: 'failure', operationId: expect.any(String)})})]));
    expect(JSON.stringify(logs)).not.toContain('/private');
    release(); await tabs.destroy();
});
it('keeps mobile program nav outside the window panel and releases it on desktop resize and close',async()=>{
    let narrow = true; const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', () => ({get matches(){return narrow;},addEventListener: (_: string, run: () => void) => listeners.add(run),removeEventListener: (_: string, run: () => void) => listeners.delete(run)}));
    HTMLDialogElement.prototype.showModal ??= function(){this.open=true;};
    HTMLDialogElement.prototype.close ??= function(){this.open=false;this.dispatchEvent(new Event('close'));};
    vi.spyOn(HTMLDialogElement.prototype,'showModal').mockImplementation(function(){this.open=true;});
    vi.spyOn(HTMLDialogElement.prototype,'close').mockImplementation(function(){this.open=false;this.dispatchEvent(new Event('close'));});
    const nav=document.createElement('nav');nav.className='app-sidebar';nav.innerHTML='<button class="app-nav-btn active" data-target="notes">Notes</button>';document.body.append(nav);
    const button=nav.querySelector<HTMLButtonElement>('button')!,navigate=vi.fn();
    button.addEventListener('click',event=>{event.stopPropagation();navigate();});
    const registry=new WorkbenchWindows(mountApplicationNavigation),container=document.createElement('section');document.body.append(container);
    const tabs=new WorkbenchTabs(container,{activate:async()=>{},dispose:async()=>{},empty(){},error:vi.fn()},undefined,
        {registry,id:'kanban',isActive:()=>true,navigate:async()=>{}});
    const current=await tabs.open('/board','Board',false),input=document.createElement('textarea');input.value='Draft';current.panel.append(input);
    const slot=document.createElement('div');container.append(slot);tabs.mountWindowList(slot);
    slot.querySelector<HTMLButtonElement>('.workbench-window-list')!.click();
    let dialog=document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
    expect(dialog.lastElementChild?.firstElementChild).toBe(nav);
    const panel = dialog.querySelector('.workbench-opened-sheet__panel')!;
    expect(panel.contains(tabs.opened)).toBe(true); expect(panel.contains(nav)).toBe(false);
    expect(panel.nextElementSibling).toBe(nav.parentElement);
    expect(tabs.opened.contains(nav)).toBe(false); expect(registry.items()).toHaveLength(1);
    narrow = false; listeners.forEach(run => run());
    expect(nav.parentElement).toBe(document.body); expect(dialog.querySelector('.app-sidebar')).toBeNull();
    expect(dialog.querySelector<HTMLElement>('footer')!.hidden).toBe(true);
    narrow = true; listeners.forEach(run => run()); expect(dialog.lastElementChild?.contains(nav)).toBe(true);
    registry.setQuery('no matching window');expect(dialog.querySelector('.app-nav-btn')).toBe(button);expect(button.classList.contains('active')).toBe(true);
    expect(document.querySelectorAll('.app-sidebar')).toHaveLength(1);expect(document.querySelector('[data-workspace-nav]')).toBeNull();
    button.click();expect(navigate).toHaveBeenCalledOnce();expect(nav.parentElement).toBe(document.body);expect(document.querySelector('.workbench-opened-sheet')).toBeNull();
    expect(current.panel.querySelector('textarea')).toBe(input);expect(input.value).toBe('Draft');
    slot.querySelector<HTMLButtonElement>('.workbench-window-list')!.click();dialog=document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
    expect(dialog.contains(nav)).toBe(true);await tabs.destroy();expect(nav.parentElement).toBe(document.body);expect(document.querySelectorAll('.app-sidebar')).toHaveLength(1);
});
it.each(['chat','kanban','notes','private','calendar','twin','toolbox','settings'])('uses the same sidebar navigation port for %s Home',async id=>{
    const registry=new WorkbenchWindows(),container=document.createElement('section');document.body.append(container);
    const showNavigation=vi.fn(async()=>{}),activate=vi.fn(async()=>{});
    const tabs=new WorkbenchTabs(container,{activate,dispose:async()=>{},empty(){},error:vi.fn()},undefined,
        {registry,id,isActive:()=>true,navigate:async()=>{},showNavigation});
    const current=await tabs.open('/kept','Draft',false);
    tabs.opened.querySelector<HTMLButtonElement>('[data-window-navigation=home]')!.click();
    await vi.waitFor(()=>expect(showNavigation).toHaveBeenCalledOnce());expect(activate).not.toHaveBeenCalled();
    expect(tabs.current).toBe(current);expect(tabs.values()).toHaveLength(1);await tabs.destroy();
});

it('keeps desktop program navigation in its original position when opening the window list', async () => {
    vi.stubGlobal('matchMedia', () => ({matches:false, addEventListener:vi.fn(),removeEventListener:vi.fn()}));
    HTMLDialogElement.prototype.showModal ??= function(){this.open=true;};
    HTMLDialogElement.prototype.close ??= function(){this.open=false;this.dispatchEvent(new Event('close'));};
    const nav=document.createElement('nav');nav.className='app-sidebar';document.body.append(nav);
    const registry=new WorkbenchWindows(mountApplicationNavigation),container=document.createElement('section');document.body.append(container);
    const tabs=new WorkbenchTabs(container,{activate:async()=>{},dispose:async()=>{},empty(){},error:vi.fn()},undefined,{registry,id:'notes',isActive:()=>true,navigate:async()=>{}});
    await tabs.open('/file','File',false);const slot=document.createElement('div');container.append(slot);tabs.mountWindowList(slot);
    slot.querySelector<HTMLButtonElement>('.workbench-window-list')!.click();
    const dialog=document.querySelector<HTMLDialogElement>('.workbench-opened-sheet')!;
    expect(dialog.querySelector('.app-sidebar')).toBeNull();expect(nav.parentElement).toBe(document.body);
    expect(dialog.querySelector<HTMLElement>('footer')!.hidden).toBe(true);
    await tabs.destroy();expect(nav.parentElement).toBe(document.body);
});

it('places pinned windows first and sorts each group by the selected timestamp', async () => {
    const {chat, toolbox} = fixture();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    await chat.tabs.open('first', 'First', false);
    now.mockReturnValue(2000);
    await toolbox.tabs.open('second', 'Second', false);
    now.mockReturnValue(3000);
    await chat.tabs.open('third', 'Third', false);
    chat.tabs.pin('first');
    const order = () => [...chat.tabs.opened.querySelectorAll<HTMLElement>('[data-opened-id]')].map(row => row.dataset.openedId);
    expect(order()).toEqual(['first', 'third', 'second']);
    now.mockReturnValue(4000);
    toolbox.tabs.activate('second');
    expect(order()).toEqual(['first', 'second', 'third']);
    const sort = (field: string) => {
        const select = chat.tabs.opened.querySelector('select')!;
        select.value = field;
        select.dispatchEvent(new Event('change'));
    };
    sort('createdAt');
    expect(order()).toEqual(['first', 'third', 'second']);
    toolbox.tabs.title('second', 'Renamed');
    sort('modifiedAt');
    expect(order()).toEqual(['first', 'second', 'third']);
    expect(chat.tabs.opened.querySelectorAll('[data-opened-id="second"] time[datetime]')).toHaveLength(3);
    await chat.tabs.destroy(); await toolbox.tabs.destroy();
});

it('keeps the pinned empty window when saving its first resource bookmark fails', async () => {
    const container = document.createElement('div');
    const set = vi.fn(async () => { throw Object.assign(new Error('Pin write failed'), {code: 'EIO'}); });
    const registry = new WorkbenchWindows(undefined, {list: async () => [], set, navigate: async () => {}});
    const tabs = new WorkbenchTabs(container, {
        defaultWindow: {id: 'notebook', title: 'Notebook'},
        activate: async id => { tabs.activate(id); }, dispose: async () => {}, empty: () => {}, error: () => {},
    }, [{id: 'notebook', title: 'Notebook', pinned: true}, {id: '/legacy.md', title: 'Legacy', pinned: true}],
    {registry, id: 'notes', isActive: () => true, navigate: async () => {}});
    try {
        const empty = tabs.current!;
        expect(empty.id).toBe('notebook');
        expect(empty.pinned).toBe(true);
        const candidate = await tabs.open('/docs/one.md', 'One', false, true);
        await expect(tabs.commitDefault(candidate, 'docs-one.md')).rejects.toThrow('Pin write failed');
        await tabs.discardCandidate(candidate, empty);
        expect(tabs.current).toBe(empty);
        expect(registry.items().map(item => [item.id, item.resource, item.pinned])).toEqual([
            ['notebook', 'notebook', true], ['/legacy.md', '/legacy.md', true],
        ]);
        expect(set).toHaveBeenCalledOnce();
        expect(tabs.snapshot().map(item => item.id)).toEqual(['notebook', '/legacy.md']);
    } finally { await tabs.destroy(); }
});

it('paginates after matching and closes all matching windows with one layout update', async () => {
    const registry = new WorkbenchWindows(), host = document.createElement('main');
    const changed = vi.fn(), activate = vi.fn(), dispose = vi.fn();
    const restored = Array.from({length: 105}, (_, i) => ({id: String(i), title: 'Report ' + i, pinned: i === 0}));
    const tabs = new WorkbenchTabs(host, {activate, dispose, empty() {}, error: vi.fn(), changed}, restored,
        {registry, id: 'chat', isActive: () => true, navigate: async () => {}});
    const list = tabs.opened;
    document.body.append(host, list);
    try {
        tabs.activate('2');
        expect(list.querySelectorAll('[data-opened-id]')).toHaveLength(100);
        const select = list.querySelector<HTMLSelectElement>('nav select')!;
        select.value = '2'; select.dispatchEvent(new Event('change'));
        expect(list.querySelectorAll('[data-opened-id]')).toHaveLength(5);
        registry.setQuery('Report 104');
        expect(list.querySelector('[data-opened-id]')?.getAttribute('data-resource')).toBe('104');
        registry.setQuery('report'); registry.selectAll(true);
        changed.mockClear();
        await registry.closeSelected();
        expect(dispose).toHaveBeenCalledTimes(104);
        expect(activate).toHaveBeenCalledExactlyOnceWith('0');
        expect(changed).toHaveBeenCalledOnce();
        expect(registry.items().map(item => item.id)).toEqual(['0']);
    } finally {await tabs.destroy();}
});

it('keeps unrelated DOM and publishes only the first dirty transition in an edit burst', async () => {
    const {chat, toolbox, registry} = fixture();
    try {
        const tab = await chat.tabs.open('a', 'A', false);
        await toolbox.tabs.open('b', 'B', false);
        const header = chat.container.querySelector('[data-resource="b"]');
        const row = chat.tabs.opened.querySelector('[data-resource="b"]');
        let edit!: () => void;
        chat.tabs.bind(tab, {on(name: string, run: () => void) {if (name === 'interactiveChange') edit = run; return () => {};}} as never);
        const changed = vi.spyOn(registry, 'changed');
        for (let i = 0; i < 1000; i++) edit();
        expect(changed).toHaveBeenCalledOnce();
        expect(tab.dirty).toBe(true);
        expect(chat.container.querySelector('[data-resource="b"]')).toBe(header);
        expect(chat.tabs.opened.querySelector('[data-resource="b"]')).toBe(row);
    } finally {await chat.tabs.destroy(); await toolbox.tabs.destroy();}
});

it('keeps newly dirty windows when an earlier disposal was pending', async () => {
    const {chat, toolbox, registry} = fixture();
    try {
        await chat.tabs.open('saved', 'Saved', false);
        const dirty = await chat.tabs.open('dirty', 'Dirty', false);
        chat.dispose.mockImplementationOnce(async () => {dirty.dirty = true;});
        await registry.closeSaved();
        expect(chat.dispose).toHaveBeenCalledOnce();
        expect(chat.tabs.current).toBe(dirty);
    } finally {await chat.tabs.destroy(); await toolbox.tabs.destroy();}
});

it('stops scheduling background descriptions when the window dialog closes', async () => {
    const host = document.createElement('main'), gate = Promise.withResolvers<void>();
    const describe = vi.fn(async () => {await gate.promise; return {location: 'location'};});
    const restored = Array.from({length: 25}, (_, i) => ({id: String(i), title: 'Session', pinned: false}));
    const tabs = new WorkbenchTabs(host, {activate: vi.fn(), dispose: vi.fn(), empty() {}, error: vi.fn(), describe}, restored);
    HTMLDialogElement.prototype.showModal ??= function () {this.open = true;};
    HTMLDialogElement.prototype.close ??= function () {this.open = false; this.dispatchEvent(new Event('close'));};
    try {
        tabs.windowManagement.open!(host);
        expect(describe).toHaveBeenCalledTimes(4);
        document.querySelector<HTMLDialogElement>('dialog[open]')!.close();
        gate.resolve();
        await vi.waitFor(() => expect(tabs.get('0')?.location).toBe('location'));
        expect(describe).toHaveBeenCalledTimes(4);
    } finally {await tabs.destroy();}
});

it('publishes completed closes during a slow save and flushes the last result before returning', async () => {
    const {chat, toolbox, registry} = fixture();
    const gate = Promise.withResolvers<void>();
    try {
        await chat.tabs.open('first', 'One', false);
        await chat.tabs.open('second', 'Two', false);
        chat.dispose.mockResolvedValueOnce(undefined).mockReturnValueOnce(gate.promise);
        const closing = registry.closeSaved();
        await vi.waitFor(() => expect(chat.container.querySelector('[data-resource="first"]')).toBeNull());
        expect(chat.container.querySelector('[data-resource="second"]')).not.toBeNull();
        gate.resolve(); await closing;
        expect(chat.container.querySelector('[data-resource="second"]')).toBeNull();
    } finally {gate.resolve(); await chat.tabs.destroy(); await toolbox.tabs.destroy();}
});

it('describes only intersecting rows and releases the observer on close', async () => {
    let notify!: (entries: {target: Element; isIntersecting: boolean}[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
        constructor(callback: typeof notify) {notify = callback;}
        observe() {}
        disconnect = disconnect;
    });
    HTMLDialogElement.prototype.showModal ??= function () {this.open = true;};
    HTMLDialogElement.prototype.close ??= function () {this.open = false; this.dispatchEvent(new Event('close'));};
    const describe = vi.fn(async () => ({location: '/path'}));
    const tabs = new WorkbenchTabs(document.createElement('main'), {activate: vi.fn(), dispose: vi.fn(), empty() {}, error: vi.fn(), describe},
        [{id: 'a', title: 'A', pinned: false}, {id: 'b', title: 'B', pinned: false}]);
    try {
        tabs.windowManagement.open!(document.body);
        expect(describe).not.toHaveBeenCalled();
        const target = tabs.opened.querySelector('[data-resource=b]')!;
        notify([{target, isIntersecting: true}]);
        notify([{target, isIntersecting: true}]);
        expect(describe).toHaveBeenCalledExactlyOnceWith(tabs.get('b'));
        disconnect.mockClear();
        tabs.opened.closest('dialog')!.close();
        await vi.waitFor(() => expect(disconnect).toHaveBeenCalled());
    } finally {await tabs.destroy();}
});

it('keeps one highlighted row across filtering and reopening the full list', async () => {
    const {registry, chat, toolbox} = fixture();
    try {
        await chat.tabs.open('a', 'Alpha', false);
        await toolbox.tabs.open('b', 'Beta', false);
        chat.tabs.windowManagement.open!(document.body);
        const dialog = chat.tabs.opened.closest('dialog')!;
        const down = () => dialog.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown'}));
        registry.setQuery('Alpha'); down();
        registry.setQuery('Beta'); down();
        registry.setQuery('');
        expect(dialog.querySelectorAll('.is-focused')).toHaveLength(1);
        expect(dialog.querySelector<HTMLElement>('.is-focused')?.dataset.resource).toBe('b');
    } finally {await chat.tabs.destroy(); await toolbox.tabs.destroy();}
});

it('windows a large strip while retaining drafts and merging status bursts', async () => {
    const registry = new WorkbenchWindows(), host = document.createElement('main');
    document.body.append(host);
    const restored = Array.from({length: 2000}, (_, i) => ({id: String(i), title: 'Report ' + i, pinned: false}));
    const tabs = new WorkbenchTabs(host, {activate: vi.fn(), dispose: vi.fn(), empty() {}, error: vi.fn()}, restored,
        {registry, id: 'chat', isActive: () => true, navigate: async () => {}});
    try {
        expect(host.querySelectorAll('[role=tab]').length).toBeLessThan(30);
        expect(tabs.snapshot()).toHaveLength(2000);
        tabs.activate('1999');
        const input = document.createElement('input');
        input.value = 'draft';
        tabs.current!.panel.append(input);
        expect(host.querySelector('[aria-selected=true]')?.getAttribute('aria-posinset')).toBe('2000');
        const changed = vi.spyOn(registry, 'changed');
        for (let i = 0; i < 1000; i++) tabs.setStatus('1999', String(i), 'Latest');
        await Promise.resolve();
        expect(changed).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-resource="1999"]')?.textContent).toContain('999');
        tabs.activate('0');
        expect(host.querySelector('[data-resource="1999"]')).toBeNull();
        tabs.activate('1999');
        expect(tabs.current!.panel.querySelector('input')).toBe(input);
        expect(input.value).toBe('draft');
    } finally {await tabs.destroy();}
});

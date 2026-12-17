import { initTestApp } from './helpers/application';
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NAVIGATION_EVENTS } from '@nestos/common';
import { OcrService, SettingsService, type ApplicationRuntime } from '@nestos/app-core';
import { bindApplicationBackend } from '@nestos/app-core/host';
import { themeService } from '../src/ThemeService';
import type { WorkspaceConfig } from '../src/types';
import type { EditorFactory } from '@nestos/ui-common-adapter';
import { fileContentFormat } from '../src/browser/file-format';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {UserEventService} from '../../../backend/app-core/src/events/service';

const kanbanSession = vi.hoisted(() => ({loop: vi.fn(), open: undefined as ((id: string) => Promise<void>) | undefined, destroy: vi.fn(async () => {})}));
const visibility = vi.hoisted(() => vi.fn());
const invalidateEvents = vi.hoisted(() => vi.fn());
const projectEditor = vi.hoisted(() => ({
    createLoop: undefined as import('../src/projects/SessionWorkbench').SessionWorkbenchOptions['createLoopFromSession'],
    factory: undefined as EditorFactory | undefined, configured: undefined as EditorFactory | undefined}));
const lifecycle = vi.hoisted(() => ({ start: vi.fn(async () => {}), open: vi.fn(async (_id: string) => {}),
    destroy: vi.fn(async () => {}), first: vi.fn<() => string | undefined>(), expand: vi.fn(), active: null as string | null, scope: '/', restoreScope: vi.fn(async (_scope: string) => {}), before: undefined as (() => void) | undefined, configure: vi.fn(), selection: undefined as ((id: string) => void) | undefined }));

vi.mock('../src/ThemeService', () => ({
    themeService: { init: vi.fn(async () => {}), destroy: vi.fn(), setMode: vi.fn(async () => {}) },
    ThemeMode: undefined,
}));

vi.mock('@nestos/mdx-adapter', () => ({
    defaultEditorFactory: vi.fn(async () => ({ destroy: vi.fn(async () => {}) })),
}));

vi.mock('@nestos/kernel-adapters', () => ({
    createSessionSkillControls: vi.fn(() => ({})),
}));

vi.mock('@nestos/app-settings', () => ({
    harnessSettingsSections: vi.fn(() => ({})),
    createSettingsNavigation: vi.fn(() => ({})),
    createSettingsFactory: vi.fn(() => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }))),
    SkillsEngine: class { dispose() {} },
}));

vi.mock('../src/core/Workbench', () => ({
    Workbench: class {
        constructor(config: any) { lifecycle.selection = config.onSessionChange; lifecycle.before = config.onBeforeNavigate; lifecycle.configure(config); }
        setVisible = visibility;
        expandNavigation = lifecycle.expand;
        invalidateFromEvents = invalidateEvents;
        suspendForRecovery = vi.fn();
        start = lifecycle.start;
        destroy = lifecycle.destroy;
        openFile = lifecycle.open;
        createAndOpenFile = vi.fn(async () => 'new-id');
        getActiveFilePath = () => lifecycle.active;
        firstSidebarResource = lifecycle.first;
        setNodeWaitingInput = vi.fn();
    },
}));

vi.mock('../src/projects/SessionWorkbench', () => ({
    SESSION_BROWSER_SCOPE: 'sessions-v2',
    SessionWorkbench: class {
        constructor(config: any) {
            lifecycle.selection = config.onSelect; lifecycle.before = config.onBeforeNavigate;
            projectEditor.createLoop = config.createLoopFromSession;
            projectEditor.factory = config.createFactory();
            projectEditor.configured = config.createFactory({configuration: {}});
        }
        getNavigationScope = () => lifecycle.scope;
        invalidateFromEvents = invalidateEvents;
        restoreNavigationScope = lifecycle.restoreScope;
        start = vi.fn(async () => {});
        destroy = vi.fn(async () => {});
        openResource = lifecycle.open;
        createResource = vi.fn(async () => 'new-id');
        getActiveResourceId = vi.fn(() => null);
        setWaitingInput = vi.fn();
    },
}));

vi.mock('../src/kanban/windows', () => ({KanbanWindowWorkbench: class {
    constructor(options: any) {kanbanSession.open = options.openSession; options.editor.textContent = 'Retained kanban';}
    start = vi.fn(async () => {}); destroy = kanbanSession.destroy;
    openLoopCreation = kanbanSession.loop; openDecisionCreation = vi.fn();
    openResource = vi.fn(async () => {}); getActiveResourceId = () => '/board/development';
}}));

import { initApp } from '../src/bootstrap';

const workspace: WorkspaceConfig = {
    elementId: 'settings-workspace',
    workspaceName: 'settings',
    slug: 'settings',
    type: 'settings',
    title: 'Settings',
    supportedFileTypes: [],
    syncEnabled: false,
};

function makeRuntime(): ApplicationRuntime {
    return {
        vfs: { openFileSystem: vi.fn(async () => ({ driver: { exists: async () => false, createFile: vi.fn(), getNode: async () => null, getChildren: async () => [] } })) },
        llmDriver: {},
        agentService: { getConnections: vi.fn(async () => []), getSystemPrompt: async () => null, saveSystemPrompt: vi.fn() },
        sessionRepository: {},
        flowEngine: { engine: {} },
        sessionFiles: {},
        directoryMounts: {},
        projects: {},
        kernel: { kernel: {}, sessions: {} },
        sessionManager: { onGlobalEvent: vi.fn(() => () => {}) },
        commandBus: {},
        runCatalog: {},
        dispose: vi.fn(async () => {}),
    } as unknown as ApplicationRuntime;
}

afterEach(() => {
    document.body.innerHTML = '';
    history.replaceState(null, '', '/');
    lifecycle.active = null; lifecycle.first.mockReset(); lifecycle.scope = '/'; lifecycle.restoreScope.mockReset().mockImplementation(async scope => {lifecycle.scope = scope;});
    lifecycle.expand.mockClear();
    vi.restoreAllMocks(); lifecycle.start.mockReset().mockResolvedValue(); lifecycle.open.mockReset().mockResolvedValue(); lifecycle.destroy.mockReset().mockResolvedValue();
});

describe('app-shell navigation listener cleanup', () => {
    it('does not handle navigation events after destroy()', async () => {
        const container = document.createElement('div');
        container.id = workspace.elementId;
        document.body.appendChild(container);

        const pushState = vi.spyOn(window.history, 'pushState');
        const handle = await initTestApp({
            services: makeRuntime(),
            workspaces: [workspace],
            ui: {
                createChatEditor: vi.fn(() => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }))),
                createAgentEditor: vi.fn(() => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }))),
                createFlowEditor: vi.fn(() => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }))),
                createSkillEditor: vi.fn(() => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }))),
                createFlowContextMenu: vi.fn(() => ({})),
                llmUiEditors: {},
            },
        });

        document.dispatchEvent(new CustomEvent(NAVIGATION_EVENTS.NAVIGATE, {
            detail: { target: workspace.slug, resourceId: 'first', action: 'open' },
        }));
        await vi.waitFor(() => expect(pushState).toHaveBeenCalledTimes(1));

        await handle.destroy();

        document.dispatchEvent(new CustomEvent(NAVIGATION_EVENTS.NAVIGATE, {
            detail: { target: workspace.slug, resourceId: 'second', action: 'open' },
        }));
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(pushState).toHaveBeenCalledTimes(1);
    });
});

it('notifies cached workspaces when nav visibility changes', async () => {
    visibility.mockClear();
    const other = { ...workspace, elementId: 'other-workspace', slug: 'other' };
    document.body.innerHTML = '<div id="settings-workspace"></div><div id="other-workspace"></div>';
    const factory = () => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }));
    const handle = await initTestApp({   services: makeRuntime(), workspaces: [workspace, other], defaultSlug: 'settings',
        ui: { createChatEditor: factory, createAgentEditor: factory, createFlowEditor: factory,
            createSkillEditor: factory, createFlowContextMenu: () => ({}), llmUiEditors: {} } as any });
    try {
        await handle.navigate('other');
        expect(visibility).toHaveBeenCalledWith(false);
        visibility.mockClear();
        await handle.navigate('settings');
        expect(visibility.mock.calls).toEqual([[true], [false]]);
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        visibility.mockClear(); document.dispatchEvent(new Event('visibilitychange'));
        expect(visibility.mock.calls).toEqual([[false], [false]]);
        hidden.mockReturnValue(false); visibility.mockClear(); document.dispatchEvent(new Event('visibilitychange'));
        expect(visibility.mock.calls).toEqual([[true], [false]]);
    } finally { await handle.destroy(); }
});

it('starts background services after a non-chat workspace is available', async () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callbacks.push(callback); return callbacks.length; });
    const runtime = makeRuntime();
    runtime.startBackground = vi.fn();
    document.body.innerHTML = '<div id="settings-workspace"></div>';
    const factory = () => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }));
    const handle = await initTestApp({   services: runtime, workspaces: [workspace], defaultSlug: 'settings',
        ui: { createChatEditor: factory, createAgentEditor: factory, createFlowEditor: factory,
            createSkillEditor: factory, createFlowContextMenu: () => ({}), llmUiEditors: {} } as any });
    try {
        expect(runtime.startBackground).not.toHaveBeenCalled();
        callbacks.forEach(callback => callback(0));
        expect(runtime.startBackground).toHaveBeenCalledOnce();
    } finally { await handle.destroy(); vi.unstubAllGlobals(); }
});

it('opens an ordinary workspace without OCR, settings, flow installation or inactive filesystems', async () => {
    const ocr = vi.spyOn(OcrService.prototype, 'readSettings').mockRejectedValue(new Error('OCR must remain lazy'));
    const settings = vi.spyOn(SettingsService.prototype, 'init').mockRejectedValue(new Error('Settings must remain lazy'));
    const runtime = makeRuntime();
    const active = { ...workspace, elementId: 'notes-workspace', slug: 'notes', workspaceName: 'notes', type: 'standard' as const };
    const inactive = { ...active, elementId: 'inactive-workspace', slug: 'inactive', workspaceName: 'emails' };
    document.body.innerHTML = '<div id="notes-workspace"></div><div id="inactive-workspace"></div>';
    const factory = vi.fn(() => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }))), install = vi.fn();
    vi.mocked(themeService.init).mockClear();
    const handle = await initTestApp({ services: runtime, workspaces: [active, workspace, inactive], defaultSlug: 'notes',
        ui: { createChatEditor: factory, createAgentEditor: factory, createFlowEditor: factory,
            createSkillEditor: factory, createFlowContextMenu: () => ({}), installFlowLibrary: install, llmUiEditors: {} } as any });
    try {
        expect(themeService.init).toHaveBeenCalledOnce(); expect(ocr).not.toHaveBeenCalled(); expect(settings).not.toHaveBeenCalled(); expect(install).not.toHaveBeenCalled();
        expect(new Set(vi.mocked(runtime.vfs.openFileSystem).mock.calls.map(([path]) => path))).toEqual(new Set(['/etc', '/home/admin/notes']));
    } finally { await handle.destroy(); }
});

const uiFactory = () => vi.fn(async () => ({ destroy: vi.fn(async () => {}) }));
const testUI = () => ({ createChatEditor: uiFactory, createAgentEditor: uiFactory, createFlowEditor: uiFactory,
    createSkillEditor: uiFactory, createFlowContextMenu: () => ({}), llmUiEditors: {} }) as any;
function navigationDOM(other = false) {
    document.body.innerHTML = `<aside class="app-sidebar"><div class="app-sidebar__brand">NestOS</div>
        <button class="app-nav-btn" data-target="settings-workspace"><span>Settings</span></button></aside>
        <main class="main-content-area"><div id="settings-workspace" class="workspace-view"></div>
        ${other ? '<div id="other-workspace" class="workspace-view"></div>' : ''}</main>`;
}

it('prepares deferred catalogs when the project workbench opens a local editor directly', async () => {
    navigationDOM();
    history.replaceState(null, '', '/#/workbench');
    const chat = {...workspace, type: 'chat' as const, slug: 'workbench'};
    const prepareCatalogs = vi.fn().mockRejectedValueOnce(new Error('Catalog request failed')).mockResolvedValue(undefined);
    const editor = uiFactory();
    const app = await initTestApp({services: makeRuntime(), workspaces: [chat], prepareCatalogs,
        ui: {...testUI(), createChatEditor: () => editor}});
    try {
        const panel = document.createElement('div');
        const open = () => projectEditor.factory!(panel, {target: {kind: 'session', sessionId: 's1'}});
        expect(prepareCatalogs).not.toHaveBeenCalled();
        await expect(open()).rejects.toThrow('Catalog request failed');
        expect(editor).not.toHaveBeenCalled();
        await open();
        expect(prepareCatalogs).toHaveBeenCalledTimes(2);
        expect(editor).toHaveBeenCalledOnce();
    } finally {await app.destroy();}
});

it('uses prepared targets with a configuration port and still loads catalogs when targets are absent', async () => {
    navigationDOM();
    history.replaceState(null, '', '/#/workbench');
    const chat = {...workspace, type: 'chat' as const, slug: 'workbench'};
    const prepareCatalogs = vi.fn(async () => {}), editor = uiFactory();
    const app = await initTestApp({services: makeRuntime(), workspaces: [chat], prepareCatalogs,
        ui: {...testUI(), createChatEditor: () => editor}});
    try {
        const panel = document.createElement('div');
        const target = {kind: 'session' as const, sessionId: 's1'};
        const initialData = {targets: {entries: []}};
        await projectEditor.configured!(panel, {target, initialData});
        expect(prepareCatalogs).not.toHaveBeenCalled();
        await projectEditor.configured!(panel, {target});
        await projectEditor.factory!(panel, {target, initialData});
        expect(prepareCatalogs).toHaveBeenCalledTimes(2);
        expect(editor).toHaveBeenCalledTimes(3);
    } finally {await app.destroy();}
});

it('starts at a lightweight page and loads a workspace only after choosing it', async () => {
    navigationDOM(); lifecycle.start.mockClear();
    document.querySelector('.app-nav-btn')?.insertAdjacentHTML('afterbegin', '<span aria-hidden="true"></span>');
    const runtime = makeRuntime(), ready = vi.fn();
    const app = await initTestApp({ services: runtime, workspaces: [workspace], startPage: true, onShellReady: ready, ui: testUI() });
    try {
        expect(ready).toHaveBeenCalledOnce(); expect(location.hash).toBe('#/start');
        expect(lifecycle.start).not.toHaveBeenCalled(); expect(lifecycle.open).not.toHaveBeenCalled();
        const choice = document.querySelector<HTMLButtonElement>('.app-start__choice')!;
        expect(choice.textContent).toBe('设置');
        choice.click();
        await vi.waitFor(() => expect(lifecycle.start).toHaveBeenCalledOnce());
        expect(location.hash).toBe('#/settings');
        HTMLDialogElement.prototype.showModal ??= function () {this.open = true;};
        HTMLDialogElement.prototype.close ??= function () {this.open = false; this.dispatchEvent(new Event('close'));};
        document.querySelector<HTMLButtonElement>('.app-sidebar__brand .assistant-launcher')!.click();
        expect(location.hash).toBe('#/settings');
        document.querySelector<HTMLButtonElement>('[data-assistant-action=home]')!.click();
        await vi.waitFor(() => expect(location.hash).toBe('#/start'));
        expect(document.querySelector('.app-start')?.classList.contains('active')).toBe(true);
    } finally { await app.destroy(); }
});

it('switches to the retained settings view from nav and the start page', async () => {
    navigationDOM();
    const ready = vi.fn();
    const app = await initTestApp({services: makeRuntime(), workspaces: [workspace], startPage: true, ui: testUI(), onEditorReady: ready});
    try {
        await app.navigate('settings', '/appearance');
        lifecycle.active = '/appearance';
        const layout = document.querySelector<HTMLElement>('#settings-workspace .mm-layout')!;
        layout.dataset.mobileView = 'list';
        await app.navigate('start');
        ready.mockClear();
        document.querySelector<HTMLButtonElement>('.app-nav-btn')!.click();
        await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
        expect(history.state).toMatchObject({resourceId: '/appearance', mobileView: 'list'});
        expect(document.querySelector('#settings-workspace .mm-layout')).toBe(layout);
        await app.navigate('start');
        ready.mockClear();
        document.querySelector<HTMLButtonElement>('.app-start__choice')!.click();
        await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
        expect(lifecycle.open.mock.calls).toEqual([['/appearance']]);
        await app.navigate('settings', '/language');
        expect(lifecycle.open).toHaveBeenLastCalledWith('/language');
    } finally {await app.destroy();}
});

it('releases the global banner before slow workspace startup and ignores obsolete resource navigation', async () => {
    navigationDOM(true); lifecycle.start.mockClear(); lifecycle.open.mockClear();
    let finish!: () => void;
    lifecycle.start.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const other = { ...workspace, elementId: 'other-workspace', slug: 'other' };
    history.replaceState(null, '', '#/settings/old-file');
    const ready = vi.fn();
    const starting = initTestApp({ services: makeRuntime(), workspaces: [workspace, other], onShellReady: ready, ui: testUI() });
    await vi.waitFor(() => expect(lifecycle.start).toHaveBeenCalledOnce());
    expect(ready).toHaveBeenCalledOnce();
    const obsoleteSelection = lifecycle.selection;
    document.dispatchEvent(new CustomEvent(NAVIGATION_EVENTS.NAVIGATE, { detail: { target: 'other' } }));
    obsoleteSelection?.('obsolete-file'); finish();
    const app = await starting;
    try {
        expect(location.hash).toBe('#/other');
        expect(document.querySelector('#other-workspace')?.classList.contains('active')).toBe(true);
        expect(lifecycle.open).not.toHaveBeenCalled();
    } finally { await app.destroy(); }
});

it('keeps a global event unread when its resource fails to open and allows retry', async () => {
    navigationDOM();
    HTMLDialogElement.prototype.showModal ??= function () {this.open = true;};
    HTMLDialogElement.prototype.close ??= function () {this.open = false; this.dispatchEvent(new Event('close'));};
    const runtime = makeRuntime(), {manager} = await createVFS({rootBackend: new MemoryBackend()});
    runtime.vfs = manager;
    runtime.sessionRepository.listSummaries = vi.fn(async () => [{id: 'event-session', title: 'Event session'}]) as never;
    runtime.kernel.kernel.listSessions = async function* () {yield {id: 'event-session', updatedAt: 1} as never;};
    runtime.kernel.kernel.sessionActivity = vi.fn(async () => ({pending: {}, counts: {}, latestExit: {status: 'failed', at: 1}})) as never;
    const app = await initTestApp({services: runtime, workspaces: [{...workspace, slug: 'chat'}], startPage: true, ui: testUI()});
    try {
        document.querySelector<HTMLButtonElement>('.assistant-launcher')!.click();
        await vi.waitFor(() => expect(document.querySelector('[data-assistant-event]')).not.toBeNull());
        lifecycle.open.mockRejectedValueOnce(new Error('Resource unavailable'));
        document.querySelector<HTMLButtonElement>('[data-assistant-event]')!.click();
        await vi.waitFor(() => expect(document.querySelector('.assistant-menu__error')!.textContent).not.toBe(''));
        await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-assistant-action=close]')!.disabled).toBe(false));
        expect(document.querySelector<HTMLDialogElement>('.assistant-menu')!.open).toBe(true);
        expect(document.querySelector('[data-assistant-count]')!.textContent).toBe('1');
        document.querySelector<HTMLButtonElement>('[data-assistant-event]')!.click();
        await vi.waitFor(() => expect(document.querySelector('[data-assistant-count]')!.textContent).toBe('0'));
        expect(lifecycle.open).toHaveBeenCalledWith('event-session');
    } finally {await app.destroy(); await manager.dispose();}
});
it('keeps a failed workspace local and releases it before retrying', async () => {
    navigationDOM(); lifecycle.start.mockClear(); lifecycle.destroy.mockClear();
    lifecycle.start.mockRejectedValueOnce(new Error('Temporary workspace failure'));
    const app = await initTestApp({ services: makeRuntime(), workspaces: [workspace], startPage: true, ui: testUI() });
    try {
        await app.navigate('settings');
        expect(document.querySelector('[role="alert"]')?.textContent).toContain('Temporary workspace failure');
        expect(lifecycle.destroy).toHaveBeenCalledOnce();
        document.querySelector<HTMLButtonElement>('.workspace-status button')!.click();
        await vi.waitFor(() => expect(lifecycle.start).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(document.querySelector('.workspace-status')).toBeNull());
        expect(document.querySelector('#settings-workspace')?.classList.contains('active')).toBe(true);
    } finally { await app.destroy(); }
});

it('reports a failed initial workspace during recovery so the recovery checkpoint can be retried', async () => {
    navigationDOM();
    history.replaceState(null, '', '/#/settings');
    const failure = new Error('Workspace module could not be loaded');
    lifecycle.start.mockRejectedValueOnce(failure);
    const options = {services: makeRuntime(), workspaces: [workspace], startPage: true,
        ui: testUI(), recovery: {workspaces: new Map()}};
    await expect(initTestApp(options)).rejects.toBe(failure);
    expect(lifecycle.destroy).toHaveBeenCalledOnce();
});

it('retries a failed skill filesystem request through the workspace retry button', async () => {
    navigationDOM(); lifecycle.start.mockClear();
    const runtime = makeRuntime(), backend = bindApplicationBackend(runtime);
    const files = await runtime.vfs.openFileSystem('/home/admin/skills');
    const skillsFiles = vi.spyOn(backend, 'skillsFiles').mockRejectedValueOnce(new Error('Temporary disconnect')).mockResolvedValue(files);
    const skills = { ...workspace, workspaceName: 'skills', slug: 'skills', type: 'skills' as const };
    const app = await initApp({ services: runtime, backend, workspaces: [skills], startPage: true, ui: testUI() });
    try {
        await app.navigate('skills');
        expect(document.querySelector('[role="alert"]')?.textContent).toContain('Temporary disconnect');
        expect(lifecycle.start).not.toHaveBeenCalled();
        document.querySelector<HTMLButtonElement>('.workspace-status button')!.click();
        await vi.waitFor(() => expect(lifecycle.start).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(document.querySelector('.workspace-status')).toBeNull());
        await app.navigate('start'); await app.navigate('skills');
        expect(skillsFiles).toHaveBeenCalledTimes(2);
    } finally { await app.destroy(); }
});

it('keeps host file formats independent from the standard editor', async () => {
    navigationDOM(); lifecycle.configure.mockClear();
    const runtime = makeRuntime(), fs = await runtime.vfs.openFileSystem('/home/admin');
    const fileTypes = [
        { id: 'json', extension: '.json', contentFormat: 'text' as const },
        { id: 'log', extension: '.log' },
        { id: 'custom', extension: '.CUSTOM', contentFormat: 'markdown' as const },
        { id: 'markdown', extension: '.md', contentFormat: 'text' as const },
    ].map(type => ({ label: type.id, defaultFileName: 'new' + type.extension, defaultContent: '', editorType: 'standard' as const, ...type }));
    const active = { ...workspace, type: 'standard' as const, supportedFileTypes: fileTypes.map(type => type.id), files: { fs, cwd: '/' } };
    const app = await initTestApp({ services: runtime, workspaces: [active], fileTypes, ui: testUI() });
    try {
        const types = lifecycle.configure.mock.calls[0][0].fileTypes;
        expect(fileContentFormat('/config.json', types)).toMatchObject({ contentFormat: 'text' });
        expect(fileContentFormat('/error.log', types)).toMatchObject({ contentFormat: 'text' });
        expect(fileContentFormat('/note.custom', types)).toMatchObject({ contentFormat: 'markdown' });
        expect(fileContentFormat('/plain.md', types)).toMatchObject({ contentFormat: 'text' });
        expect(fileContentFormat('/note.custom')).toMatchObject({ contentFormat: 'text' });
    } finally { await app.destroy(); }
});

it('honors an explicit resource link even when the start page is enabled', async () => {
    navigationDOM(); lifecycle.open.mockClear();
    history.replaceState(null, '', '#/settings/explicit-file');
    const app = await initTestApp({ services: makeRuntime(), workspaces: [workspace], startPage: true, ui: testUI() });
    try { expect(lifecycle.open).toHaveBeenCalledWith('explicit-file'); }
    finally { await app.destroy(); }
});

it('shares a pending workspace load and opens only the latest requested resource', async () => {
    navigationDOM(); lifecycle.start.mockClear(); lifecycle.open.mockClear();
    let finish!: () => void;
    lifecycle.start.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    history.replaceState(null, '', '#/settings/old-file');
    const starting = initTestApp({ services: makeRuntime(), workspaces: [workspace], ui: testUI() });
    await vi.waitFor(() => expect(lifecycle.start).toHaveBeenCalledOnce());
    document.dispatchEvent(new CustomEvent(NAVIGATION_EVENTS.NAVIGATE, { detail: { target: 'settings', resourceId: 'new-file' } }));
    finish();
    const app = await starting;
    try {
        await vi.waitFor(() => expect(lifecycle.open).toHaveBeenCalledOnce());
        expect(lifecycle.start).toHaveBeenCalledOnce(); expect(lifecycle.open).toHaveBeenCalledWith('new-file');
        expect(location.hash).toBe('#/settings/new-file');
    } finally { await app.destroy(); }
});

it('records resource selections and replays Back without pushing another page', async () => {
    navigationDOM();
    const app = await initTestApp({services: makeRuntime(), workspaces: [workspace], ui: testUI()});
    try {
        await app.navigate('settings', 'one');
        lifecycle.selection?.('two'); expect(history.state.resourceId).toBe('two');
        const push = vi.spyOn(history, 'pushState');
        lifecycle.open.mockImplementation(async (id: string) => {lifecycle.selection?.(id);});
        history.back(); await vi.waitFor(() => expect(location.hash).toBe('#/settings/one'));
        await vi.waitFor(() => expect(lifecycle.open).toHaveBeenLastCalledWith('one'));
        expect(push).not.toHaveBeenCalled(); expect(history.state.resourceId).toBe('one');
    } finally {await app.destroy();}
});

it('releases replay mode after the newest Back navigation even when an older page is still pending', async () => {
    navigationDOM(); const app = await initTestApp({services: makeRuntime(), workspaces: [workspace], ui: testUI()});
    let finish!: () => void;
    const slow = new Promise<void>(resolve => {finish = resolve;});
    lifecycle.open.mockImplementation(async (id: string) => {if (id === 'slow') await slow; else lifecycle.selection?.(id);});
    const replay = (id: string) => {
        const state = {workspaceId: workspace.elementId, resourceId: id, nestosPage: 1};
        history.replaceState(state, '', '#/settings/' + id); window.dispatchEvent(new PopStateEvent('popstate', {state}));
    };
    try {
        replay('slow'); await vi.waitFor(() => expect(lifecycle.open).toHaveBeenCalledWith('slow'));
        replay('fast'); await vi.waitFor(() => expect(lifecycle.open).toHaveBeenLastCalledWith('fast'));
        await new Promise(resolve => setTimeout(resolve, 0));
        const push = vi.spyOn(history, 'pushState'); lifecycle.selection?.('user-selected');
        expect(push).toHaveBeenCalledOnce(); expect(history.state.resourceId).toBe('user-selected');
    } finally {finish(); await app.destroy();}
});

it('opens the mobile workbench list from the app navigation without opening the root directory', async () => {
    navigationDOM();
    history.replaceState(null, '', '/#/workbench');
    vi.stubGlobal('matchMedia', vi.fn(() => ({matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()})));
    const app = await initTestApp({services: makeRuntime(), workspaces: [{...workspace, type: 'chat', slug: 'workbench'}], ui: testUI()});
    try {
        const layout = document.querySelector<HTMLElement>('.mm-layout')!;
        layout.dataset.mobileView = 'detail';
        document.querySelector<HTMLButtonElement>('.app-nav-btn')!.click();
        await vi.waitFor(() => expect(layout.dataset.mobileView).toBe('list'));
        expect(lifecycle.open).not.toHaveBeenCalled();
        expect(history.state.mobileView).toBe('list');
    } finally {await app.destroy(); vi.unstubAllGlobals();}
});

it('shows the mobile sidebar immediately without reopening its retained resource during Back', async () => {
    navigationDOM();
    vi.stubGlobal('matchMedia', vi.fn(() => ({matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()})));
    const app = await initTestApp({services: makeRuntime(), workspaces: [{...workspace, type: 'chat', workspaceName: 'chat', slug: 'chat'}], ui: testUI()});
    const layout = document.querySelector<HTMLElement>('.mm-layout')!;
    try {
        layout.dataset.mobileView = 'detail';
        const state = {workspaceId: workspace.elementId, mobileView: 'list', resourceId: 'prior', navigationScope: '/folder', nestosPage: 1};
        history.replaceState(state, '', '#/chat/prior');
        window.dispatchEvent(new PopStateEvent('popstate', {state}));
        expect(layout.dataset.mobileView).toBe('list');
        await vi.waitFor(() => expect(lifecycle.restoreScope).toHaveBeenCalledWith('/folder'));
        expect(lifecycle.open).not.toHaveBeenCalled();
        expect(layout.dataset.mobileView).toBe('list');
    } finally {await app.destroy(); vi.unstubAllGlobals();}
});

it('returns from a directly opened file to the original sidebar scope and forwards back to the file', async () => {
    lifecycle.restoreScope.mockImplementation(async scope => {lifecycle.scope = scope;});
    navigationDOM();
    const app = await initTestApp({services: makeRuntime(), workspaces: [{...workspace, type: 'chat', workspaceName: 'chat', slug: 'chat'}], ui: testUI()});
    const layout = document.querySelector<HTMLElement>('.mm-layout')!;
    try {
        layout.dataset.mobileView = 'list'; lifecycle.scope = '/';
        lifecycle.before?.();
        layout.dataset.mobileView = 'detail'; lifecycle.scope = '/folder:file-project';
        lifecycle.selection?.('direct-file');
        expect(history.state.mobileView).toBe('detail');
        history.back();
        await vi.waitFor(() => expect(lifecycle.restoreScope).toHaveBeenCalledWith('/'));
        expect(layout.dataset.mobileView).toBe('list'); expect(lifecycle.scope).toBe('/');
        expect(lifecycle.open).not.toHaveBeenCalled(); expect(location.hash).toBe('#/chat');
        history.forward();
        await vi.waitFor(() => expect(lifecycle.open).toHaveBeenCalledWith('direct-file'));
        await vi.waitFor(() => expect(layout.dataset.mobileView).toBe('detail'));
    } finally {await app.destroy();}
});

it('wires durable event replay and focus catch-up without reopening resources, and releases it on recovery', async () => {
    navigationDOM(); invalidateEvents.mockClear();
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const events = await UserEventService.open(await manager.openFileSystem('/'));
    const runtime = makeRuntime(); runtime.events = events;
    vi.spyOn(events, 'onChange').mockImplementation(() => () => {});
    lifecycle.start.mockImplementationOnce(async () => {await events.journal.append('opening', {type: 'node:created'});});
    const app = await initTestApp({services: runtime, workspaces: [workspace], ui: testUI()});
    try {
        expect(invalidateEvents).toHaveBeenCalledOnce();
        expect(lifecycle.open).not.toHaveBeenCalled();
        await events.journal.append('missed', {type: 'node:deleted'});
        window.dispatchEvent(new Event('focus'));
        await vi.waitFor(() => expect(invalidateEvents).toHaveBeenCalledTimes(2));
        await events.journal.append('irrelevant', {type: 'task.failed'});
        window.dispatchEvent(new Event('online'));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(invalidateEvents).toHaveBeenCalledTimes(2);
        app.suspendForRecovery();
        await events.journal.append('after-suspend', {type: 'node:created'});
        window.dispatchEvent(new Event('focus'));
        expect(invalidateEvents).toHaveBeenCalledTimes(2);
    } finally {await app.destroy(); events.journal.close(); await manager.dispose();}
});

it('prefetches presentation documents while the event baseline is pending, before loading workspace data', async () => {
    navigationDOM(); lifecycle.start.mockClear();
    const {manager} = await createVFS({rootBackend:new MemoryBackend()});
    const events = await UserEventService.open(await manager.openFileSystem('/'));
    const runtime = makeRuntime(); runtime.events = events;
    let release!: () => void; const gate = new Promise<void>(resolve => {release = resolve;});
    const original = events.eventBaseline.bind(events);
    vi.spyOn(events, 'eventBaseline').mockImplementation(async () => {await gate; return original();});
    const backend = bindApplicationBackend(runtime), documents = vi.spyOn(backend, 'readUiDocuments').mockResolvedValue({});
    const opening = initApp({services:runtime,backend,workspaces:[workspace],ui:testUI()});
    try {
        await vi.waitFor(() => expect(documents).toHaveBeenCalledWith(['theme','locale','nestos_assistant_menu_v1','reading-background']));
        expect(lifecycle.start).not.toHaveBeenCalled();
    } finally {release(); const app = await opening; await app.destroy(); events.journal.close(); await manager.dispose();}
});

it('ignores intermediate selection notifications while replaying the previous page',async()=>{
    navigationDOM();const app=await initTestApp({services:makeRuntime(),workspaces:[workspace],ui:testUI()});
    try {
        await app.navigate('settings','one');await app.navigate('settings','two');
        lifecycle.open.mockImplementation(async id=>{lifecycle.selection?.('intermediate');await Promise.resolve();lifecycle.selection?.(id);});
        const replace=vi.spyOn(history,'replaceState'),push=vi.spyOn(history,'pushState');
        history.back();await vi.waitFor(()=>expect(lifecycle.open).toHaveBeenLastCalledWith('one'));
        expect(location.hash).toBe('#/settings/one');expect(history.state.resourceId).toBe('one');
        expect(push).not.toHaveBeenCalled();expect(replace).not.toHaveBeenCalled();
        history.forward();await vi.waitFor(()=>expect(lifecycle.open).toHaveBeenLastCalledWith('two'));
        expect(location.hash).toBe('#/settings/two');expect(history.state.resourceId).toBe('two');
    }finally{await app.destroy();}
});
it('keeps an explicit navigation target when retained UI emits an obsolete selection during mounting',async()=>{
    navigationDOM();const app=await initTestApp({services:makeRuntime(),workspaces:[workspace],ui:testUI()});
    try {
        await app.navigate('settings','previous');
        lifecycle.open.mockImplementation(async()=>{lifecycle.selection?.('obsolete');});
        await app.navigate('settings','requested');
        expect(location.hash).toBe('#/settings/requested');expect(history.state.resourceId).toBe('requested');
    }finally{await app.destroy();}
});

it('ends obsolete replay mode when a new explicit navigation supersedes a pending Back',async()=>{
    navigationDOM();const app=await initTestApp({services:makeRuntime(),workspaces:[workspace],ui:testUI()});
    let finish!:()=>void;const slow=new Promise<void>(resolve=>{finish=resolve;});
    lifecycle.open.mockImplementation(async id=>{if(id==='slow-back')await slow;});
    try {
        const state={workspaceId:workspace.elementId,resourceId:'slow-back',nestosPage:1};
        history.replaceState(state,'','#/settings/slow-back');window.dispatchEvent(new PopStateEvent('popstate',{state}));
        await vi.waitFor(()=>expect(lifecycle.open).toHaveBeenCalledWith('slow-back'));
        await app.navigate('settings','new-page');const push=vi.spyOn(history,'pushState');
        lifecycle.selection?.('user-selected');expect(push).toHaveBeenCalledOnce();expect(history.state.resourceId).toBe('user-selected');
    }finally{finish();await app.destroy();}
});

it('records the actual list presentation after navigating to a category with a resource URL',async()=>{
    navigationDOM();const app=await initTestApp({services:makeRuntime(),workspaces:[workspace],ui:testUI()});
    const layout=document.querySelector<HTMLElement>('.mm-layout')!;
    try {
        lifecycle.open.mockImplementation(async()=>{layout.dataset.mobileView='list';});
        await app.navigate('settings','category');
        expect(history.state).toMatchObject({resourceId:'category',mobileView:'list'});
    }finally{await app.destroy();}
});
it('routes window Home to the module sidebar and records a returnable list page without opening a root window', async () => {
    navigationDOM(); const app = await initTestApp({services: makeRuntime(), workspaces: [workspace], ui: testUI()});
    const layout = document.querySelector<HTMLElement>('.mm-layout')!, sidebar = layout.querySelector<HTMLElement>('.mm-sidebar')!;
    try {
        await app.navigate('settings', 'kept-file'); layout.dataset.mobileView = 'detail'; sidebar.classList.add('is-collapsed');
        const opened = lifecycle.open.mock.calls.length, windows = lifecycle.configure.mock.calls.at(-1)![0].windows;
        await windows.showNavigation();
        expect(lifecycle.open).toHaveBeenCalledTimes(opened); expect(lifecycle.expand).toHaveBeenCalledOnce();
        expect(layout.dataset.mobileView).toBe('list'); expect(sidebar.classList.contains('is-collapsed')).toBe(false);
        expect(location.hash).toBe('#/settings'); expect(history.state).toMatchObject({resourceId: null, mobileView: 'list'});
        history.back(); await vi.waitFor(() => expect(history.state).toMatchObject({resourceId: 'kept-file', mobileView: 'detail'}));
        await vi.waitFor(() => expect(layout.dataset.mobileView).toBe('detail'));
    } finally {await app.destroy();}
});

it('loads the configured Kanban destination before handing off a session to its loop dialog', async () => {
    navigationDOM(true);
    history.replaceState(null, '', '/#/workbench');
    const chat = {...workspace, workspaceName: 'chat', slug: 'workbench', type: 'chat' as const};
    const kanban = {...workspace, elementId: 'other-workspace', workspaceName: 'kanban', slug: 'kanban', type: 'kanban' as const};
    const services = Object.assign(makeRuntime(), {kanban: {startRecordConversation: vi.fn()}});
    const app = await initTestApp({services, workspaces: [chat, kanban], ui: testUI()});
    try {
        const source = {projectId: 'p', profileId: 'profile', sessionId: 's'};
        expect(kanbanSession.loop).not.toHaveBeenCalled();
        await projectEditor.createLoop!(source);
        expect(kanbanSession.loop).toHaveBeenCalledExactlyOnceWith(source);
        expect(services.kanban.startRecordConversation).not.toHaveBeenCalled();
    } finally {await app.destroy();}
});

it('opens a Kanban Session in a new NestOS tab and retains the source workspace', async () => {
    navigationDOM(); kanbanSession.destroy.mockClear();
    const chatHost = document.createElement('div'); chatHost.id = 'chat-workspace'; document.body.append(chatHost);
    const kanban = {...workspace, workspaceName: 'kanban', slug: 'kanban', type: 'kanban' as const};
    const chat = {...workspace, elementId: 'chat-workspace', workspaceName: 'chat', slug: 'workbench', type: 'chat' as const};
    const app = await initTestApp({services: makeRuntime(), workspaces: [kanban, chat], ui: testUI()});
    try {
        expect(kanbanSession.open).toBeTypeOf('function');
        await kanbanSession.open!('/folder:x1/@harness/codex/native');
        expect(lifecycle.open).toHaveBeenCalledWith('/folder:x1/@harness/codex/native', {
            newTab: true, navigation: {source: 'kanban-link', operationId: expect.any(String)},
        });
        expect(document.getElementById(workspace.elementId)?.textContent).toContain('Retained kanban');
        expect(kanbanSession.destroy).not.toHaveBeenCalled();
    } finally {await app.destroy();}
});


it.each([
    {label: 'a bare route', hash: '#/settings', active: null, mobile: false, open: '/first.md'},
    {label: 'a resource route', hash: '#/settings/%2Fsecond.md', active: null, mobile: false, open: '/second.md'},
    {label: 'a retained view', hash: '#/settings', active: '/retained.md', mobile: false, open: undefined},
    {label: 'an explicit mobile list', hash: '#/settings', active: null, mobile: true, list: true, open: undefined},
    {label: 'a fresh mobile route', hash: '#/settings', active: null, mobile: true, open: undefined},
    {label: 'a mobile route with an internal overview', hash: '#/settings', active: '/overview', mobile: true, open: undefined},
    {label: 'a mobile deep link', hash: '#/settings/%2Fsecond.md', active: null, mobile: true, open: '/second.md'},
])('selects a default only when starting with $label', async ({hash, active, mobile, list, open}) => {
    document.body.innerHTML = '<div id="settings-workspace"></div>';
    history.replaceState(list ? {workspaceId: workspace.elementId, mobileView: 'list', nestosPage: 0} : null, '', hash);
    vi.stubGlobal('matchMedia', vi.fn(() => ({matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn()})));
    lifecycle.active = active;
    lifecycle.first.mockReturnValue('/first.md');
    lifecycle.open.mockImplementation(async id => {lifecycle.active = id;});
    const push = vi.spyOn(history, 'pushState');
    const app = await initTestApp({services: makeRuntime(), workspaces: [workspace], ui: testUI()});
    try {
        expect(lifecycle.open.mock.calls).toEqual(open ? [[open]] : []);
        expect(lifecycle.first.mock.calls).toHaveLength(hash === '#/settings' && !active && !mobile ? 1 : 0);
        expect(push).not.toHaveBeenCalled();
        expect(history.state.resourceId).toBe(mobile && !open ? null : open ?? active);
        if (mobile && !open) {
            expect(history.state.mobileView).toBe('list');
            expect(document.querySelector<HTMLElement>('.mm-layout')?.dataset.mobileView).toBe('list');
        }
    } finally {await app.destroy(); vi.unstubAllGlobals();}
});

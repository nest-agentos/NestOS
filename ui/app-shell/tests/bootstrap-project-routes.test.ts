import {projectDreamResource, workbenchHash, workbenchSessionProject} from '@nestos/app-contracts/routing';
import { initTestApp } from './helpers/application';
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryMountService, SessionFilesService, ProjectService, folderBrowserPath, type ApplicationRuntime } from '@nestos/app-core';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { SessionRepository } from '@nestos/llm-session';
import { defaultEditorFactory } from '@nestos/mdx-adapter';
import type { WorkspaceConfig } from '../src/types';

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
    SkillsEngine: class { async dispose() {} },
}));


import { initApp } from '../src/bootstrap';
import { parseWorkspaceHash } from '../src/navigation/workspace-route';

const workspace: WorkspaceConfig = { elementId: 'llm-workspace', workspaceName: 'chats', slug: 'chat', type: 'chat', title: 'Chat' };
const documentName = '新译林9A Unit 3 重点短语句子背诵版.prj';

async function fixture() {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    files.registerSource('admin-home', await manager.openFileSystem('/home/admin'));
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    await root.driver.createFile({ parentPath: '/home/admin/projects', name: documentName, content: 'original study notes' });
    const runtime = { vfs: manager, llmDriver: {}, agentService: { getConnections: async () => [], getSystemPrompt: async () => null, saveSystemPrompt: vi.fn() },
        sessionRepository: repository, sessionFiles: files, directoryMounts: mounts, projects,
        flowEngine: { engine: {} }, kernel: { kernel: { onChanged: () => () => {}, async *listSessions() {} }, sessions: {} },
        sessionManager: { onGlobalEvent: () => () => {} }, commandBus: {} } as unknown as ApplicationRuntime;
    const ui = { createChatEditor: () => defaultEditorFactory, createAgentEditor: () => defaultEditorFactory,
        createFlowEditor: () => defaultEditorFactory, createSkillEditor: () => defaultEditorFactory,
        createFlowContextMenu: () => ({}), llmUiEditors: {} };
    return { root, projects, repository, async start(overrides: Record<string, unknown> = {}) {
        document.body.innerHTML = '<div id="llm-workspace" class="workspace-view"></div>';
        return initTestApp({   services: runtime, workspaces: [workspace], defaultSlug: 'chat', routeAliases: { projects: 'llm-workspace' }, ui: ui as any, ...overrides });
    }, async dispose() { await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); } };
}

beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
});
afterEach(() => { document.body.replaceChildren(); delete document.body.dataset.appStarting; history.replaceState(null, '', '/'); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('saved project routes at bootstrap', () => {
    it.each([false, true])('opens a project file and shows its readable URL (legacy=%s)', async legacy => {
        const f = await fixture(), project = (await f.projects.current())!;
        await f.root.driver.createFile({parentPath: project.project.directory, name: documentName, content: 'original study notes'});
        const resource = folderBrowserPath(project.path) + '/@files/' + documentName;
        const address = `#/workbench/${encodeURIComponent(project.path.slice(1))}/vfs/${encodeURIComponent(documentName)}`;
        history.replaceState(null, '', legacy ? '#/workbench/' + encodeURIComponent(resource) : address);
        const historyLength = history.length;
        const app = await f.start({workspaces: [{...workspace, slug: 'workbench'}], defaultSlug: 'workbench'});
        try {
            expect(defaultEditorFactory).toHaveBeenCalledOnce();
            expect(location.hash).toBe(address);
            expect(history.length).toBe(historyLength);
        } finally {await app.destroy(); await f.dispose();}
    });

    it('keeps the workbench running when a saved file refers only to a stale project cache', async () => {
        const f = await fixture();
        await f.repository.createFolder('/Legacy parent', { id: 'legacy-parent', directory: '/home/admin' });
        const route = folderBrowserPath('/Legacy parent') + '/@files/' + documentName;
        history.replaceState(null, '', '#/chat/' + encodeURIComponent(route));
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let app;
        try {
            app = await f.start();
            expect(document.body.textContent).toContain('此地址无效或内容已不存在');
            expect(document.querySelector('.project-workbench__tree')).not.toBeNull();
            expect(defaultEditorFactory).not.toHaveBeenCalled();
            expect(warning).not.toHaveBeenCalled();
            expect(await f.root.driver.readContent('/home/admin/projects/' + documentName, { encoding: 'utf-8' })).toBe('original study notes');
        } finally { await app?.destroy(); await f.dispose(); warning.mockRestore(); }
    });
    it('reports an overlapping legacy .prj root without failing startup or copying its data', async () => {
        const f = await fixture();
        history.replaceState(null, '', '#/projects/' + encodeURIComponent('/' + documentName));
        let app;
        try {
            app = await f.start();
            expect(document.querySelector('[data-project-route-error]')?.textContent).toContain('重叠');
            expect(defaultEditorFactory).not.toHaveBeenCalled();
            expect((await f.projects.list()).filter(p => p.project.directory === '/home/admin/projects')).toHaveLength(0);
            expect(await f.root.driver.readContent('/home/admin/projects/' + documentName, { encoding: 'utf-8' })).toBe('original study notes');
        } finally { await app?.destroy(); await f.dispose(); }
    });
    it.each(['#/chat/%2Fbad.prj', '#/chat/missing-session', '#/chat/%ZZ'])('keeps the app usable for %s', async hash => {
        const f = await fixture(); history.replaceState(null, '', hash);
        let app;
        try {
            app = await f.start();
            expect(location.hash).toBe('#/chat');
            expect(document.body.textContent).toContain('此地址无效或内容已不存在');
            await vi.waitFor(() => expect(document.querySelector('.mm-sidebar .vfs-scope-selector option[value="@new-project"]')).not.toBeNull());
        } finally { await app?.destroy(); await f.dispose(); }
    });
    it('reports the workspace shell before the editor so a host can reveal nav, sidebar, then content', async () => {
        const f = await fixture();
        const order: string[] = [];
        let editor: HTMLElement | undefined;
        const app = await f.start({
            onWorkspaceReady: (parts: { editor: HTMLElement }) => { order.push('workspace'); editor = parts.editor; },
            onEditorReady: () => order.push('editor'),
        });
        try {
            expect(order[0]).toBe('workspace');
            expect(order).toContain('editor');
            // The reported editor area already sits next to the rendered Session sidebar.
            expect(editor?.classList.contains('mm-editor-area')).toBe(true);
            expect(editor?.previousElementSibling?.classList.contains('mm-sidebar')).toBe(true);
        } finally { await app.destroy(); await f.dispose(); }
    });

    it('opens a deep-linked document before loading the desktop sidebar', async () => {
        const f = await fixture();
        const project = (await f.projects.current())!;
        await f.root.driver.createFile({ parentPath: project.project.directory, name: documentName, content: 'original study notes' });
        history.replaceState(null, '', '#/chat/' + encodeURIComponent(folderBrowserPath(project.path) + '/@files/' + documentName));
        const phases: string[] = [];
        const app = await f.start({
            onWorkspaceMounted: () => {
                phases.push('shell');
                expect(document.querySelector('.mm-sidebar')).not.toBeNull();
                expect(document.querySelector('.project-workbench__tree')).toBeNull();
            },
            onWorkspaceReady: () => {
                phases.push('sidebar');
                expect(document.querySelector('.project-workbench__tree')).not.toBeNull();
                expect(defaultEditorFactory).toHaveBeenCalledOnce();
            },
            onSidebarInteractive: () => {
                phases.push('interactive');
                expect(defaultEditorFactory).toHaveBeenCalledOnce();
            },
            onEditorReady: () => phases.push('editor'),
        });
        try {
            expect(phases).toEqual(['shell', 'editor']);
            document.querySelector<HTMLButtonElement>('.mm-sidebar [data-sidebar-view="navigation"]')!.click();
            await vi.waitFor(() => expect(phases).toEqual(['shell', 'editor', 'sidebar', 'interactive']));
        } finally { await app.destroy(); await f.dispose(); }
    });

    it('reveals a restored target only after its first resource navigation finishes', async () => {
        const f = await fixture(), project = (await f.projects.current())!;
        await f.root.driver.createFile({ parentPath: project.project.directory, name: documentName, content: 'original study notes' });
        history.replaceState(null, '', '#/chat/' + encodeURIComponent(folderBrowserPath(project.path) + '/@files/' + documentName));
        document.body.dataset.appStarting = '';
        const app = await f.start({
            onShellReady: () => expect(document.body.hasAttribute('data-app-starting')).toBe(true),
            onEditorReady: () => expect(document.querySelector<HTMLElement>('.mm-layout')?.dataset.workspaceOpening).toBe('true'),
        });
        try {
            expect(document.body.hasAttribute('data-app-starting')).toBe(false);
            expect(document.querySelector<HTMLElement>('.mm-layout')?.dataset.workspaceOpening).toBeUndefined();
            expect(defaultEditorFactory).toHaveBeenCalled();
        } finally {await app.destroy(); await f.dispose();}
    });

    it('keeps nested paths and decodes the shell URI envelope only once', () => {
        const resource = '/folder:%E9%A1%B9%E7%9B%AE/@files/a?branch=b';
        expect(parseWorkspaceHash('#/chat/' + encodeURIComponent(resource), 'chat')).toEqual({ slug: 'chat', resource });
        expect(parseWorkspaceHash('#/chat/folder:Project/@files/notes.md', 'chat').resource).toBe('folder:Project/@files/notes.md');
    });

    it('returns to all projects when entering a cached workbench without an explicit resource', async () => {
        const f = await fixture(), project = (await f.projects.current())!;
        history.replaceState(null, '', '#/chat');
        const app = await f.start();
        try {
            document.querySelector<HTMLButtonElement>('.mm-sidebar [data-sidebar-view="navigation"]')!.click();
            const selector = document.querySelector<HTMLSelectElement>('.mm-sidebar .vfs-scope-selector')!;
            const path = folderBrowserPath(project.path);
            await vi.waitFor(() => expect([...selector.options].some(option => option.value === path)).toBe(true));
            selector.value = path; selector.dispatchEvent(new Event('change', {bubbles: true}));
            await vi.waitFor(() => expect(parseWorkspaceHash(location.hash, 'chat').resource).toBe(path));
            await app.navigate('chat'); expect(selector.value).toBe('/');
            expect(document.querySelector('.mm-sidebar .vfs-scope-selector')).toBe(selector);
            expect(parseWorkspaceHash(location.hash, 'chat').resource).toBe('/');
        } finally { await app.destroy(); await f.dispose(); }
    });
});

it.each(['#/chat/%2F', '#/workbench/%2F', '#/workbench', '#/workbench/'])('shows the Workbench sidebar without opening a directory from %s', async hash => {
    const f = await fixture(); history.replaceState(null, '', hash);
    const app = await f.start({workspaces: [{...workspace, slug: 'workbench', title: 'Workbench'}], defaultSlug: 'workbench'});
    try {
        expect(document.querySelector('.workbench-directory')).toBeNull();
        expect(document.querySelector('.mm-layout')?.getAttribute('data-mobile-view')).toBe('list');
        expect(document.querySelector('.mm-sidebar:not(.is-collapsed)')).not.toBeNull();
        expect(history.state.resourceId).toBeNull();
        expect(location.hash).toBe('#/workbench');
        expect(parseWorkspaceHash(location.hash, 'workbench').resource).toBe('/');
        await app.navigate('chat'); expect(parseWorkspaceHash(location.hash, 'workbench').slug).toBe('workbench');
    } finally {await app.destroy(); await f.dispose();}
});

it.each(['legacy-path', 'legacy-tab', 'readable'])('keeps the project draft address after opening %s links', async entry => {
    const f = await fixture(), project = (await f.projects.current())!;
    const resource = folderBrowserPath(project.path) + '/@new';
    const hash = workbenchHash(resource);
    const original = entry === 'readable' ? hash
        : '#/workbench/' + encodeURIComponent(entry === 'legacy-tab' ? `draft:${project.project.id}` : resource);
    history.replaceState(null, '', original);
    const app = await f.start({workspaces: [{...workspace, slug: 'workbench'}], defaultSlug: 'workbench'});
    try {
        expect(defaultEditorFactory).toHaveBeenCalledOnce();
        expect(location.hash).toBe(hash);
        expect(history.state.resourceId).toBe(resource);
    } finally {await app.destroy(); await f.dispose();}
});

it('serializes typed workbench URLs without changing internal resource identities', () => {
    const room = '@room/x1/390d4633-f53b-42c0-b7ac-3e671ff190fe';
    const roomHash = workbenchHash(room);
    expect(roomHash).toBe('#/workbench/x1/swarm/390d4633-f53b-42c0-b7ac-3e671ff190fe');
    expect(parseWorkspaceHash(roomHash, 'start').resource).toBe(room);
    expect(parseWorkspaceHash(roomHash.replace('/swarm/', '/rooms/'), 'start').resource).toBe(room);
    expect(parseWorkspaceHash(workbenchHash(room + '/branch-1'), 'start').resource).toBe(room + '/branch-1');
    const sessionHash = workbenchHash('/folder:Project/s1?branch=try%2Fagain%26review', 'x1');
    expect(sessionHash).toBe('#/workbench/x1/session/s1?branch=try%2Fagain%26review');
    expect(parseWorkspaceHash(sessionHash, 'start').resource).toBe('/s1?branch=try%2Fagain%26review');
    const legacySession = sessionHash.replace('/session/', '/sessions/');
    expect(parseWorkspaceHash(legacySession, 'start')).toEqual(parseWorkspaceHash(sessionHash, 'start'));
    expect(workbenchSessionProject(sessionHash, '/s1?branch=main')).toBe('x1');
    expect(workbenchSessionProject(legacySession, '/s1?branch=main')).toBe('x1');
    expect(workbenchSessionProject(sessionHash, '/another?branch=main')).toBeUndefined();
    const nativeHash = workbenchHash('/folder:Project/@harness/codex/@archived/id%3F%23', 'x1');
    expect(nativeHash).toBe('#/workbench/x1/session/harness/codex/archive/id%3F%23');
    expect(workbenchHash(parseWorkspaceHash(nativeHash, 'start').resource)).toBe(nativeHash);
    const legacyNative = '#/workbench/x1/harness/codex/archived-sessions/id%3F%23';
    expect(parseWorkspaceHash(legacyNative, 'start')).toEqual(parseWorkspaceHash(nativeHash, 'start'));
});

it.each([
    ['/folder:cx1/@files', '#/workbench/cx1/vfs'],
    ['/folder:cx1/@files/doc/design/codemcp.md', '#/workbench/cx1/vfs/doc/design/codemcp.md'],
    [folderBrowserPath('/含 空格/x1') + '/@files/doc/a?b#c%2F.md', '#/workbench/%E5%90%AB%20%E7%A9%BA%E6%A0%BC%2Fx1/vfs/doc/a%3Fb%23c%252F.md'],
    [projectDreamResource('cx1'), '#/workbench/cx1/dream'],
    [folderBrowserPath('/个人') + '/@new', '#/workbench/%E4%B8%AA%E4%BA%BA/draft'],
    ['@agent/dev-id', '#/workbench/agent/settings/dev-id'],
    ['@agent/a%2Fb%25', '#/workbench/agent/settings/a%2Fb%25'],
])('round-trips readable workbench links for %s', (resource, url) => {
    expect(workbenchHash(resource)).toBe(url);
    expect(parseWorkspaceHash(url, 'start').resource).toBe(resource);
    expect(parseWorkspaceHash('#/workbench/' + encodeURIComponent(resource), 'start').resource).toBe(resource);
});

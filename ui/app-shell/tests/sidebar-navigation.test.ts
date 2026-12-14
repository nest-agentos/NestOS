// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {MemoryBackend} from '@nestos/vfs-core';
import {createApplicationRuntime} from '@nestos/app-core';
import {bindApplicationBackend} from '@nestos/app-core/host';
import {folderBrowserPath, projectConversationsPath, projectConversationEntryPath, roomPath} from '@nestos/app-contracts';
import {randomUUID} from '@nestos/common';
import {withDialogMock} from './helpers/dialog-mock';
import {SessionWorkbench} from '../src/projects/SessionWorkbench';
import {observeNavigationVisibility} from '../src/navigation/navigation-visibility';
import {FlowCommand, createFlowRevision} from '@nestos/llm-flow';
import {RoundLog, sessionDirectoryStorage} from '@nestos/llm-session';
import type {VFSUIShell} from '@nestos/vfs-ui';
import type {WorkbenchSnapshot} from '@nestos/workbench';

const cleanup: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {for (const close of cleanup.splice(0).reverse()) await close(); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks();});

async function setup(sidebarView?: string, initialResource?: string) {
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(fn, 0)); vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'cli', digitalTwinAutoStart: false});
    cleanup.push(() => runtime.dispose());
    const backend = bindApplicationBackend(runtime), workbenchView = vi.spyOn(backend, 'workbenchView'), toolboxView = vi.spyOn(backend, 'toolboxView');
    const navigation = vi.spyOn(runtime.projects, 'navigation'), onSelect = vi.fn();
    const workspace = document.createElement('section'), layout = document.createElement('div'), sidebar = document.createElement('aside'), main = document.createElement('main');
    workspace.className = 'workspace-view active'; layout.className = 'mm-layout'; sidebar.className = 'mm-sidebar';
    workspace.append(layout); layout.append(sidebar, main); document.body.append(workspace);
    let state: WorkbenchSnapshot = {version: 1, sidebarView};
    const factory = vi.fn(async (mount: HTMLElement) => {const text = document.createElement('textarea'); text.value = 'Keep this draft'; mount.append(text); return {destroy: async () => {}, focus() {}, commands: {selectDraftAgent: vi.fn()}} as never;});
    const workbench = new SessionWorkbench({backend, sidebar, container: main, initialResource, repository: runtime.sessionRepository,
        files: runtime.sessionFiles, projects: runtime.projects, kernel: runtime.kernel.kernel, factory, fileFactory: factory, onSelect,
        workbenchState: {load: () => state, save: value => {state = value;}},
        agents: {resourceId: id => runtime.agentService.getAgentResourceId(id), read: id => runtime.agentService.getAgentConfig(id), createEditor: factory}});
    cleanup.push(() => workbench.destroy()); await workbench.start();
    cleanup.push(observeNavigationVisibility(layout, sidebar, visible => {void workbench.setNavigationVisible(visible);}));
    const select = async (kind: string) => {
        sidebar.querySelector<HTMLButtonElement>(`[data-sidebar-view="${kind}"]`)!.click(); await workbench.setNavigationVisible(true);
    };
    return {runtime, workbench, workbenchView, toolboxView, navigation, onSelect, sidebar, main, factory, select};
}

it('defaults to tags without a saved sidebar view and defers project navigation', async () => {
    const f = await setup();
    expect(f.sidebar.querySelector('[aria-selected="true"][data-sidebar-view="tags"]')).not.toBeNull();
    expect(f.navigation).not.toHaveBeenCalled();
    await f.select('navigation');
    expect(f.navigation).toHaveBeenCalled();
});

it('defers resource navigation for a restored agent view and refreshes changes only when resources return', async () => {
    const f = await setup('agents');
    await vi.waitFor(() => expect(f.sidebar.querySelector('.workbench-agents [data-item-id]')).not.toBeNull());
    expect(f.workbenchView).toHaveBeenCalledWith(expect.objectContaining({initialNavigation: false}));
    expect(f.navigation).not.toHaveBeenCalled(); expect(f.toolboxView).toHaveBeenCalledOnce();
    await f.select('navigation'); expect(f.navigation).toHaveBeenCalled();
    await f.select('agents'); f.navigation.mockClear();
    const project = await f.runtime.projects.create('Created while hidden');
    await (f.workbench as unknown as {refresh(): Promise<void>}).refresh();
    expect(f.navigation).not.toHaveBeenCalled();
    await f.select('navigation'); expect(f.navigation).toHaveBeenCalled();
    expect(f.sidebar.querySelector('.vfs-sidebar__navigation')?.textContent).toContain(project.name);
});

it('does not read agents before selection or change the active draft and project when switching views', async () => {
    const f = await setup('navigation'); expect(f.toolboxView).not.toHaveBeenCalled();
    const project = await f.runtime.projects.create('Writing'), path = folderBrowserPath(project.path);
    await f.workbench.openResource(path); await (f.workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
    await f.workbench.startSessionDraft(path);
    const active = f.workbench.getActiveResourceId(), scope = f.workbench.getNavigationScope();
    const field = f.main.querySelector('textarea')!, count = f.factory.mock.calls.length; f.onSelect.mockClear();
    await f.select('agents'); await vi.waitFor(() => expect(f.sidebar.querySelector('.workbench-agents [data-item-id]')).not.toBeNull());
    await f.select('navigation');
    expect(f.workbench.getActiveResourceId()).toBe(active); expect(f.workbench.getNavigationScope()).toBe(scope);
    expect(f.main.contains(field)).toBe(true); expect(field.value).toBe('Keep this draft');
    expect(f.factory).toHaveBeenCalledTimes(count); expect(f.onSelect).not.toHaveBeenCalled();
});

it('continues refreshing the current directory when resources are hidden during an in-flight refresh', async () => {
    const f = await setup('navigation'), project = await f.runtime.projects.create('Active directory');
    const folder = await f.runtime.projects.sessionFolder(project), path = projectConversationsPath(project.path);
    await f.workbench.openResource(path); await (f.workbench as unknown as {fileNavigation: Promise<void>}).fileNavigation;
    await (f.workbench as unknown as {refresh(): Promise<void>}).refresh();
    const browser = (f.workbench as unknown as {browser: {invalidateNavigation(): Promise<void>}}).browser;
    let release!: () => void; const gate = new Promise<void>(resolve => {release = resolve;});
    const original = browser.invalidateNavigation.bind(browser);
    const invalidation = vi.spyOn(browser, 'invalidateNavigation').mockImplementationOnce(async () => {await gate; await original();});
    const refreshing = (f.workbench as unknown as {refresh(): Promise<void>}).refresh();
    try {
        await vi.waitFor(() => expect(invalidation).toHaveBeenCalledOnce());
        await f.select('agents');
        await f.runtime.sessionRepository.createSession('Created during resource refresh', folder);
        release(); await refreshing;
        expect(f.workbench.getActiveResourceId()).toBe(path);
        expect(f.main.querySelector('.workbench-tabs__panel:not([hidden])')?.textContent).toContain('Created during resource refresh');
    } finally {release(); await refreshing;}
});

it('selects the agent sidebar before loading navigation for an explicit agent settings deep link', async () => {
    const f = await setup('navigation', '@agent/example-agent');
    expect(f.workbenchView).toHaveBeenCalledWith(expect.objectContaining({initialNavigation: false}));
    expect(f.navigation).not.toHaveBeenCalled();
    expect(f.sidebar.querySelector('[data-sidebar-view="agents"]')?.getAttribute('aria-selected')).toBe('true');
});

it('projects a real Flow run activity without reloading the sidebar tree and retains structural updates', async () => {
    const f = await setup('navigation'), project = await f.runtime.projects.create('Flow activity');
    const folder = await f.runtime.projects.sessionFolder(project), id = await f.runtime.sessionRepository.createSession('Flow run', folder);
    await f.runtime.kernel.kernel.createSession({id, storage: sessionDirectoryStorage(id)});
    const path = `${folderBrowserPath(folder)}/${id}`;
    await f.workbench.openResource(folderBrowserPath(project.path)); await (f.workbench as any).fileNavigation;
    await f.workbench.openResource(path); await (f.workbench as any).fileNavigation; await (f.workbench as any).refresh();
    const ui = (f.workbench as any).sidebarUI as VFSUIShell, browser = (f.workbench as any).browser;
    expect(ui.getNode(projectConversationEntryPath(projectConversationsPath(project.path, {recent: true}), path))).toBeDefined();
    const reload = vi.spyOn(ui, 'refresh'), invalidate = vi.spyOn(browser, 'invalidateNavigation');
    const projects = vi.spyOn((f.workbench as any).projectNavigation, 'refresh'), metadata = vi.spyOn(ui, 'updateNodeMetadata');
    const snapshot = ui.getSnapshot(), scroll = f.sidebar.querySelector<HTMLElement>('.vfs-node-list__body')!;
    expect(scroll).not.toBeNull(); scroll.scrollTop = 75;
    const notifications: string[] = [], stop = f.runtime.kernel.kernel.onChanged(event => {
        if (event.sessionId === id && event.taskId && event.reason !== 'content') notifications.push(event.taskId);
    }); cleanup.push(stop);
    const flow = createFlowRevision({id: 'sidebar-activity' as never, name: 'Sidebar activity', draftVersion: 1,
        updatedAt: 0, layout: {}, nodes: [{id: 'value' as never, name: 'Value', plugin: 'builtin.transform',
            pluginVersion: '1.0.0', inputs: {}, config: {value: 'done'}}], edges: []}, 1);
    const run = await f.runtime.commandBus.execute<{taskId: string}>(FlowCommand.RunStart, {sessionId: id, flow});
    await vi.waitFor(async () => expect((await f.runtime.kernel.kernel.task(id, run.taskId)).status).toBe('succeeded'));
    await vi.waitFor(() => expect(metadata).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({custom: expect.objectContaining({
        sessionActivity: expect.objectContaining({latestExit: expect.objectContaining({status: 'succeeded'})}),
    })})));
    expect(notifications.length).toBeGreaterThan(3); expect(reload).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled(); expect(projects).not.toHaveBeenCalled();
    expect(ui.getSnapshot().expandedIds).toEqual(snapshot.expandedIds); expect(scroll.scrollTop).toBe(75);
    await f.runtime.sessionRepository.createSession('New structural session', folder);
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(f.sidebar.textContent).toContain('New structural session');
});


it('switches between project sessions and rooms without mixing the two lists', async () => {
    const f = await setup('navigation'), project = await f.runtime.projects.create('Activity order fixture');
    const folder = await f.runtime.projects.sessionFolder(project);
    const olderId = await f.runtime.projects.sessions.create('A · Older chat', folder);
    const older = await f.runtime.sessionRepository.getManifest(olderId);
    const roomId = randomUUID(), projectId = project.project.id;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(older.updatedAt + 1000);
    try {
        await bindApplicationBackend(f.runtime).changeRoom!({projectId, roomId, operationId: randomUUID(), kind: 'save', revision: 0,
            settings: {title: 'Z · Recent room', rules: '', maxTurns: 4, tokenBudget: 200_000,
                members: [{alias: 'reviewer', instructions: '', target: {kind: 'connection', id: 'default'}, maxOutputTokens: 16_384}]}});
    } finally {clock.mockRestore();}
    await f.workbench.openResource(projectConversationsPath(project.path));
    const order = () => [...f.main.querySelectorAll<HTMLInputElement>('[data-selection-id]')].map(item => item.dataset.selectionId);
    await vi.waitFor(() => expect(order()).toEqual([expect.stringContaining(encodeURIComponent(olderId))]));
    f.main.querySelector<HTMLButtonElement>('.workbench-project-scopes--content [data-project-scope=swarms]')!.click();
    await vi.waitFor(() => expect(order()).toEqual([roomPath(projectId, roomId)]));
    f.main.querySelector<HTMLButtonElement>('.workbench-project-scopes--content [data-project-scope=sessions]')!.click();
    await vi.waitFor(() => expect(order()).toEqual([expect.stringContaining(encodeURIComponent(olderId))]));
});

it('monitors selected project sessions from the directory and returns to the same grid after opening a chat', async () => {
    const f = await setup('navigation');
    const project = await f.runtime.projects.create('Monitor fixture'), folder = await f.runtime.projects.sessionFolder(project);
    const titles = Array.from({length: 24}, (_, index) => `Session ${String(index).padStart(2, '0')}`);
    const ids = await Promise.all(titles.map(title => f.runtime.projects.sessions.create(title, folder)));
    await Promise.all(ids.map((sessionId, index) => new RoundLog(f.runtime.sessionRepository, sessionId).append('main', {
        id: 'first-answer', sessionId, historyParentIds: [], status: 'completed', origin: 'user',
        executions: [], createdAt: 1, input: [], output: [{role: 'assistant', content: `Fixture answer ${index}`}],
    })));
    await Promise.all(ids.map(id => f.runtime.kernel.kernel.createSession({id, storage: sessionDirectoryStorage(id)})));
    const directory = projectConversationsPath(project.path);
    await f.workbench.openResource(directory);
    const selection = () => Array.from(f.main.querySelectorAll<HTMLInputElement>('[data-selection-id]'));
    await vi.waitFor(() => expect(selection()).toHaveLength(24));
    f.main.querySelector<HTMLInputElement>('thead input[type="checkbox"]')!.click();
    const start = performance.now();
    f.main.querySelector<HTMLButtonElement>('[data-action="bulk-monitor"]')!.click();
    const grid = () => f.main.querySelector('.session-monitor__grid');
    await vi.waitFor(() => expect(grid()?.textContent ?? '').toContain('Fixture answer 1'), {timeout: 5_000});
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(grid()?.querySelectorAll('.llm-output-view')).toHaveLength(24);
    const original = grid();
    original!.querySelector<HTMLButtonElement>('header button')!.click();
    await vi.waitFor(() => expect(f.main.querySelector('.workbench-tabs__panel:not([hidden]) textarea')).not.toBeNull());
    await f.workbench.openResource(directory);
    expect(grid()).toBe(original);
    expect(grid()?.closest('.workbench-tabs__panel')?.hasAttribute('hidden')).toBe(false);
});

it('opens the active overview from the tags menu without switching the sidebar or opening an editor', () => withDialogMock(async () => {
    const f = await setup();
    const project = await f.runtime.projects.create('Active project');
    const id = await f.runtime.projects.sessions.create('Active chat', await f.runtime.projects.sessionFolder(project));
    const session = await f.runtime.kernel.kernel.createSession({id, storage: sessionDirectoryStorage(id)});
    await session.submit({program: {kind: 'flow.aggregate', version: '1'}, input: null, deferStart: true});
    const folder = await f.runtime.projects.sessionFolder(project);
    const reply = await f.runtime.projects.sessions.create('Latest reply', folder);
    await new RoundLog(f.runtime.sessionRepository, reply).append('main', {
        id: 'done', sessionId: reply, historyParentIds: [], status: 'completed', origin: 'user',
        executions: [], createdAt: Date.now(), input: [], output: [{role: 'assistant', content: 'Finished answer'}],
    });
    const child = await f.runtime.projects.sessions.create('Hidden child', folder);
    await f.runtime.sessionRepository.updateManifest(child, {parentSessionId: reply});
    const menu = f.sidebar.querySelector<HTMLDetailsElement>('.workbench-tags-drawer__menu')!;
    const buttons = menu.querySelectorAll<HTMLButtonElement>('button');
    expect(buttons[0].dataset.action).toBe('recent-sessions');
    expect(buttons[buttons.length - 1].dataset.action).toBe('refresh-tags');
    menu.open = true;
    buttons[0].click();
    expect(menu.open).toBe(false);
    await vi.waitFor(() => expect(document.querySelector('.session-monitor__grid')?.textContent ?? '').toContain('Finished answer'), {timeout: 5000});
    const titles = [...document.querySelectorAll('.session-monitor__card-title')].map(card => card.textContent);
    expect(titles).toEqual(['Latest reply', 'Active chat']);
    expect(f.sidebar.querySelector('[aria-selected="true"][data-sidebar-view="tags"]')).not.toBeNull();
    expect(f.factory).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('dialog [data-action="close"]')!.click();
}));

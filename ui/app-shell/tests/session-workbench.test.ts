import { createTestWorkbench } from './helpers/application';
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FSError } from '@nestos/vfs-core';
import { RemoteConnectionUnavailableError } from '@nestos/app-core';
import { t } from '@nestos/common';
import {SUPERADMIN_PROJECT_PATH, SUPERADMIN_SESSIONS_FOLDER} from '@nestos/app-contracts/superadmin';
import {folderBrowserPath, projectConversationEntryPath, projectConversationsPath} from '@nestos/app-contracts';
import { createVFSUI } from '@nestos/vfs-ui';
vi.mock('@nestos/vfs-ui', async (importOriginal) => ({ ...(await importOriginal<typeof import('@nestos/vfs-ui')>()),
    filterGitignoredFiles: async (_fs: unknown, _path: string, nodes: unknown[]) => nodes,
    createVFSUI: vi.fn(() => ({ on: () => () => {}, start: async () => {}, getActiveSession: () => undefined, getNode: () => undefined, refresh: async () => {}, selectPath: async () => {}, destroy: () => {} })) }));
const element = () => document.createElement('div');
function setup() {
    const release = vi.fn(async () => {}), dispose = vi.fn(async () => {});
    const manifest = { currentBranch: 'main' };
    const listeners: Array<() => void> = [];
    const repository = { createSession: vi.fn(async () => 'new-session'), getManifest: vi.fn(async (id: string) => ({ id, title: 'Session', ...manifest })), list: vi.fn(async () => []),
        openAttachments: vi.fn(async () => ({ dispose })), subscribe: (listener: () => void) => { listeners.push(listener); return () => {}; } };
    const files = { subscribe: () => () => {}, inspect: vi.fn(async () => ({ revision: 1 })), acquireFiles: vi.fn(async () => ({ context: { fs: { capabilities: {} }, sessionId: 's' }, release })) };
    const rerunSession = vi.fn(async () => {});
    const destroy = vi.fn(async () => {}), factory = vi.fn(async (...args: any[]) => { manifest.currentBranch = args[1].target.branch ?? 'main'; return { destroy, commands: { rerunSession } }; });
    const onSelect = vi.fn();
    const sidebar = element();
    const kernel = { onChanged: vi.fn((_changed: (event: {sessionId: string; reason: string}) => void) => () => {}),
        cancel: vi.fn(async () => {}), task: vi.fn(async () => ({ effects: {} })),
        closeSession: vi.fn(async () => {}), sessionStat: vi.fn(async () => ({ phase: 'closed' })) };
    const workbench = createTestWorkbench({  sidebar: sidebar as any, container: element() as any, repository: repository as any, files: files as any, factory: factory as any, onSelect: onSelect, hostContext: undefined, kernel: kernel as any, fileFactory: factory as any });
    return { rerunSession, kernel, sidebar, workbench, repository, files, factory, release, dispose, destroy, onSelect, manifest, changed: () => listeners.forEach(listener => listener()) };
}
afterEach(() => vi.unstubAllGlobals());
it('projects pending input from local events without loading hidden or unrelated Sessions', async () => {
    const f = setup(); await f.workbench.start();
    const w = f.workbench as any, refresh = w.sidebarUI.refreshList = vi.fn();
    const id = projectConversationEntryPath(projectConversationsPath('/p'), '/folder:p/s');
    const row = {id, metadata: {custom: {}}, presentation: {attention: 'approval', unread: true}};
    const presentation = () => w.remoteStatus.items([row])[0].presentation;
    f.repository.getManifest.mockClear();
    try {
        for (let index = 0; index < 1000; index++) f.workbench.setWaitingInput('other' + index, false);
        expect(w.viewRefresh.dirty).toBe(false);
        await f.workbench.setNavigationVisible(false);
        f.workbench.setWaitingInput('s', true);
        expect(refresh).not.toHaveBeenCalled();
        await f.workbench.setNavigationVisible(true);
        expect(refresh).toHaveBeenCalledOnce();
        expect(presentation()).toMatchObject({attention: t('project.waitingInput'), unread: true});
        f.workbench.setWaitingInput('s', false);
        await w.viewRefresh.flush();
        expect(presentation()).toMatchObject({attention: 'approval', unread: true});
        expect(f.repository.getManifest).not.toHaveBeenCalled();
    } finally {await f.workbench.destroy();}
});
it('coalesces activity bursts and keeps all loaded Sessions on the bounded refresh port', async () => {
    const f = setup(); await f.workbench.start();
    const workbench = f.workbench as any, roots = vi.fn(() => ['/']);
    const ids = Array.from({length: 100}, (_, index) => 's' + index);
    const children = ids.map(id => ({id: '/' + id, metadata: {custom: {}}}));
    const sessionActivity = vi.fn(), refresh = vi.fn(async ({activity}: {activity: string[]}) =>
        ({activity: Object.fromEntries(activity.map(id => [id, null]))}));
    workbench.sidebarUI.getNode = () => ({id: '/', metadata: {custom: {}}, children});
    workbench.localActivity.navigationRoots = roots;
    workbench.opening = {readRefresh: refresh};
    Object.assign(f.kernel, {sessionActivity});
    const changed = f.kernel.onChanged.mock.lastCall![0];
    try {
        for (let n = 0; n < 10; n++) for (const sessionId of [...ids, 'other']) changed({sessionId, reason: 'structural'});
        await workbench.viewRefresh.flush();
        expect(refresh.mock.calls.map(([request]) => request.activity.length)).toEqual([32, 32, 32, 4]);
        expect(refresh.mock.calls.flatMap(([request]) => request.activity)).toEqual(ids);
        expect(sessionActivity).not.toHaveBeenCalled();
        expect(roots.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {await f.workbench.destroy();}
});
it('shows a directory failure and a retry action without exposing the file contents', async () => {
    const f = setup(); await f.workbench.start(); const w = f.workbench as any;
    w.projects = {remoteMounts: {projectStatus: async () => ({mounts: []})}};
    const retry = vi.spyOn(w, 'openResource').mockResolvedValue(undefined), path = '/folder:P/@files';
    try {
        await w.showRemoteFileFailure(path, 'p', {check() {}}, new FSError('EACCES', 'Directory access denied'));
        expect(w.tabs.content.textContent).toContain('Directory access denied');
        const button = [...w.tabs.content.querySelectorAll('button')].find((item: any) => item.textContent === t('diagnostics.check')) as HTMLButtonElement;
        button.click(); expect(retry).toHaveBeenCalledWith(path, {reload: true});
    } finally {await f.workbench.destroy();}
});
it('keeps the failed file recovery action available while checking and reopens once online', async () => {
    const f = setup(); await f.workbench.start(); const w = f.workbench as any;
    const path = '/folder:P/@files/note.md'; let state = 'offline';
    w.projects = {forFolder: async () => ({project: {id: 'p'}}), remoteMounts: {
        list: () => [{mountId: 'm'}], status: () => state, projectOffline: () => state === 'offline'}};
    await w.tabs.open(path, 'note', false); w.tabs.current.failed = true; w.active = path;
    w.tabs.content.innerHTML = '<div class="mm-placeholder" role="alert"></div>';
    const open = vi.spyOn(w, 'openResource').mockResolvedValue(undefined);
    try {
        await w.applyRemoteAvailability(path);
        expect(w.container.inert).not.toBe(true);
        expect(w.tabs.content.inert).toBe(false);
        state = 'checking'; await w.applyRemoteAvailability(path); expect(open).not.toHaveBeenCalled();
        state = 'online'; await w.applyRemoteAvailability(path);
        expect(open).toHaveBeenCalledExactlyOnceWith(path, {reload: true});
    } finally {await f.workbench.destroy();}
});
it.each(['/folder:P/@files', '/s/files'])('keeps the file directory %s unchanged during background invalidations', async path => {
    const f = setup(); await f.workbench.start();
    const workbench = f.workbench as any, showDirectory = vi.spyOn(workbench, 'showDirectory').mockResolvedValue(undefined);
    workbench.active = path;
    try {
        await workbench.refreshView(['repository', 'remote-status', 'files']);
        expect(showDirectory).not.toHaveBeenCalled();
    } finally {await f.workbench.destroy();}
});
it('uses one prepared directory for sidebar navigation and the current content during a refresh', async () => {
    const f = setup(); await f.workbench.start();
    const workbench = f.workbench as any, view = {node: {}, nodes: [], navigation: {path: '/folder:P'}, directories: []};
    const read = vi.spyOn(workbench, 'readDirectoryData').mockResolvedValue(view);
    const show = vi.spyOn(workbench, 'showDirectory').mockResolvedValue(undefined), refresh = vi.fn(async () => {});
    workbench.active = '/folder:P'; workbench.navigationReady = true; workbench.navigationDirty = true;
    workbench.browser.readDirectory = vi.fn(); workbench.projectNavigation = {refresh, cancelPending() {}, destroy() {}};
    try {
        await workbench.refreshView(['repository']);
        expect(read).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalledWith(view.navigation);
        expect(show).toHaveBeenCalledWith('/folder:P', undefined, view);
    } finally {await f.workbench.destroy();}
});

describe('Session workbench lifecycle', () => {
    it('opens a requested internal tab without replacing the previous preview or duplicating an existing Session', async () => {
        const f = setup(); await f.workbench.start(); const tabs = (f.workbench as any).tabs;
        try {
            await tabs.open('previous-preview', 'Previous', true);
            await f.workbench.openResource('s', {newTab:true});
            expect(tabs.get('previous-preview')?.preview).toBe(false); expect(tabs.get('s')?.preview).toBe(false);
            await f.workbench.openResource('s', {newTab:true});
            expect(tabs.values().filter((tab:any)=>tab.id==='s')).toHaveLength(1);
            expect(tabs.get('previous-preview')).toBeDefined();
        } finally {await f.workbench.destroy();}
    });
    it('retains an unavailable MCP binding when restoring a route instead of replacing it as stale', async () => {
        const f = setup(); await f.workbench.start();
        const error = new RemoteConnectionUnavailableError({connectionId: 'missing', connectionName: 'Office',
            reason: 'cells-not-found', revision: 1, configured: []}, ['project']);
        const open = vi.spyOn(f.workbench, 'openResource').mockRejectedValue(error);
        f.onSelect.mockClear();
        try { await expect(f.workbench.restoreResource('/remote')).resolves.toBeUndefined(); expect(f.onSelect).not.toHaveBeenCalled(); }
        finally {open.mockRestore(); await f.workbench.destroy();}
    });
    it('recovers invalid saved routes but continues to surface storage failures', async () => {
        const f = setup(); await f.workbench.start();
        await f.workbench.restoreResource('/旧项目.prj');
        expect(f.onSelect).toHaveBeenLastCalledWith('', 'replace');
        await f.workbench.openResource('existing');
        f.repository.getManifest.mockRejectedValueOnce(new FSError('ENOENT', 'Deleted'));
        await f.workbench.restoreResource('deleted');
        expect(f.workbench.getActiveResourceId()).toBe('existing?branch=main');
        expect(f.onSelect).toHaveBeenLastCalledWith('existing?branch=main', 'replace');
        f.repository.getManifest.mockRejectedValueOnce(new FSError('EIO', 'Storage failed'));
        await expect(f.workbench.restoreResource('broken')).rejects.toThrow('Storage failed');
        await f.workbench.destroy();
    });
    it('uses vfs-ui for the Session sidebar with directory activation', async () => {
        const f = setup(); await f.workbench.start();
        expect(createVFSUI).toHaveBeenCalledWith(expect.objectContaining({ activateDirectories: true, readOnly: false, exportDirectories: true, fileCreation: expect.objectContaining({ label: '会话' }) }), expect.anything());
        const options = (createVFSUI as any).mock.calls[0][0];
        expect(options.primaryAction).toBeUndefined();
        expect(typeof options.exportItem).toBe('function');
        await f.workbench.destroy();
    });
    it('opens the right-clicked Session and invokes its shared rerun command', async () => {
        const f = setup(); await f.workbench.start();
        await f.workbench.openResource('old');
        const options = (createVFSUI as any).mock.calls.at(-1)[0];
        const menu = options.contextMenu.items({ id: '/target', metadata: {title: '', custom: {}} }, []);
        const action = menu.find((item: any) => item.id === 'rerun-session');
        expect(action.label).toBe(t('session.rerun.title'));
        action.onClick();
        await vi.waitFor(() => expect(f.rerunSession).toHaveBeenCalledOnce());
        expect(f.factory.mock.calls.at(-1)?.[1].target.sessionId).toBe('target');
        expect(f.workbench.getActiveResourceId()).toBe('target?branch=main');
        await f.workbench.destroy();
    });
    it('records branch changes and restores explicit branch routes without navigation loops', async () => {
        const f = setup(); await f.workbench.start();
        await f.workbench.openResource('s');
        expect(f.workbench.getActiveResourceId()).toBe('s?branch=main');
        f.onSelect.mockClear();
        f.manifest.currentBranch = 'review/中文 & notes'; f.changed();
        const route = 's?branch=' + encodeURIComponent(f.manifest.currentBranch);
        await vi.waitFor(() => expect(f.onSelect).toHaveBeenCalledWith(route, 'push'));
        expect(f.factory).toHaveBeenCalledOnce();
        await f.workbench.openResource('s?branch=main');
        expect(f.factory.mock.calls.at(-1)?.[1].target.branch).toBe('main');
        expect(f.workbench.getActiveResourceId()).toBe('s?branch=main');
        await f.workbench.openResource(route);
        expect(f.factory.mock.calls.at(-1)?.[1].target.branch).toBe('review/中文 & notes');
        expect(f.factory).toHaveBeenCalledTimes(3);
        await f.workbench.openResource('s');
        await f.workbench.openResource(route);
        expect(f.factory).toHaveBeenCalledTimes(3);
        expect(f.onSelect.mock.calls.filter(([, mode]) => mode === 'push')).toHaveLength(1);
        await f.workbench.destroy();
    });

    it('does not acquire files or create an editor for an unknown Session', async () => {
        const f = setup(); f.repository.getManifest.mockRejectedValueOnce(new Error('Session missing'));
        await expect(f.workbench.openResource('missing')).rejects.toThrow('missing');
        expect(f.files.acquireFiles).not.toHaveBeenCalled(); expect(f.factory).not.toHaveBeenCalled();
        await f.workbench.destroy();
    });
    it('releases its file context when editor creation fails', async () => {
        const f = setup(); f.factory.mockRejectedValueOnce(new Error('editor failed'));
        await expect(f.workbench.openResource('s')).rejects.toThrow('editor failed');
        expect(f.release).toHaveBeenCalledOnce(); await f.workbench.destroy();
    });
    it('destroys a late editor and releases both sources when closed during opening', async () => {
        const f = setup(); let complete!: (editor: any) => void;
        f.factory.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
        const opening = f.workbench.openResource('s');
        await vi.waitFor(() => expect(f.factory).toHaveBeenCalledOnce());
        const closing = f.workbench.destroy(); complete({ destroy: f.destroy });
        await expect(opening).rejects.toThrow('closed'); await closing;
        expect(f.destroy).toHaveBeenCalledOnce(); expect(f.release).toHaveBeenCalledOnce();
        expect(f.workbench.getActiveResourceId()).toBeNull();
    });
});

it('offers reset only on tasks and cancels through Kernel without deleting history', async () => {
    const f = setup(); await f.workbench.start();
    const options = vi.mocked(createVFSUI).mock.calls.at(-1)![0];
    const defaults = [{ id: 'export', label: 'export' }];
    const fileMenu = options.contextMenu!.items!({ id: '/s/files/note.md', metadata: {title: '', custom: {}} } as any, defaults);
    expect(fileMenu).toEqual(expect.arrayContaining([expect.objectContaining(defaults[0])]));
    expect(fileMenu.some(item => (item as {id?: string}).id === 'reset-task')).toBe(false);
    const menu = options.contextMenu!.items!({ id: '/s/tasks/t', metadata: {title: '', custom: {}} } as any, defaults);
    expect(menu.map(item => (item as {id?: string}).id)).toContain('assistant-add-shortcut');
    const reset = menu.find(item => (item as {id?: string}).id === 'reset-task') as { onClick: (item: any) => void };
    reset.onClick({}); reset.onClick({});
    await vi.waitFor(() => expect(f.kernel.task).toHaveBeenCalledWith('s', 't'));
    expect(f.kernel.cancel).toHaveBeenCalledTimes(1);
    expect(f.kernel.cancel).toHaveBeenCalledWith('s', 't', expect.stringContaining('强制复位'));
    expect(f.factory).not.toHaveBeenCalled();
    await f.workbench.destroy();
});
it('offers project draft reset through the host menu extension without deleting native sessions', async () => {
    const f=setup();await f.workbench.start();
    const workbench=f.workbench as any;workbench.projects={};
    const reset=vi.spyOn(workbench,'resetProjectDraft').mockResolvedValue(undefined);
    try {
        const options=vi.mocked(createVFSUI).mock.calls.at(-1)![0];
        const item={id:'/folder:cx1/@new',metadata:{title:'New session',custom:{}}} as any;
        const menu=options.contextMenu!.items!(item,[{id:'delete',label:'Delete'}]);
        expect(menu.some(row=>'id' in row&&row.id==='delete')).toBe(false);
        const action=menu.find(row=>'id' in row&&row.id==='reset-project-draft') as {onClick:(item:any)=>void};
        action.onClick(item);await vi.waitFor(()=>expect(reset).toHaveBeenCalledWith('/cx1'));
        const native=options.contextMenu!.items!({...item,id:'/folder:cx1/@harness/dsh/native'},[]);
        expect(native.some(row=>'id' in row&&row.id==='reset-project-draft')).toBe(false);
    } finally {workbench.projects=undefined;await f.workbench.destroy();}
});

it('offers closing a Session while keeping its records', async () => {
    const f = setup(); await f.workbench.start();
    const options = vi.mocked(createVFSUI).mock.calls.at(-1)![0];
    const defaults = [{ id: 'delete', label: '删除' }];
    const items = options.contextMenu!.items!({ id: '/s', metadata: {title: '', custom: {}} } as any, defaults);
    // The destructive defaults stay; closing is additive.
    expect(items).toContainEqual(expect.objectContaining(defaults[0]));
    expect(defaults).toEqual([{id: 'delete', label: '删除'}]);
    const close = items.find(item => (item as { id?: string }).id === 'close-session') as { label?: string; onClick: (item: any) => void };
    expect(close?.label).toBe(t('session.close.action'));
    close.onClick({});

    await vi.waitFor(() => expect(f.kernel.closeSession).toHaveBeenCalledWith('s', true));
    // Closing is not deleting: the Session records are never removed.
    expect(f.repository.getManifest).toHaveBeenCalledWith('s');
    await f.workbench.destroy();
});

it('keeps cleanup failures visible and permits retrying reset', async () => {
    const f = setup();
    f.kernel.task.mockResolvedValueOnce({ effects: { shell: { cleanupPending: true } } } as any);
    await expect((f.workbench as any).resetTask('/s/tasks/t')).rejects.toThrow('仍待清理');
    f.kernel.cancel.mockRejectedValueOnce(new Error('process could not be stopped'));
    await expect((f.workbench as any).resetTask('/s/tasks/t')).rejects.toThrow('process could not be stopped');
    await (f.workbench as any).resetTask('/s/tasks/t');
    expect(f.kernel.cancel).toHaveBeenCalledTimes(3);
    await f.workbench.destroy();
});

it('releases a deleted active Session and replaces its stale route', async () => {
    const f = setup(); await f.workbench.start(); await f.workbench.openResource('s');
    f.repository.getManifest.mockRejectedValue(Object.assign(new Error('Session missing'), { code: 'ENOENT' }));
    f.changed();
    try {
        await vi.waitFor(() => expect(f.workbench.getActiveResourceId()).toBeNull());
        expect(f.destroy).toHaveBeenCalledOnce(); expect(f.release).toHaveBeenCalledOnce();
        expect(f.onSelect).toHaveBeenLastCalledWith('', 'replace');
    } finally { await f.workbench.destroy(); }
});

it('retains the active Session when reading its manifest fails without proving deletion', async () => {
    const f = setup(); await f.workbench.start(); await f.workbench.openResource('s');
    f.repository.getManifest.mockRejectedValue(Object.assign(new Error('Storage unavailable'), { code: 'EIO' }));
    f.changed();
    try {
        await (f.workbench as any).viewRefresh.settle();
        expect(f.workbench.getActiveResourceId()).toBe('s?branch=main');
        expect(f.destroy).not.toHaveBeenCalled(); expect(f.release).not.toHaveBeenCalled();
    } finally { await f.workbench.destroy(); }
});

it('finishes deletion reconciliation before opening a newly selected Session', async () => {
    const f = setup(); await f.workbench.start(); await f.workbench.openResource('s');
    let rejectRead!: (error: Error) => void;
    const read = new Promise<never>((_, reject) => { rejectRead = reject; });
    const reconciliation = vi.spyOn(f.workbench as any, 'getSessionManifest').mockReturnValueOnce(read);
    f.changed();
    await vi.waitFor(() => expect(reconciliation).toHaveBeenCalledWith('s'));
    const opening = f.workbench.openResource('next');
    rejectRead(Object.assign(new Error('Session missing'), { code: 'ENOENT' }));
    try {
        await opening;
        expect(f.workbench.getActiveResourceId()).toBe('next?branch=main');
        expect(f.destroy).toHaveBeenCalledOnce(); expect(f.release).toHaveBeenCalledOnce();
        expect(f.onSelect).toHaveBeenLastCalledWith('next?branch=main', undefined);
    } finally { await f.workbench.destroy(); }
});

it('reopens the saved branch when the Session route has no branch parameter', async () => {
    const f = setup(); f.manifest.currentBranch = 'branch-8';
    await f.workbench.start();
    await f.workbench.openResource('s');
    expect(f.factory.mock.calls.at(-1)?.[1].target.branch).toBe('branch-8');
    expect(f.workbench.getActiveResourceId()).toBe('s?branch=branch-8');
    await f.workbench.openResource('s?branch=main');
    expect(f.factory.mock.calls.at(-1)?.[1].target.branch).toBe('main');
    await f.workbench.destroy();
});

it('opens a management draft without waiting for a second capability query or a separate sidebar listing', async () => {
    const f = setup(); await f.workbench.start();
    const w = f.workbench as any, capabilities = vi.fn(async () => ({canView: true, canOperate: true}));
    const createSessionDraft = vi.fn(async ({sessionId}) => ({sessionId}));
    w.management = {port: {capabilities, createSessionDraft}};
    const refresh = w.sidebarUI.refresh = vi.fn();
    const select = vi.spyOn(w, 'selectPath').mockResolvedValue(undefined);
    const opening = vi.spyOn(w, 'openResource').mockImplementation(async id => {
        await w.refreshRootAccess(); w.active = id;
    });
    w.navigationVisible = false;
    try {
        const id = await f.workbench.createResource({parentPath: folderBrowserPath(SUPERADMIN_PROJECT_PATH)});
        expect(opening).toHaveBeenCalledOnce();
        expect(capabilities).toHaveBeenCalledOnce();
        expect(refresh).not.toHaveBeenCalled();
        expect(select).toHaveBeenCalledWith(folderBrowserPath(SUPERADMIN_SESSIONS_FOLDER) + '/' + id);
        expect(f.repository.getManifest).not.toHaveBeenCalledWith(id);
        expect(w.navigationDirty).toBe(true);
        capabilities.mockResolvedValueOnce({canView: false, canOperate: false});
        await expect(w.refreshRootAccess(true)).rejects.toThrow();
        await w.refreshRootAccess();
        expect(capabilities).toHaveBeenCalledTimes(3);
    } finally { await f.workbench.destroy(); }
});

it('starts the new editor while the sidebar listing is still pending', async () => {
    const f = setup(); await f.workbench.start();
    const sidebar = vi.mocked(createVFSUI).mock.results.at(-1)!.value;
    let release!: () => void;
    sidebar.refresh = () => new Promise<void>(resolve => { release = resolve; });
    const creating = f.workbench.createResource({ initialInputState: { text: 'host goal', agentId: 'chosen' } });
    try {
        await vi.waitFor(() => expect(f.factory).toHaveBeenCalledOnce());
        expect(f.factory.mock.calls[0][1].target.sessionId).toBe('new-session');
        expect(f.factory.mock.calls[0][1].initialInputState).toEqual({ text: 'host goal', agentId: 'chosen' });
    } finally {
        release(); await creating; await f.workbench.destroy();
    }
});

it('skips queued intermediate selections and opens the latest while an old factory is pending', async () => {
    const f = setup(); let complete!: (editor: any) => void;
    const oldDestroy = vi.fn(async () => {});
    f.factory.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const old = f.workbench.openResource('old');
    await vi.waitFor(() => expect(f.factory).toHaveBeenCalledOnce());
    try {
        const skipped = f.workbench.openResource('skipped');
        const latest = f.workbench.openResource('latest');
        await vi.waitFor(() => expect(f.workbench.getActiveResourceId()).toBe('latest?branch=main'));
        await Promise.all([old, skipped, latest]);
        expect(f.repository.getManifest).not.toHaveBeenCalledWith('skipped');
        expect(f.onSelect).not.toHaveBeenCalledWith('old?branch=main');
        expect(f.release).not.toHaveBeenCalled();
    } finally {
        complete({ destroy: oldDestroy }); await f.workbench.destroy();
    }
    expect(oldDestroy).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledTimes(2);
});

it('pauses hidden view loads without cancelling Kernel tasks and resumes the requested resource', async () => {
    const f = setup(); await f.workbench.start();
    let complete!: (value: any) => void;
    f.repository.getManifest.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const old = f.workbench.openResource('s');
    await vi.waitFor(() => expect(f.repository.getManifest).toHaveBeenCalledWith('s'));
    await f.workbench.setVisible(false); await old;
    expect(f.files.acquireFiles).not.toHaveBeenCalled();
    expect(f.kernel.cancel).not.toHaveBeenCalled();
    expect(f.kernel.closeSession).not.toHaveBeenCalled();
    complete({ id: 's', title: 'Session', currentBranch: 'main' });
    await f.workbench.setVisible(true);
    expect(f.workbench.getActiveResourceId()).toBe('s?branch=main');
    await f.workbench.destroy();
});

it('keeps the editor, active route and file capability when final saving fails, then allows retry', async () => {
    const f = setup(); await f.workbench.openResource('old');
    const editor = await f.factory.mock.results[0].value;
    editor.flushPendingSave = vi.fn().mockRejectedValueOnce(new Error('save failed')).mockResolvedValue(undefined);
    await expect(f.workbench.openResource('new')).rejects.toThrow('save failed');
    expect(f.workbench.getActiveResourceId()).toBe('old?branch=main');
    expect(f.release).not.toHaveBeenCalled();
    expect(f.factory).toHaveBeenCalledOnce();
    await f.workbench.openResource('new');
    expect(f.workbench.getActiveResourceId()).toBe('new?branch=main');
    await f.workbench.destroy();
});

it('flushes edits on hiding while retaining the editor on save failure', async () => {
    const f = setup();
    const flushPendingSave = vi.fn(async () => { throw new Error('offline'); });
    f.factory.mockResolvedValueOnce({ destroy: f.destroy, flushPendingSave } as any);
    await f.workbench.openResource('s');
    await expect(f.workbench.setVisible(false)).rejects.toThrow('offline');
    expect(flushPendingSave).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled(); expect(f.destroy).not.toHaveBeenCalled();
    await f.workbench.setVisible(true);
    expect(f.workbench.getActiveResourceId()).toBe('s?branch=main');
    flushPendingSave.mockResolvedValue(undefined);
    await f.workbench.destroy();
});

it('keeps a clean Session sidebar cached and coalesces changes accumulated while hidden', async () => {
    const f = setup(); await f.workbench.start();
    const sidebar = (f.workbench as any).sidebarUI, refresh = vi.spyOn(sidebar, 'refresh');
    try {
        await f.workbench.setVisible(false); await f.workbench.setVisible(true);
        expect(refresh).not.toHaveBeenCalled();
        await f.workbench.setVisible(false); f.changed(); f.changed();
        expect(refresh).not.toHaveBeenCalled();
        await f.workbench.setVisible(true);
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    } finally { await f.workbench.destroy(); }
});

it('refreshes again when a visible navigation reload was interrupted by hiding', async () => {
    const f = setup(); await f.workbench.start();
    let finish!: () => void;
    const refresh = vi.spyOn((f.workbench as any).sidebarUI, 'refresh')
        .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    try {
        f.changed(); await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
        await f.workbench.setVisible(false); await f.workbench.setVisible(true); finish();
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    } finally { finish?.(); await f.workbench.destroy(); }
});

it('routes Cells mount actions through workbench dialogs and rejects root-directory detach',async()=>{
    const f=setup(),w=f.workbench as any;
    const root={mountId:'root',at:'/',serverProjectId:'server-demo'},docs={mountId:'docs',at:'/docs'};
    w.projects={get:vi.fn(async()=>({id:'demo',name:'Renamed',path:'/group/Renamed'})),remoteMounts:{list:()=>[root,docs]}};
    const status=vi.spyOn(w,'showProjectStatus').mockResolvedValue(undefined);
    const detach=vi.spyOn(w,'unmountDirectoryDialog').mockResolvedValue(undefined);
    const remount=vi.spyOn(w,'remountProjectDialog').mockResolvedValue(undefined);
    const open=vi.spyOn(w,'showDirectory').mockResolvedValue(undefined);
    try {
        await w.openResource('@project/demo/status/docs');expect(status).toHaveBeenCalledWith('demo');
        await w.openResource('@project/demo/detach/docs');expect(detach).toHaveBeenCalledExactlyOnceWith('demo','docs');
        await w.openResource('@project/demo/remount/root');expect(remount).toHaveBeenCalledWith('demo');
        await expect(w.openResource('@project/demo/detach/root')).rejects.toThrow('MOUNT_ACTION_UNAVAILABLE');
        await expect(w.openResource('@project/demo/detach/missing')).rejects.toThrow('MOUNT_NOT_FOUND');
        expect(open).not.toHaveBeenCalled();
    } finally {await f.workbench.destroy();}
});

it('revisits a retained Session tab without a workbench manifest read', async () => {
    const f = setup();
    f.repository.getManifest.mockImplementation(async (id: string) => ({id, title: 'Session', folder: '/p', currentBranch: 'main'}));
    await f.workbench.start(); await f.workbench.openResource('s?branch=main'); await f.workbench.openResource('t?branch=main');
    f.repository.getManifest.mockClear();
    try {
        await f.workbench.openResource('s');
        expect(f.repository.getManifest).not.toHaveBeenCalled();
        expect(f.workbench.getActiveResourceId()).toBe('s?branch=main');
    } finally { await f.workbench.destroy(); }
});

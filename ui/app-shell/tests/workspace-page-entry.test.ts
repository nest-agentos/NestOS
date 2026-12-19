// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {cleanupGroup} from '../src/lifecycle/cleanup-group';
import {pageEntries, type PageHost} from '../src/workspaces/page-entry';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('../src/core/Workbench', () => {loaded('file-workbench'); return {};});
vi.mock('../src/superadmin/managed-session', () => {loaded('management'); return {};});
vi.mock('../src/superadmin/workbench-panels', () => {loaded('confirmations'); return {};});
vi.mock('../src/superadmin/BlackboardView', () => {loaded('blackboard'); return {};});
vi.mock('../src/rooms/workflow-family', () => {loaded('workflows'); return {};});
vi.mock('../src/rooms/workflow-session', () => {loaded('cards'); return {};});
vi.mock('../src/projects/session-monitor', () => {loaded('monitor'); return {};});
vi.mock('../src/ThemeService', () => ({themeService: {}}));
vi.mock('@nestos/kanban-ui', () => {loaded('kanban'); return {};});
vi.mock('../src/mail/workspace', () => {loaded('mail'); return {};});
vi.mock('../src/digital-twin', () => {loaded('twin'); return {};});
vi.mock('../src/browser/question-tutor', () => {loaded('tutor'); return {};});
vi.mock('../src/browser/study-workspace', () => {loaded('study'); return {};});
vi.mock('../src/browser/conversion/questions/entry', () => {loaded('book'); return {};});
vi.mock('../src/configuration/settings-access', () => {loaded('settings'); return {};});
afterEach(() => {document.body.replaceChildren();});

it('imports the shell and one page without evaluating unrelated workspace features', async () => {
    await import('../src/bootstrap');
    const {preloadProjectWorkspace} = await import('../src/startup');
    await preloadProjectWorkspace();
    expect(loaded).not.toHaveBeenCalled();
    await pageEntries.calendar!.load();
    expect(loaded).not.toHaveBeenCalled();
    await pageEntries.mail!.load();
    expect(loaded.mock.calls).toEqual([['mail']]);
});

it.each([false, true])('resolves calendar connection names only for account sources (account=%s)', async account => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const lifetime = cleanupGroup(), snapshot = vi.fn(async () => ({connections: [{id: 'a', name: 'Personal'}]}));
    const {bindApplicationBackend} = await import('@nestos/app-core/host');
    const backend = bindApplicationBackend({vfs: manager, kernel: {}, toolPackages: {connections: {snapshot}}} as never);
    const toolboxView = vi.fn(), dispose = vi.fn(), calendarView = vi.fn(async () => {
        const view = await backend.calendarView();
        return {...view, dispose: async () => {dispose(); await view.dispose();}};
    });
    try {
        const files = await manager.openFileSystem('/home/admin/calendar');
        await files.driver.createDirectory({name: 'events', recursive: true});
        await files.driver.createFile({name: '.calendar-source.json', parentPath: '/events',
            content: JSON.stringify({format: 'nestos.calendar-source', version: 1, name: 'Work', ...(account && {account: 'a'})})});
        const sidebar = document.createElement('aside'), editor = document.createElement('main');
        document.body.append(sidebar, editor);
        const {createPage} = await pageEntries.calendar!.load();
        const page = await createPage({sidebar, editor, workspaceName: 'calendar', services: {vfs: manager},
            backend: {toolboxView, calendarView}, navigate: vi.fn(), selected: vi.fn(), own: lifetime.own} as unknown as PageHost);
        lifetime.own(page.dispose);
        expect(calendarView).toHaveBeenCalledOnce();
        await page.workbench.start();
        expect(sidebar.textContent).toContain(account ? 'Personal · Work' : 'Work');
        expect(toolboxView).not.toHaveBeenCalled();
        expect(snapshot).toHaveBeenCalledTimes(account ? 1 : 0);
        await lifetime.close();
        expect(dispose).toHaveBeenCalledOnce();
    } finally {await lifetime.close(); await manager.dispose();}
});

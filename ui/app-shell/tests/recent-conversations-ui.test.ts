// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { SessionRepository } from '@nestos/llm-session';
import { DirectoryMountService, ProjectService, SessionFilesService } from '@nestos/app-core';
import { conversationResourcePath, folderBrowserPath, projectConversationsPath, resolveBrowserTarget } from '@nestos/app-contracts';
import type {SuperadminPort, SuperadminSessionArchiveRequest, SuperadminSessionArchiveResult, SuperadminSessionSummary} from '@nestos/app-contracts/superadmin';
import { createTestWorkbench } from './helpers/application';

it('keeps ten sidebar sessions and opens a larger paged view when More is clicked', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    const project = await projects.create('Many'), group = await projects.sessionFolder(project);
    let oldId = '';
    const createdAt = Date.UTC(2026, 10, 1);
    const now = vi.spyOn(Date, 'now');
    try {
        for (let i = 0; i < 70; i++) {
            now.mockReturnValue(createdAt + i);
            const id = await projects.sessions.create(`Session ${i}`, group);
            if (i) continue;
            oldId = id;
            await repository.writeDocument(id, 'round-searchable.json', JSON.stringify({id: 'searchable', sessionId: id, historyParentIds: [], input: [{role: 'user', content: 'older user needle'}], output: [], createdAt: 1, status: 'completed', origin: 'user'}));
            await repository.updateManifest(id, {currentHead: 'searchable', branches: {main: 'searchable'}});
        }
    } finally { now.mockRestore(); }
    const navigateTo = vi.fn(async () => {});
    const sidebar = document.createElement('aside'), main = document.createElement('main'); document.body.append(sidebar, main);
    const path = folderBrowserPath(project.path), kernel = {onChanged: () => () => {}, async *listSessions() {}};
    const workbench = createTestWorkbench({sidebar, container: main, repository, files, projects, directoryMounts: mounts, kernel: kernel as never,
        uiPersistence: {load: () => ({expandedFolderIds: [path]}), save() {}}, factory: async () => ({destroy() {}, navigateTo}) as never, onSelect() {}});
    const sessionRows = () => [...sidebar.querySelectorAll<HTMLElement>('[data-item-id]')].filter(row => resolveBrowserTarget(row.dataset.itemId!).kind === 'session');
    const panel = () => main.querySelector<HTMLElement>('.workbench-tabs__panel:not([hidden])')!;
    try {
        await workbench.start(); await vi.waitFor(() => expect(sessionRows()).toHaveLength(10));
        const latest = sessionRows().find(row => row.textContent?.includes('Session 69'));
        const timeDetails = latest?.querySelector('.vfs-node-item__time-details');
        expect(timeDetails?.textContent).toContain('创建时间');
        expect(timeDetails?.textContent).toContain('最后活动');
        expect(timeDetails?.querySelector('time')?.dateTime).toBe(new Date(createdAt + 69).toISOString());
        const more = [...sidebar.querySelectorAll<HTMLElement>('[data-item-id]')].find(row => resolveBrowserTarget(row.dataset.itemId!).kind === 'project-conversations' && row.textContent?.includes('更多会话'))!;
        expect(more).toBeDefined(); more.querySelector<HTMLElement>('.vfs-node-item__title')!.click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe(projectConversationsPath(project.path)));
        await vi.waitFor(() => expect(panel().querySelectorAll('[data-resource-id]')).toHaveLength(51));
        expect(sessionRows()).toHaveLength(10); expect(sidebar.textContent).toContain('Session 69'); expect(sidebar.textContent).not.toContain('Session 0');
        const search = panel().querySelector<HTMLInputElement>('input[type=search]')!;
        search.value = '0 Session'; search.dispatchEvent(new Event('input'));
        await vi.waitFor(() => expect(panel().querySelectorAll('.project-search__result')).toHaveLength(7));
        expect([...panel().querySelectorAll('.project-search__result')].some(row => row.querySelector('strong')?.textContent === 'Session 0 · NestOS')).toBe(true);
        expect(panel().querySelector('table')!.hidden).toBe(true); expect(sessionRows()).toHaveLength(10);
        search.value = ''; search.dispatchEvent(new Event('input'));
        expect(panel().querySelector('table')!.hidden).toBe(false);
        const older = panel().querySelectorAll<HTMLElement>('[data-resource-id]')[20]!;
        older.querySelector<HTMLButtonElement>('[data-action="favorite-toggle"]')!.click();
        await vi.waitFor(async () => expect(await projects.favorites.list(project.project.id)).toHaveLength(1));
        await workbench.refresh();
        panel().querySelector<HTMLElement>(`[data-resource-id="${older.dataset.resourceId}"]`)!.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true}));
        await vi.waitFor(() => expect(document.querySelector('.vfs-context-menu [aria-label="取消收藏"]')).not.toBeNull());
        expect(sessionRows()).toHaveLength(10); document.body.click();
        const next = [...panel().querySelectorAll<HTMLElement>('[data-resource-id]')].find(row => resolveBrowserTarget(row.dataset.resourceId!).kind === 'project-conversations')!;
        const nextPath = conversationResourcePath(next.dataset.resourceId!); next.querySelector<HTMLButtonElement>('.workbench-directory__name')!.click();
        await vi.waitFor(() => expect(workbench.getActiveResourceId()).toBe(nextPath));
        await vi.waitFor(() => expect(panel().querySelectorAll('[data-resource-id]')).toHaveLength(20));
        expect(sessionRows()).toHaveLength(10); expect(panel().textContent).toContain('Session 0');
        const contentSearch = panel().querySelector<HTMLInputElement>('input[type=search]')!;
        const scope = panel().querySelector('select')!; scope.value = 'session-prompt'; scope.dispatchEvent(new Event('change'));
        contentSearch.value = 'older user needle'; contentSearch.dispatchEvent(new Event('input'));
        await vi.waitFor(() => expect(panel().querySelector('.project-search__result')?.textContent).toContain('older user needle'));
        const openMatch = vi.spyOn(workbench as never as {openSearchMatch(...args: unknown[]): Promise<void>}, 'openSearchMatch');
        panel().querySelector<HTMLButtonElement>('.project-search__result')!.click();
        await openMatch.mock.results[0].value;
        await vi.waitFor(() => expect(navigateTo).toHaveBeenCalledWith({elementId: 'round-searchable-user'}));
        expect(workbench.getActiveResourceId()).toBe(oldId + '?branch=main');
        const sessionPanel = panel();
        expect(main.querySelector(`[data-tab-id="${oldId}"]`)).not.toBeNull();
        await workbench.openResource(projectConversationsPath(project.path));
        expect(sessionPanel.isConnected).toBe(true);
        expect(sessionPanel.hidden).toBe(true);
        await workbench.openResource(oldId);
        expect(panel()).toBe(sessionPanel);
    } finally {await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); sidebar.remove(); main.remove();}
});

it('updates the management directory after archive and delete receipts without replacing its scroll container', async () => {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}), root = await manager.openFileSystem('/');
    const repository = new SessionRepository(root); await repository.init();
    const files = new SessionFilesService(root); await files.initialize();
    const mounts = new DirectoryMountService(root, files); await mounts.init();
    const projects = new ProjectService(root, repository, mounts, files); await projects.ensureStartup();
    projects.canViewManagementProject = () => true;
    const project = await projects.ensureManagementProject();
    const sessions = new Map<string, SuperadminSessionSummary>();
    for (const title of ['Archive', 'Delete', 'Keep']) {
        const id = await repository.createSession(title, project.path + '/@sessions');
        sessions.set(id, {sessionId: id, title, ownerId: 'admin', createdAt: 1, updatedAt: 1});
    }
    const [archiveId, deleteId] = [...sessions.keys()];
    const setSessionsArchived = vi.fn(async ({operationId, sessionIds}: SuperadminSessionArchiveRequest): Promise<SuperadminSessionArchiveResult> => {
        for (const id of sessionIds) sessions.get(id)!.archivedAt = 2;
        return {operationId, items: sessionIds.map(sessionId => ({sessionId, status: 'succeeded', archivedAt: 2}))};
    });
    const deleteSession = vi.fn(async (id: string) => {sessions.delete(id);});
    const port = {capabilities: async () => ({canView: true, canOperate: true, isAdmin: true}), deleteSession, setSessionsArchived,
        listSessions: async () => [...sessions.values()], openSession: async (id: string) => sessions.get(id)} as unknown as SuperadminPort;
    const sidebar = document.createElement('aside'), main = document.createElement('main'); document.body.append(sidebar, main);
    const kernel = {onChanged: () => () => {}, async *listSessions() {}};
    const workbench = createTestWorkbench({sidebar, container: main, repository, files, projects, directoryMounts: mounts,
        kernel: kernel as never, management: {port, canOperate: false, isAdmin: false}, uiPersistence: {load: () => ({}), save() {}},
        factory: async () => ({destroy() {}}) as never, onSelect() {}});
    const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const row = (id: string) => [...main.querySelectorAll<HTMLElement>('[data-resource-id]')].find(node => {
        const target = resolveBrowserTarget(node.dataset.resourceId!);
        return target.kind === 'session' && target.sessionId === id;
    });
    const selectAction = async (id: string, action: string) => {
        row(id)!.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true}));
        const selector = `.vfs-context-menu button[data-action="${action}"]`;
        await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
        document.querySelector<HTMLButtonElement>(selector)!.click();
        await vi.waitFor(() => expect(document.querySelector(selector)).toBeNull());
    };
    try {
        await workbench.start(); await workbench.openResource(projectConversationsPath(project.path));
        const scroll = main.querySelector<HTMLElement>('.session-detail--directory')!;
        scroll.scrollTop = 150;
        setSessionsArchived.mockResolvedValueOnce({operationId: 'failed', items: [{sessionId: archiveId!, status: 'failed', code: 'EACCES'}]});
        await selectAction(archiveId!, 'archive');
        expect(row(archiveId!)).toBeDefined();
        expect(main.querySelector('.session-detail__error[role=alert]:not([hidden])')?.textContent).toContain('EACCES');
        await selectAction(archiveId!, 'archive');
        expect(setSessionsArchived).toHaveBeenLastCalledWith({operationId: expect.any(String), sessionIds: [archiveId], archived: true});
        expect(row(archiveId!)).toBeUndefined();
        await selectAction(deleteId!, 'delete');
        expect(deleteSession).not.toHaveBeenCalled();
        await selectAction(deleteId!, 'delete');
        expect(deleteSession).toHaveBeenCalledExactlyOnceWith(deleteId);
        expect(row(deleteId!)).toBeUndefined();
        expect(main.querySelector('.session-detail--directory')).toBe(scroll);
        expect(scroll.scrollTop).toBe(150);
    } finally {confirm.mockRestore(); await workbench.destroy(); await mounts.dispose(); await files.dispose(); await repository.dispose(); await manager.dispose(); sidebar.remove(); main.remove();}
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollapsibleSection, SegmentedControl, TabBarViewport, renderDetailList } from '@nestos/workbench-ui';
import { WorkbenchTabs } from '../src/workbench/tabs';
import { ProjectQuickSwitcher } from '../src/projects/project-switcher';
import { ProjectScopeFilter } from '../src/projects/project-scope-filter';
import { projectDreamResource } from '../src/projects/navigation-policy';
import { groupSiblingSessions } from '../src/projects/session-grouping';
import { SuperadminWorkspace } from '../src/superadmin/SuperadminWorkspace';
import { folderBrowserPath, remoteSessionPath, roomPath } from '@nestos/app-contracts';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import type { ApplicationBackend, ProjectFolder } from '@nestos/app-contracts/services';
import type { PendingConfirmationRecord, SuperadminOverview, SuperadminPort } from '@nestos/app-contracts/superadmin';
import { navigationTimeDetails, type VFSNodeUI } from '@nestos/vfs-ui';

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

describe('workbench-ui primitives', () => {
    it('renders structured detail lists safely without HTML injection', () => {
        const html = renderDetailList([['Target', '<script>alert(1)</script>'], ['Scope', 'local']]);
        const host = document.createElement('div');
        host.innerHTML = html;
        expect(host.querySelector('dl.workbench-detail-list')).not.toBeNull();
        expect(host.querySelectorAll('dt.workbench-detail-list__term')).toHaveLength(2);
        expect(host.querySelector('dd.workbench-detail-list__value')?.textContent).toBe('<script>alert(1)</script>');
        expect(host.querySelector('script')).toBeNull();
    });

    it('preserves horizontal scroll position across tab-bar rerenders and maps wheel to scrollLeft', () => {
        const bar = document.createElement('div');
        Object.defineProperty(bar, 'clientWidth', { value: 200, configurable: true });
        Object.defineProperty(bar, 'scrollWidth', { value: 600, configurable: true });
        document.body.append(bar);
        const viewport = new TabBarViewport(bar);
        try {
            bar.scrollLeft = 140;
            viewport.preserveScroll(() => {
                bar.replaceChildren(document.createElement('div'));
                bar.scrollLeft = 0;
            });
            expect(bar.scrollLeft).toBe(140);

            const wheel = new WheelEvent('wheel', { deltaY: 50, deltaX: 0, cancelable: true });
            bar.dispatchEvent(wheel);
            expect(bar.scrollLeft).toBe(190);
            expect(wheel.defaultPrevented).toBe(true);
        } finally {
            viewport.destroy();
        }
    });
});

describe('WorkbenchTabs UX improvements', () => {
    function fixture() {
        const container = document.createElement('div');
        document.body.append(container);
        const tabs = new WorkbenchTabs(container, {
            activate: async id => { tabs.activate(id); },
            dispose: async () => {},
            empty: () => {},
            error: () => {},
        });
        return { container, tabs };
    }

    it('closes a tab on middle-click and supports closing other tabs via context menu', async () => {
        const { container, tabs } = fixture();
        try {
            await tabs.open('a', 'Alpha', false);
            await tabs.open('b', 'Beta', false);
            await tabs.open('c', 'Gamma', false);
            const middle = container.querySelector<HTMLElement>('[data-tab-id="b"]')!;
            middle.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
            await vi.waitFor(() => expect(tabs.get('b')).toBeUndefined());

            const keep = container.querySelector<HTMLElement>('[data-tab-id="c"]')!;
            keep.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
            const menu = document.body.querySelector<HTMLElement>('.workbench-tab-menu');
            expect(menu).not.toBeNull();
            const buttons = [...menu!.querySelectorAll<HTMLButtonElement>('button')];
            buttons.find(btn => btn.textContent?.includes('其他') || btn.textContent?.toLowerCase().includes('other'))!.click();
            await vi.waitFor(() => expect(tabs.get('a')).toBeUndefined());
            expect(tabs.get('c')).toBeDefined();
        } finally {
            await tabs.destroy();
        }
    });

    it('preserves opened list scrollTop across rerenders', async () => {
        const { tabs } = fixture();
        try {
            await tabs.open('a', 'Alpha', false);
            await tabs.open('b', 'Beta', false);
            const content = tabs.opened.querySelector<HTMLElement>('.vfs-drawer__content')
                ?? tabs.opened.querySelector<HTMLElement>('[data-opened-id]')!.parentElement!;
            content.scrollTop = 120;
            tabs.title('a', 'Alpha Renamed');
            expect(content.scrollTop).toBe(120);
        } finally {
            await tabs.destroy();
        }
    });
});

describe('ProjectQuickSwitcher and ProjectScopeFilter', () => {
    const makeProject = (id: string, name: string): ProjectFolder => ({
        path: `/projects/${id}`,
        name,
        displayName: name,
        project: { id, name, kind: 'local' } as unknown as ProjectFolder['project'],
    });

    it('filters projects by query, supports pinning and selects via click', async () => {
        const selected = vi.fn(async () => {});
        const switcher = new ProjectQuickSwitcher({
            select: selected,
            createProject: async () => {},
            label: p => p.displayName ?? p.name,
        });
        document.body.append(switcher.trigger);
        if (!HTMLDialogElement.prototype.showModal) {
            HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
            HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
        }
        try {
            switcher.update([makeProject('alpha', 'Alpha App'), makeProject('beta', 'Beta Service')], '/');
            switcher.trigger.click();
            const dialog = document.body.querySelector<HTMLDialogElement>('.workbench-project-switcher')!;
            expect(dialog).not.toBeNull();
            const search = dialog.querySelector<HTMLInputElement>('.workbench-project-switcher__search')!;
            search.value = 'beta';
            search.dispatchEvent(new Event('input'));
            const items = dialog.querySelectorAll<HTMLButtonElement>('.workbench-project-switcher__item');
            expect(items).toHaveLength(1);
            items[0].click();
            expect(selected).toHaveBeenCalledWith(folderBrowserPath('/projects/beta'));
        } finally {
            switcher.destroy();
        }
    });

    it('toggles CollapsibleSection with count badge and switches SegmentedControl items', () => {
        const toggled = vi.fn();
        const section = new CollapsibleSection({ title: '全局收藏', expanded: false, count: 3, onToggle: toggled });
        document.body.append(section.element);
        expect(section.body.hidden).toBe(true);
        expect(section.element.querySelector('.workbench-collapsible__count')?.textContent).toBe('3');
        section.toggleButton.click();
        expect(section.expanded).toBe(true);
        expect(section.body.hidden).toBe(false);
        expect(toggled).toHaveBeenCalledWith(true);
        section.destroy();

        const switched = vi.fn();
        const seg = new SegmentedControl<'sessions' | 'swarms' | 'files' | 'dream'>({
            label: 'Views',
            value: 'sessions',
            items: [{ id: 'sessions', label: '会话' }, { id: 'swarms', label: '蜂群' }, { id: 'files', label: '文件' }, { id: 'dream', label: '梦境' }],
            onChange: switched,
        });
        document.body.append(seg.element);
        const buttons = seg.element.querySelectorAll<HTMLButtonElement>('button');
        expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
        buttons[1].click();
        expect(seg.value).toBe('swarms');
        expect(switched).toHaveBeenCalledWith('swarms');
        seg.destroy();
    });

    it('filters project navigation nodes by sessions, swarms, files and dream scopes (defaulting to sessions)', () => {
        const changed = vi.fn();
        const filter = new ProjectScopeFilter(changed);
        filter.setVisible(true, true, true);
        expect([...filter.element.querySelectorAll('button')].map(btn => btn.textContent)).toEqual(['会话', '蜂群', '文件', '梦境']);
        const root = folderBrowserPath('/projects/x1');
        const dreamId = projectDreamResource('x1');
        const swarmId = roomPath('x1', '00000000-0000-4000-8000-000000000001');
        const node = (id: string): VFSNodeUI => ({
            id, parentId: root, version: '1', kind: 'file', type: 'file',
            metadata: { path: id, parentPath: root, title: id, tags: [], createdAt: '', lastModified: '', custom: {} },
        });
        const items = [
            node(`${root}/@files`),
            node(`${root}/folder:%40sessions/s1`),
            node(swarmId),
            node(dreamId),
        ];
        expect(filter.value).toBe('sessions');
        expect(filter.filter(items).map(i => i.id)).toEqual([`${root}/folder:%40sessions/s1`]);
        filter.select('swarms');
        expect(filter.filter(items).map(i => i.id)).toEqual([swarmId]);
        filter.select('files');
        expect(filter.filter(items).map(i => i.id)).toEqual([`${root}/@files`]);
        filter.select('dream');
        expect(filter.filter(items).map(i => i.id)).toEqual([dreamId]);
        expect(changed).toHaveBeenCalledTimes(3);
        filter.select('swarms');
        filter.setVisible(true, true, false);
        expect(filter.value).toBe('sessions');
        expect(filter.element.querySelector<HTMLButtonElement>('[data-project-scope="swarms"]')?.hidden).toBe(true);
    });

    it('groups spawned Codex sessions across multiple levels and keeps valid timestamps', () => {
        const folder = '/projects/x1';
        const parentId = remoteSessionPath(folder, 'codex', 'parent-1');
        const childEuler = remoteSessionPath(folder, 'codex', 'child-euler');
        const childOhm = remoteSessionPath(folder, 'codex', 'child-ohm');
        const grandchild = remoteSessionPath(folder, 'codex', 'grandchild');
        const standalone = remoteSessionPath(folder, 'codex', 'other-1');
        const makeNode = (id: string, title: string, modified: string, custom: Record<string, unknown> = {}): VFSNodeUI => ({
            id, parentId: folderBrowserPath(folder), version: '1', kind: 'file', type: 'file',
            metadata: { path: id, parentPath: folderBrowserPath(folder), title, tags: [], createdAt: modified, lastModified: modified, custom },
        });
        const grouped = groupSiblingSessions([
            makeNode(parentId, '提交并部署代码', '2026-12-03T12:00:00.000Z'),
            makeNode(childEuler, '⬡ 提交并部署代码· Euler', '2026-12-03T11:50:00.000Z', {
                remoteParentSessionId: 'other-1', remoteSubagent: { parentSessionId: 'parent-1', nickname: 'Euler', parentTitle: '提交并部署代码' },
            }),
            makeNode(childOhm, '⬡ 提交并部署代码· Ohm', '2026-12-03T11:55:00.000Z', {
                remoteSubagent: { parentSessionId: 'parent-1', nickname: 'Ohm', parentTitle: '提交并部署代码' },
            }),
            makeNode(grandchild, '⬡Gauss', '2026-12-03T11:57:00.000Z', {
                remoteSubagent: { parentSessionId: 'child-euler', nickname: 'Gauss' },
            }),
            makeNode(standalone, '独立会话', '2026-12-03T10:00:00.000Z'),
        ]);
        expect(grouped.map(n => n.id)).toEqual([parentId, standalone]);
        expect(grouped[0].children?.map(c => c.metadata.title)).toEqual(['Ohm', 'Euler']);
        expect(grouped[0].children?.[1].children?.map(c => [c.id, c.parentId, c.metadata.title])).toEqual([[grandchild, childEuler, 'Gauss']]);

        const foreign = makeNode(remoteSessionPath('/projects/another', 'codex', 'foreign'), '⬡Foreign', '2026-12-03T11:57:00.000Z', {
            remoteSubagent: {parentSessionId: 'parent-1', nickname: 'Foreign'},
        });
        const parent = makeNode(parentId, '提交并部署代码', '2026-12-03T12:00:00.000Z');
        expect(groupSiblingSessions([parent, foreign])).toEqual([parent, foreign]);

        const sentinelDetails = navigationTimeDetails({ createdAt: 0, modifiedAt: 0 });
        expect(sentinelDetails).toEqual([]);
        const validDetails = navigationTimeDetails({ createdAt: '2026-12-02T11:17:00.000Z', modifiedAt: '2026-12-03T06:00:00.000Z' });
        expect(validDetails).toHaveLength(2);
    });
});

describe('SuperadminWorkspace UX improvements', () => {
    it('retains the active session editor when switching to resources and back, and toggles confirmation dock', async () => {
        const sidebar = document.createElement('div');
        const editor = document.createElement('div');
        document.body.append(sidebar, editor);
        const destroy = vi.fn(async () => {});
        const createChatEditor = vi.fn(async (mount: HTMLElement) => {
            mount.innerHTML = '<div data-kept-editor="true">Editor</div>';
            return { destroy };
        });
        const confirmation: PendingConfirmationRecord = {
            requestId: 'req-ux', operationId: 'op-ux', action: 'schedule.pause', initiatorId: 'admin',
            sessionId: 'sa-1', summary: 'Pause job', impact: 'Pauses job', digest: 'd', authorizationRevision: 1,
            isBatch: false, items: [{ operationId: 'op-ux', target: { kind: 'schedule', scope: 'user:admin', id: 's1' }, expectedRevisions: {}, status: 'pending' }],
            params: { reason: 'maintenance' }, status: 'pending', createdAt: 100, expiresAt: Date.now() + 60_000,
        };
        const overviewData: SuperadminOverview = {
            capabilities: { canView: true, canOperate: true, isAdmin: true, authorizationRevision: 1 },
            health: { ready: true, mode: 'multi-user', version: 'test', uptimeMs: 10 },
            sessions: [{ sessionId: 'sa-1', ownerId: 'admin', title: 'SA 1', createdAt: 1, updatedAt: 2, lastResponseAt: 2, isDraft: false }],
            resources: { items: [], totalCount: 0, countExact: true, scanned: 0, complete: true, authorizationRevision: 1 },
            schedules: [], recentRuns: [], pendingConfirmations: [confirmation],
        };
        const superadmin = {
            overview: vi.fn(async () => overviewData),
            onChange: vi.fn(() => () => {}),
            listConfirmations: vi.fn(async () => [confirmation]),
            listResources: vi.fn(async () => overviewData.resources),
        } as unknown as SuperadminPort;
        const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
        const fs = await manager.openFileSystem('/');
        const manifest = {id: 'sa-1', title: 'SA 1', currentBranch: 'main'};
        const backend = {
            openManagementSession: vi.fn(async () => ({
                view: {manifest, context: {fs}, dispose: async () => {}},
                initial: {sessionId: manifest.id, manifest},
                confirmations: [confirmation],
            })),
        } as unknown as ApplicationBackend;

        const ws = new SuperadminWorkspace({ sidebar, editor, superadmin, backend, createChatEditor: createChatEditor as never });
        try {
            await ws.start('sa-1');
            expect(createChatEditor).toHaveBeenCalledTimes(1);
            expect(destroy).not.toHaveBeenCalled();

            // Toggle confirmation dock collapse/expand
            const toggle = editor.querySelector<HTMLButtonElement>('[data-sa-confirm-toggle]')!;
            expect(toggle.getAttribute('aria-expanded')).toBe('true');
            toggle.click();
            expect(editor.querySelector<HTMLButtonElement>('[data-sa-confirm-toggle]')!.getAttribute('aria-expanded')).toBe('false');

            // Switch to resources tab and back to sessions: editor must NOT be destroyed
            await ws.openResource('resources');
            expect(destroy).not.toHaveBeenCalled();
            expect(editor.querySelector('[data-sa-pane="resources"] [data-res-chip="project"]')).not.toBeNull();
            await ws.openResource('sa-1');
            expect(createChatEditor).toHaveBeenCalledTimes(1);
            expect(editor.querySelector('[data-kept-editor="true"]')).not.toBeNull();
        } finally {
            await ws.destroy();
            await manager.dispose();
        }
    });
});

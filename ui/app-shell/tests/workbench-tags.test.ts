// @vitest-environment jsdom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {folderBrowserPath, roomChainPath, roomPath} from '@nestos/app-contracts';
import {CollapsibleSection, TagChipBar, TagEditorPopover} from '@nestos/ui-common';
import type {ProjectFolder, RecentProjectSession, RoomSummary, WorkbenchTagPage, WorkbenchTagQuery} from '@nestos/app-contracts/services';
import {ResourceTagStore, resourceTagKey} from '../src/projects/resource-tags';
import {
    TAG_ID_ALL,
    TAG_ID_ALL_PROJECTS,
    TAG_ID_UNTAGGED,
    buildTagChips,
    buildTaggedEntries,
    filterTaggedEntries,
    invertProjectSelection,
    projectTagId,
    toggleTagSelection,
    userTagId,
} from '../src/projects/tag-workbench-index';
import {TagDrawer} from '../src/projects/TagDrawer';
import {WorkflowFamilyList} from '../src/rooms/workflow-family';
import {openBulkResourceTagEditor, openResourceTagEditor} from '../src/projects/tag-editor-dialog';
import {WorkbenchSidebar} from '../src/workbench/sidebar';
import {FavoritesDrawer} from '../src/projects/FavoritesDrawer';
import {ProjectQuickSwitcher} from '../src/projects/project-switcher';
import {fileFirst} from '../src/projects/navigation-policy';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {compactParentPath, displayRelativePath} from '../src/projects/path-display';

function createMemoryBackend() {
    const docs: Record<string, unknown> = {};
    return {
        docs,
        readUiDocuments: vi.fn(async (names: readonly string[]) => {
            const out: Record<string, unknown> = {};
            for (const name of names) if (name in docs) out[name] = structuredClone(docs[name]);
            return out;
        }),
        writeUiDocuments: vi.fn(async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) docs[k] = structuredClone(v);
        }),
    };
}

function makeProject(id: string, name: string): ProjectFolder {
    return {
        name,
        displayName: name,
        path: `/${id}`,
        project: {id, name, createdAt: 1, updatedAt: 1},
    } as ProjectFolder;
}

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
});

it('appends tag pages and ignores a continuation superseded by a new search', async () => {
    const backend = createMemoryBackend();
    const row = (id: string) => ({key: 'session:' + id, path: '/' + id, kind: 'session' as const,
        title: id, tags: [], activityAt: 1, projectId: 'p', projectName: 'Project'});
    let finishOldPage!: (page: WorkbenchTagPage) => void;
    const readPage = vi.fn(async (query: WorkbenchTagQuery): Promise<WorkbenchTagPage> => {
        if (query.query) return {rows: [row(query.query)], failures: []};
        if (query.cursor === 'last') return new Promise(resolve => {finishOldPage = resolve;});
        if (query.cursor === 'next') return {rows: [row('second')], failures: [], cursor: 'last'};
        return {rows: [row('first')], failures: [], cursor: 'next'};
    });
    const drawer = new TagDrawer({store: new ResourceTagStore(backend), projects: async () => [], showDream: false,
        open: async () => {}, report: error => {throw error;}, readPage});
    document.body.append(drawer.element);
    try {
        drawer.setVisible(true);
        drawer.setExpanded(true);
        const list = drawer.element.querySelector('.workbench-tags-drawer__list')!;
        await vi.waitFor(() => expect(list.querySelectorAll('.workbench-tag-row')).toHaveLength(1));
        list.dispatchEvent(new Event('scroll'));
        await vi.waitFor(() => expect(list.querySelectorAll('.workbench-tag-row')).toHaveLength(2));
        list.querySelector<HTMLButtonElement>('.workbench-tags-drawer__more-rows')!.click();
        const input = drawer.element.querySelector<HTMLInputElement>('input[type=search]')!;
        input.value = '数字分身';
        input.dispatchEvent(new Event('input'));
        await vi.waitFor(() => expect(list.textContent).toContain('数字分身'));
        finishOldPage({rows: [row('obsolete')], failures: []});
        await Promise.resolve();
        expect(list.textContent).not.toMatch(/first|second|obsolete/);
        expect(readPage.mock.calls.map(([query]) => query.cursor)).toEqual([undefined, 'next', 'last', undefined]);
        expect(backend.readUiDocuments).not.toHaveBeenCalled();
    } finally {drawer.destroy();}
});

it('requests existing direct children only for the active expanded row without a second family read', async () => {
    const row = (id: string) => ({key: 'session:' + id, path: '/' + id, kind: 'session' as const, title: id,
        tags: [], activityAt: 1, projectId: 'p', projectName: 'Project', hasChildren: true});
    const readPage = vi.fn(async (query: WorkbenchTagQuery) => ({
        rows: [{...row('parent'), ...(query.expandedSessionKey && {children: [row('child')]})}], failures: [],
    }));
    const drawer = new TagDrawer({store: new ResourceTagStore(createMemoryBackend()), projects: async () => [], showDream: false,
        open: vi.fn(), report: error => {throw error;}, readPage});
    document.body.append(drawer.element);
    try {
        drawer.setActiveSession('parent');
        drawer.setVisible(true);
        drawer.setExpanded(true);
        const toggles = () => drawer.element.querySelectorAll<HTMLButtonElement>('.workbench-tag-family__toggle');
        await vi.waitFor(() => expect(toggles()).toHaveLength(2));
        expect(readPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({expandedSessionKey: 'session:parent'}));
        toggles()[0]!.click();
        drawer.invalidate();
        await vi.waitFor(() => expect(toggles()).toHaveLength(1));
        expect(readPage).toHaveBeenCalledTimes(2);
        expect(readPage.mock.calls[1]![0].expandedSessionKey).toBeUndefined();
    } finally {drawer.destroy();}
});

it('expands only the opened session and its ancestors while keeping the root count', async () => {
    const row = (id: string, hasChildren = false) => ({key: 'session:' + id, path: '/' + id, kind: 'session' as const,
        title: id, tags: [], createdAt: Date.UTC(2026, 0, 1), activityAt: Date.UTC(2026, 0, 2), projectId: 'p', projectName: 'Project', hasChildren});
    const readPage = vi.fn(async (query: WorkbenchTagQuery) => ({
        rows: query.familyParent?.path === '/child' ? [row('grandchild')] : query.familyParent ? [row('child', true)] : [row('parent', true)],
        failures: [],
    }));
    const open = vi.fn(async () => {});
    const drawer = new TagDrawer({store: new ResourceTagStore(createMemoryBackend()), projects: async () => [], showDream: false,
        open, report: error => {throw error;}, readPage});
    document.body.append(drawer.element);
    try {
        drawer.setVisible(true); drawer.setExpanded(true);
        const toggles = () => drawer.element.querySelectorAll<HTMLButtonElement>('.workbench-tag-family__toggle');
        await vi.waitFor(() => expect(toggles()).toHaveLength(1));
        expect(readPage).toHaveBeenCalledTimes(1);
        expect(toggles()[0]!.previousElementSibling?.textContent).toBe('parent');
        expect(drawer.element.querySelectorAll('.workbench-tag-row time')).toHaveLength(2);
        expect(toggles()[0]!.getAttribute('aria-expanded')).toBe('false');
        toggles()[0]!.click();
        expect(open).toHaveBeenCalledWith('/parent');
        expect(readPage).toHaveBeenCalledTimes(1);
        drawer.setVisible(false);
        drawer.setActiveSession('parent');
        expect(readPage).toHaveBeenCalledTimes(1);
        drawer.setVisible(true);
        await vi.waitFor(() => expect(toggles()).toHaveLength(2));
        expect(toggles()[0]!.getAttribute('aria-expanded')).toBe('true');
        expect(toggles()[1]!.previousElementSibling?.textContent).toBe('child');
        expect(drawer.element.textContent).not.toContain('grandchild');
        drawer.setActiveSession('child');
        expect(toggles()[0]!.getAttribute('aria-expanded')).toBe('true');
        await vi.waitFor(() => expect(drawer.element.textContent).toContain('grandchild'));
        expect(drawer.element.textContent).toContain('已显示全部 1 项');
        drawer.setActiveSession('parent');
        expect(toggles()[1]!.getAttribute('aria-expanded')).toBe('false');
        drawer.setActiveSession('other');
        expect(toggles()[0]!.getAttribute('aria-expanded')).toBe('false');
        drawer.setActiveSession('child');
        expect(Array.from(toggles(), button => button.getAttribute('aria-expanded'))).toEqual(['true', 'true']);
        expect(readPage.mock.calls.map(([query]) => query.familyParent?.path)).toEqual([undefined, '/parent', '/child']);
    } finally {drawer.destroy();}
});

describe('TagDrawer row activation', () => {
    const paths = {
        session: folderBrowserPath('/p1') + '/s1',
        file: '/p1/docs/report.md',
        swarm: roomChainPath('p1', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'),
    };

    async function mountDrawer(report: (error: unknown) => void = error => {throw error;}) {
        const rows = (['session', 'file', 'swarm'] as const).map((kind, index) => ({
            key: kind + ':' + paths[kind], path: paths[kind], kind, title: kind, projectId: 'p1', projectName: 'Core',
            tags: ['Sprint'], activityAt: Date.UTC(2026, 0, 3 - index),
        }));
        const open = vi.fn(async () => {});
        const readPage = vi.fn(async () => ({rows, failures: []}));
        const backend = createMemoryBackend();
        const drawer = new TagDrawer({
            store: new ResourceTagStore(backend), projects: async () => [makeProject('p1', 'Core')],
            readPage, open, showDream: false, report,
        });
        document.body.append(drawer.element);
        drawer.setVisible(true);
        drawer.setExpanded(true);
        const row = (kind: keyof typeof paths) => drawer.element.querySelector<HTMLElement>(`.workbench-tag-row[data-kind="${kind}"]`)!;
        const selected = () => [...drawer.element.querySelectorAll<HTMLElement>('.workbench-tag-row.is-selected')].map(el => el.dataset.kind);
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(rows.length));
        return {drawer, row, selected, open, readPage, backend};
    }

    it('loads the bulk tag editor on demand and allows retry after a failed load', async () => {
        const report = vi.fn(), load = vi.fn(() => {throw new Error('Editor unavailable');});
        vi.doMock('../src/projects/tag-editor-dialog', load);
        const {drawer, row, backend} = await mountDrawer(report);
        try {
            row('session').querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
            row('file').querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
            const edit = drawer.element.querySelector<HTMLButtonElement>('[data-bulk-action="bulk-edit-tags"]')!;
            expect(backend.readUiDocuments).not.toHaveBeenCalled();
            expect(load).not.toHaveBeenCalled();
            edit.click();
            await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
            expect(load).toHaveBeenCalledOnce();
            expect(document.querySelector('.workbench-tag-editor-overlay')).toBeNull();
            vi.doUnmock('../src/projects/tag-editor-dialog');
            edit.click();
            await vi.waitFor(() => expect(document.querySelector('.workbench-tag-editor__input')).not.toBeNull());
            expect(backend.readUiDocuments).toHaveBeenCalledOnce();
            document.querySelector<HTMLElement>('.workbench-tag-editor-overlay')!.click();
        } finally {vi.doUnmock('../src/projects/tag-editor-dialog'); drawer.destroy();}
    });

    it('does not open the tag editor after the drawer is destroyed during a tag read', async () => {
        const report = vi.fn();
        const {drawer, row, backend} = await mountDrawer(report);
        let release!: () => void;
        backend.readUiDocuments.mockReturnValueOnce(new Promise(resolve => {release = () => resolve({});}));
        try {
            row('file').querySelector<HTMLButtonElement>('.workbench-tag-row__edit')!.click();
            await vi.dynamicImportSettled();
            expect(backend.readUiDocuments).toHaveBeenCalledOnce();
        } finally {drawer.destroy(); release();}
        await vi.dynamicImportSettled();
        expect(document.querySelector('.workbench-tag-editor-overlay')).toBeNull();
        expect(report).not.toHaveBeenCalled();
    });

    it.each(['session', 'file', 'swarm'] as const)('opens a %s exactly once on title, whitespace or details and exits multi-select', async kind => {
        const {drawer, row, selected, open, readPage} = await mountDrawer();
        try {
            const bar = drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__selection-bar')!;
            const toggle = drawer.element.querySelector<HTMLElement>('[data-action="toggle-bulk-select"]')!;
            for (const target of ['.workbench-tag-row__title', '', '.workbench-tag-row__meta']) {
                const original = row(kind);
                original.querySelector<HTMLElement>('.workbench-tag-row__lead .vfs-node-item__icon')!.click();
                expect(row(kind)).toBe(original);
                expect(selected()).toEqual([kind]);
                expect(bar.hidden).toBe(false);
                expect(open).not.toHaveBeenCalled();
                const current = row(kind);
                (target ? current.querySelector<HTMLElement>(target)! : current).click();
                expect(open).toHaveBeenCalledExactlyOnceWith(paths[kind]);
                expect(selected()).toEqual([]);
                expect(bar.hidden).toBe(true);
                expect(toggle.classList.contains('is-active')).toBe(false);
                expect(drawer.element.querySelector('.workbench-tag-row input:checked')).toBeNull();
                open.mockClear();
            }
            expect(readPage).toHaveBeenCalledOnce();
        } finally {drawer.destroy();}
    });

    it('keeps modified clicks, checkboxes and inline tag actions separate from opening', async () => {
        const {drawer, row, selected, open} = await mountDrawer();
        try {
            const title = (kind: keyof typeof paths) => row(kind).querySelector<HTMLElement>('.workbench-tag-row__title')!;
            title('session').dispatchEvent(new MouseEvent('click', {bubbles: true, ctrlKey: true}));
            expect(selected()).toEqual(['session']);
            title('swarm').dispatchEvent(new MouseEvent('click', {bubbles: true, shiftKey: true}));
            expect(selected()).toEqual(['session', 'file', 'swarm']);
            row('session').querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
            title('file').dispatchEvent(new MouseEvent('click', {bubbles: true, metaKey: true}));
            expect(selected()).toEqual(['swarm']);
            row('file').querySelector<HTMLButtonElement>('.workbench-tag-row__edit')!.click();
            await vi.waitFor(() => expect(document.querySelector('.workbench-tag-editor__input')).not.toBeNull());
            expect(selected()).toEqual(['swarm']);
            expect(open).not.toHaveBeenCalled();
            document.querySelector<HTMLElement>('.workbench-tag-editor__input')!.dispatchEvent(
                new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        } finally {drawer.destroy();}
    });
});

describe('ui-common tag primitives', () => {
    it('renders TagChipBar with overflow toggle, attention dots, and selection', () => {
        const selected: string[] = [];
        const bar = new TagChipBar({
            label: 'Tags',
            maxVisible: 2,
            moreLabel: count => `+${count}`,
            lessLabel: 'Less',
            onSelect: id => selected.push(id),
        });
        bar.update([
            {id: 'a', label: 'Alpha', count: 3, status: 'attention'},
            {id: 'b', label: 'Beta', count: 1},
            {id: 'c', label: 'Gamma', count: 2},
        ], ['a']);
        expect(bar.element.querySelectorAll('.workbench-tag-chip')).toHaveLength(2);
        expect(bar.element.querySelector('.workbench-tag-chip__dot--attention')).not.toBeNull();
        const more = bar.element.querySelector<HTMLButtonElement>('.workbench-tag-chips__more')!;
        expect(more.hidden).toBe(false);
        expect(more.textContent).toBe('+1');
        more.click();
        expect(bar.element.querySelectorAll('.workbench-tag-chip')).toHaveLength(3);
        bar.element.querySelector<HTMLButtonElement>('[data-tag-id="c"]')?.click();
        expect(selected).toEqual(['c']);
        bar.destroy();
    });

    it('preserves TagChipBar leading slot across updates', () => {
        const leading = document.createElement('button');
        leading.className = 'custom-leading';
        const bar = new TagChipBar({label: 'Tags', leading, onSelect: () => {}});
        bar.update([{id: 'all', label: 'All'}], ['all']);
        expect(bar.element.querySelector('.workbench-tag-chips__list')?.firstElementChild).toBe(leading);
        bar.update([{id: 'all', label: 'All'}, {id: 'u', label: 'Untagged'}], ['all']);
        expect(bar.element.querySelector('.workbench-tag-chips__list')?.firstElementChild).toBe(leading);
        bar.destroy();
    });

    it('creates and saves tags in TagEditorPopover via Enter and save button', async () => {
        const saved: string[][] = [];
        const popover = new TagEditorPopover({
            resourceTitle: 'Release Checklist',
            systemTags: ['#NestOS'],
            selectedTags: ['release'],
            availableTags: ['release', 'urgent'],
            labels: {
                title: 'Edit tags',
                placeholder: 'Add tag',
                systemTagsLabel: 'Default',
                selectedTagsLabel: 'Selected',
                suggestionsLabel: 'Suggestions',
                createLabel: tag => `Create ${tag}`,
                emptySuggestions: 'Empty',
                save: 'Save',
                cancel: 'Cancel',
                removeTag: tag => `Remove ${tag}`,
            },
            onSave: tags => { saved.push(tags); },
        });
        popover.open(document.body);
        const input = popover.overlay.querySelector<HTMLInputElement>('.workbench-tag-editor__input')!;
        input.value = '#hotfix';
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
        popover.overlay.querySelector<HTMLButtonElement>('.workbench-tag-editor__button--primary')?.click();
        await Promise.resolve();
        expect(saved).toEqual([['release', 'hotfix']]);
    });

    it('displays attention badge on CollapsibleSection', () => {
        const section = new CollapsibleSection({title: 'Release', count: 4, attentionCount: 2});
        const badge = section.element.querySelector<HTMLElement>('.workbench-collapsible__attention')!;
        expect(badge.hidden).toBe(false);
        expect(badge.textContent).toBe('2');
        section.setAttentionCount(0);
        expect(badge.hidden).toBe(true);
        section.destroy();
    });
});

describe('ResourceTagStore and tag workbench index', () => {
    it('persists tags, pins, renames, and deletes without deleting resources', async () => {
        const backend = createMemoryBackend();
        const store = new ResourceTagStore(backend);
        const roomId = '11111111-1111-4111-8111-111111111111';
        const sessionKey = resourceTagKey(`${folderBrowserPath('/p1')}/s1`)!.key;
        const swarmKey = resourceTagKey(roomPath('p1', roomId))!.key;
        const dreamKey = resourceTagKey('@dream/p1')!.key;

        await store.setTags(sessionKey, [' #Release ', 'release', 'Bugfix']);
        await store.setTags(swarmKey, ['Release']);
        await store.setTags(dreamKey, ['Release']);
        await store.togglePin('Release');
        expect(store.getTags(sessionKey)).toEqual(['Release', 'Bugfix']);
        expect(store.isPinned('release')).toBe(true);

        await store.renameTag('Release', 'v2-launch');
        expect(store.getTags(swarmKey)).toEqual(['v2-launch']);
        expect(store.isPinned('v2-launch')).toBe(true);

        await store.deleteTag('v2-launch');
        expect(store.getTags(swarmKey)).toEqual([]);
        expect(store.getTags(sessionKey)).toEqual(['Bugfix']);
    });

    it('aggregates sessions, swarms, and dreams with default project tags and attention sorting', async () => {
        const backend = createMemoryBackend();
        const store = new ResourceTagStore(backend);
        const projects = [makeProject('p1', 'Core'), makeProject('p2', 'Web')];
        const waitPath = `${folderBrowserPath('/p2')}/s-wait`;
        const sessions: RecentProjectSession[] = [
            {path: `${folderBrowserPath('/p1')}/s-idle`, title: 'Idle Chat', projectId: 'p1', activityAt: 300, phase: 'idle'},
            {path: waitPath, title: 'Need Approval', projectId: 'p2', activityAt: 100, phase: 'waiting-approval'},
            {path: `${folderBrowserPath('/p1')}/s-run`, title: 'Running Job', projectId: 'p1', activityAt: 200, phase: 'running'},
        ];
        const roomId = '11111111-1111-4111-8111-111111111111';
        const rooms = new Map<string, RoomSummary[]>([
            ['p1', [{id: roomId, title: 'Release Swarm', activityAt: 250}]],
        ]);
        await store.setTags(resourceTagKey(waitPath)!.key, ['Launch']);
        await store.setTags(resourceTagKey(roomPath('p1', roomId))!.key, ['Launch']);
        await store.setTags(resourceTagKey('@dream/p1')!.key, ['Launch']);

        const entries = buildTaggedEntries({projects, sessions, roomsByProject: rooms, showDream: true, store});
        expect(entries[0]?.title).toBe('Need Approval');
        expect(entries[1]?.title).toBe('Running Job');

        const launchEntries = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: userTagId('Launch'),
        });
        expect(launchEntries.map(e => e.kind)).toEqual(['session', 'swarm', 'dream']);

        const coreEntries = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: projectTagId('p1'),
        });
        expect(coreEntries.every(e => e.projectId === 'p1')).toBe(true);

        const untagged = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: TAG_ID_UNTAGGED,
        });
        expect(untagged.map(e => e.title)).toContain('Idle Chat');

        // Multi-tag filtering: projects OR together, user/untagged tags OR together, project + tag groups intersect
        const p1AndLaunch = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: TAG_ID_ALL,
            selectedTagIds: [projectTagId('p1'), userTagId('Launch')],
        });
        expect(p1AndLaunch.every(e => e.projectId === 'p1' && e.userTags.includes('Launch'))).toBe(true);
        const launchOrUntagged = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: TAG_ID_ALL,
            selectedTagIds: [userTagId('Launch'), TAG_ID_UNTAGGED],
        });
        expect(launchOrUntagged.map(e => e.title)).toContain('Idle Chat');
        expect(launchOrUntagged.map(e => e.title)).toContain('Need Approval');
        const launchOrMissing = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: TAG_ID_ALL,
            selectedTagIds: [userTagId('Launch'), userTagId('Nonexistent')],
        });
        expect(launchOrMissing.map(e => e.title)).toContain('Need Approval');
        const bothProjects = filterTaggedEntries(entries, {
            query: '', kind: 'all', attentionOnly: 'all', selectedTagId: TAG_ID_ALL,
            selectedTagIds: [projectTagId('p1'), projectTagId('p2')],
        });
        expect(bothProjects.length).toBe(entries.length);
        let picked = toggleTagSelection([], projectTagId('p1'));
        picked = toggleTagSelection(picked, userTagId('Launch'));
        expect(picked).toEqual([projectTagId('p1'), userTagId('Launch')]);
        picked = toggleTagSelection(picked, TAG_ID_UNTAGGED);
        expect(picked).toEqual([projectTagId('p1'), userTagId('Launch'), TAG_ID_UNTAGGED]);
        // Invert projects while preserving user/untagged selection
        picked = invertProjectSelection(picked, [projectTagId('p1'), projectTagId('p2')]);
        expect(picked).toEqual([userTagId('Launch'), TAG_ID_UNTAGGED, projectTagId('p2')]);
        // TAG_ID_ALL clears user/untagged tags while keeping project scope; TAG_ID_ALL_PROJECTS clears projects only
        picked = toggleTagSelection(picked, TAG_ID_ALL);
        expect(picked).toEqual([projectTagId('p2')]);
        picked = toggleTagSelection([projectTagId('p2'), userTagId('Launch')], TAG_ID_ALL_PROJECTS);
        expect(picked).toEqual([userTagId('Launch')]);

        const {userChips, attentionCount, runningCount} = buildTagChips(entries, store, true);
        expect(attentionCount).toBe(1);
        expect(runningCount).toBe(1);
        const launchChip = userChips.find(chip => chip.id === userTagId('Launch'));
        expect(launchChip?.count).toBe(3);
        expect(launchChip?.status).toBe('attention');
    });

    it('opens active sessions for the project chips selected at click time', async () => {
        const showActiveSessions = vi.fn(async () => {});
        const drawer = new TagDrawer({
            store: new ResourceTagStore(createMemoryBackend()), showActiveSessions, showDream: true,
            projects: async () => [makeProject('p1', 'Core'), makeProject('p2', 'Other')],
            open: async () => {}, report: vi.fn(),
        });
        const click = (selector: string) => drawer.element.querySelector<HTMLButtonElement>(selector)!.click();
        try {
            drawer.setVisible(true);
            drawer.setExpanded(true);
            click('[data-action="toggle-filters"]');
            await vi.waitFor(() => expect(drawer.element.querySelector('[data-tag-id="@project:p1"]')).toBeTruthy());
            for (const id of [projectTagId('p1'), projectTagId('p2'), TAG_ID_ALL_PROJECTS]) {
                click(`[data-tag-id="${id}"]`);
                click('[data-action="recent-sessions"]');
            }
            expect(showActiveSessions.mock.calls).toEqual([[['p1']], [['p1', 'p2']], [[]]]);
        } finally {drawer.destroy();}
    });

    it('lazily loads TagDrawer only when visible and expanded, and filters by attention strip', async () => {
        const backend = createMemoryBackend();
        const store = new ResourceTagStore(backend);
        const projects = vi.fn(async () => [makeProject('p1', 'Core')]);
        const s1Path = `${folderBrowserPath('/p1')}/s1`;
        const recentSessions = vi.fn(async () => [
            {path: s1Path, title: 'Approve Deploy', projectId: 'p1', activityAt: 200, phase: 'waiting-approval' as const},
            {path: `${folderBrowserPath('/p1')}/s2`, title: 'Normal Chat', projectId: 'p1', activityAt: 300, phase: 'idle' as const},
        ]);
        const opened: string[] = [];
        const drawer = new TagDrawer({
            store, projects, recentSessions, showDream: true,
            listRooms: async () => [{id: '11111111-1111-4111-8111-111111111111', title: 'Alpha Swarm', activityAt: 150}],
            open: async path => { opened.push(path); },
            report: vi.fn(),
        });
        expect(projects).not.toHaveBeenCalled();

        drawer.setVisible(true);
        drawer.setExpanded(true);
        await vi.waitFor(() => {
            expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(4);
        });

        const attentionBtn = drawer.element.querySelector<HTMLButtonElement>('.workbench-tags-drawer__attention-btn--attention')!;
        expect(attentionBtn.hidden).toBe(false);
        attentionBtn.click();
        expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(1);
        drawer.element.querySelector<HTMLButtonElement>('.workbench-tag-row__main')?.click();
        expect(opened).toEqual([s1Path]);
        drawer.destroy();
    });

    it('orders sidebar tabs as Tags - Projects - Agents when inserted before navigation', () => {
        const container = document.createElement('aside');
        const opened = document.createElement('div');
        document.body.append(container);
        const sidebar = new WorkbenchSidebar(container, opened, undefined, 'Projects');
        sidebar.addDrawer('tags', 'Tags', document.createElement('div'), undefined, {before: 'navigation'});
        sidebar.addDrawer('agents', 'Agents', document.createElement('div'));
        const labels = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(btn => btn.dataset.sidebarView);
        expect(labels).toEqual(['tags', 'navigation', 'agents']);
        sidebar.destroy();
    });

    it('does not rewrite a resource when saving an existing tag again', async () => {
        const store = new ResourceTagStore(createMemoryBackend());
        const resourceKey = resourceTagKey(`${folderBrowserPath('/p1')}/s1`)!.key;
        await store.setTags(resourceKey, ['Sprint']);
        const write = vi.spyOn(store, 'setTags');
        await openResourceTagEditor({store, resourceKey, resourceTitle: 'S1'});
        const input = document.querySelector<HTMLInputElement>('.workbench-tag-editor__input')!;
        input.value = '#sprint';
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true, bubbles: true}));
        await vi.waitFor(() => expect(input.isConnected).toBe(false));
        expect(write).not.toHaveBeenCalled();
        expect(store.getTags(resourceKey)).toEqual(['Sprint']);
    });

    it('bulk-edits tags with tri-state semantics: untouched partial kept, clicked once added to all, clicked twice removed from all', async () => {
        const backend = createMemoryBackend();
        const store = new ResourceTagStore(backend);
        const sessionKey = resourceTagKey(`${folderBrowserPath('/p1')}/s1`)!.key;
        const swarmKey = resourceTagKey(roomPath('p1', '11111111-1111-4111-8111-111111111111'))!.key;
        await store.setTags(sessionKey, ['Shared', 'KeepPartial', 'PromotePartial']);
        await store.setTags(swarmKey, ['shared', 'RemovePartial']);
        const dist = store.tagDistribution([sessionKey, swarmKey]);
        expect(dist.common).toEqual(['Shared']);
        expect(dist.partial.map(item => `${item.tag}:${item.count}/${item.total}`)).toEqual([
            'KeepPartial:1/2', 'PromotePartial:1/2', 'RemovePartial:1/2',
        ]);

        await openBulkResourceTagEditor({store, resourceKeys: [sessionKey, swarmKey], systemTags: ['#Core']});
        const overlay = document.querySelector<HTMLElement>('.workbench-tag-editor-overlay')!;
        const findPill = (text: string) => [...overlay.querySelectorAll<HTMLButtonElement>('.workbench-tag-editor__selected button')]
            .find(btn => btn.textContent?.includes(text))!;
        // Remove common tag 'Shared'
        findPill('Shared').click();
        // Promote 'PromotePartial' from partial -> checked (add to all)
        findPill('PromotePartial').click();
        // Cycle 'RemovePartial' from partial -> checked -> unchecked (remove from all)
        findPill('RemovePartial').click();
        findPill('RemovePartial').click();
        // Leave 'KeepPartial' untouched (preserved only on sessionKey)
        const input = overlay.querySelector<HTMLInputElement>('.workbench-tag-editor__input')!;
        input.value = 'Sprint';
        input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
        overlay.querySelector<HTMLButtonElement>('.workbench-tag-editor__button--primary')?.click();
        await vi.waitFor(() => {
            expect(store.getTags(sessionKey)).toEqual(['KeepPartial', 'PromotePartial', 'Sprint']);
            expect(store.getTags(swarmKey)).toEqual(['PromotePartial', 'Sprint']);
        });
    });

    it('supports multi-select in TagDrawer with footer actions ordered Tags - Move - Archive - Delete', async () => {
        const backend = createMemoryBackend();
        const store = new ResourceTagStore(backend);
        const s1 = `${folderBrowserPath('/p1')}/s1`;
        const s2 = `${folderBrowserPath('/p1')}/s2`;
        const onBulkDelete = vi.fn(async () => {});
        const onBulkArchive = vi.fn(async () => {});
        const onBulkMove = vi.fn(async () => {});
        const drawer = new TagDrawer({
            store,
            projects: async () => [makeProject('p1', 'Core')],
            recentSessions: async () => [
                {path: s1, title: 'Chat A', projectId: 'p1', activityAt: 200, phase: 'idle'},
                {path: s2, title: 'Chat B', projectId: 'p1', activityAt: 100, phase: 'idle'},
            ],
            showDream: false,
            open: async () => {},
            canBulkMove: entries => entries.length > 0,
            onBulkMove,
            canBulkArchive: entries => entries.length > 0,
            onBulkArchive,
            canBulkDelete: entries => entries.length > 0,
            onBulkDelete,
            report: vi.fn(),
        });
        drawer.setVisible(true);
        drawer.setExpanded(true);
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(2));

        // Ctrl+Click two rows to enter multi-select
        const rows = [...drawer.element.querySelectorAll<HTMLButtonElement>('.workbench-tag-row__main')];
        rows[0]!.dispatchEvent(new MouseEvent('click', {bubbles: true, ctrlKey: true}));
        rows[1]!.dispatchEvent(new MouseEvent('click', {bubbles: true, ctrlKey: true}));

        const footer = drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__footer')!;
        expect(footer.hidden).toBe(false);
        const actionOrder = [...footer.querySelectorAll<HTMLButtonElement>('[data-bulk-action]')].map(btn => btn.dataset.bulkAction);
        expect(actionOrder).toEqual(['bulk-edit-tags', 'bulk-move', 'bulk-archive', 'bulk-delete']);
        footer.querySelector<HTMLButtonElement>('[data-bulk-action="bulk-archive"]')?.click();
        await vi.waitFor(() => expect(onBulkArchive).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({path: s1}), expect.objectContaining({path: s2})]), true));
        const nextRows = [...drawer.element.querySelectorAll<HTMLButtonElement>('.workbench-tag-row__main')];
        nextRows[0]!.dispatchEvent(new MouseEvent('click', {bubbles: true, ctrlKey: true}));
        footer.querySelector<HTMLButtonElement>('[data-bulk-action="bulk-delete"]')?.click();
        await vi.waitFor(() => expect(onBulkDelete).toHaveBeenCalledOnce());
        drawer.destroy();
    });

    it('archives on the first click and switches archived view via filter toggle', async () => {
        const store = new ResourceTagStore(createMemoryBackend());
        const s1 = `${folderBrowserPath('/p1')}/s1`;
        const archivedIds = new Set<string>();
        const readPage = vi.fn(async (query: {archived?: boolean}) => {
            const want = query.archived === true;
            const rows = [
                {key: 'session:s1', path: s1, kind: 'session' as const, title: 'Chat A', projectId: 'p1', projectName: 'Core', tags: [], activityAt: 200, archived: archivedIds.has('s1') || undefined},
            ].filter(row => Boolean(row.archived) === want);
            return {rows, facets: {projects: [{id: 'p1', name: 'Core'}], tags: [], pinned: [], hasFiles: false}, failures: []};
        });
        const onArchive = vi.fn(async (_entry: {path: string}, archived: boolean) => {
            if (archived) archivedIds.add('s1');
            else archivedIds.delete('s1');
        });
        const drawer = new TagDrawer({
            store,
            projects: async () => [makeProject('p1', 'Core')],
            readPage,
            showDream: false,
            open: async () => {},
            canArchive: () => true,
            onArchive,
            report: vi.fn(),
        });
        drawer.setVisible(true);
        drawer.setExpanded(true);
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(1));

        const archiveBtn = drawer.element.querySelector<HTMLButtonElement>('.workbench-tag-row__archive')!;
        expect(archiveBtn.dataset.action).toBe('archive');
        archiveBtn.click();
        await vi.waitFor(() => expect(onArchive).toHaveBeenCalledWith(expect.objectContaining({path: s1}), true));
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(0));

        // Open filter panel and toggle Archived switch
        drawer.element.querySelector<HTMLButtonElement>('.workbench-tags-drawer__toggle')!.click();
        const archivedToggle = drawer.element.querySelector<HTMLButtonElement>('[data-action="toggle-archived"]')!;
        expect(archivedToggle.hidden).toBe(false);
        archivedToggle.click();
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(1));

        const unarchiveBtn = drawer.element.querySelector<HTMLButtonElement>('.workbench-tag-row__archive')!;
        expect(unarchiveBtn.dataset.action).toBe('unarchive');
        unarchiveBtn.click();
        await vi.waitFor(() => expect(onArchive).toHaveBeenCalledWith(expect.objectContaining({path: s1}), false));
        drawer.destroy();
    });

    it('selects directly by clicking the left row icon, shows top cancel bar, and exits on uncheck or Escape', async () => {
        const store = new ResourceTagStore(createMemoryBackend());
        const s1 = `${folderBrowserPath('/p1')}/s1`;
        const drawer = new TagDrawer({
            store,
            projects: async () => [makeProject('p1', 'Core')],
            recentSessions: async () => [{path: s1, title: 'Chat A', projectId: 'p1', activityAt: 200, phase: 'idle'}],
            showDream: false,
            open: async () => {},
            report: vi.fn(),
        });
        drawer.setVisible(true);
        drawer.setExpanded(true);
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(1));

        const selectionBar = drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__selection-bar')!;
        const footer = drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__footer')!;
        expect(selectionBar.hidden).toBe(true);
        expect(footer.hidden).toBe(true);

        // Click left lead icon directly to select without opening top select toggle first
        drawer.element.querySelector<HTMLElement>('.workbench-tag-row__lead')!.click();
        expect(selectionBar.hidden).toBe(false);
        expect(footer.hidden).toBe(false);
        expect(drawer.element.classList.contains('is-selecting')).toBe(true);

        // Unchecking last item auto-exits selection mode
        drawer.element.querySelector<HTMLElement>('.workbench-tag-row__lead')!.click();
        expect(selectionBar.hidden).toBe(true);
        expect(footer.hidden).toBe(true);

        // Selecting again and pressing Escape exits selection mode
        drawer.element.querySelector<HTMLElement>('.workbench-tag-row__lead')!.click();
        expect(selectionBar.hidden).toBe(false);
        drawer.element.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        expect(selectionBar.hidden).toBe(true);
        expect(footer.hidden).toBe(true);
        drawer.destroy();
    });

    it('extends a tag selection in visible order without opening any row', async () => {
        const open = vi.fn(async () => {});
        const drawer = new TagDrawer({
            store: new ResourceTagStore(createMemoryBackend()), projects: async () => [makeProject('p1', 'Core')],
            recentSessions: async () => [1, 2, 3, 4].map(i => ({
                path: folderBrowserPath('/p1') + '/s' + i, title: 'Chat ' + i, projectId: 'p1', activityAt: i, phase: 'idle' as const,
            })),
            showDream: false, open, report: vi.fn(),
        });
        drawer.setVisible(true);
        drawer.setExpanded(true);
        const inputs = () => drawer.element.querySelectorAll<HTMLInputElement>('.workbench-tag-row input[type=checkbox]');
        await vi.waitFor(() => expect(inputs()).toHaveLength(4));
        inputs()[3]!.click();
        inputs()[0]!.click();
        inputs()[2]!.dispatchEvent(new MouseEvent('click', {bubbles: true, shiftKey: true}));
        expect([...inputs()].map(input => input.checked)).toEqual([true, true, true, true]);
        expect(open).not.toHaveBeenCalled();
        drawer.destroy();
    });

    it('shows archive and tag actions on multi-swarm workflow roots in TagDrawer and WorkflowFamilyList', async () => {
        const store = new ResourceTagStore(createMemoryBackend());
        const runId = '11111111-1111-4111-8111-111111111111';
        const branchId = '22222222-2222-4222-8222-222222222222';
        const roomId = '33333333-3333-4333-8333-333333333333';
        const workflowRootPath = roomChainPath('p1', runId, branchId);
        const roomBranchPath = roomPath('p1', roomId, 'branch-1');
        const onArchive = vi.fn(async () => {});
        const drawer = new TagDrawer({
            store,
            projects: async () => [makeProject('p1', 'Core')],
            readPage: async () => ({
                rows: [
                    {key: `workflow:${workflowRootPath}`, path: workflowRootPath, kind: 'swarm', title: 'Workflow Root', projectId: 'p1', projectName: 'Core', tags: [], activityAt: 200},
                    {key: `swarm:p1:${roomId}:branch-1`, path: roomBranchPath, kind: 'swarm', title: 'Room Branch', projectId: 'p1', projectName: 'Core', tags: [], activityAt: 100},
                ],
                facets: {projects: [{id: 'p1', name: 'Core'}], tags: [], pinned: [], hasFiles: false},
                failures: [],
            }),
            showDream: false,
            open: async () => {},
            canArchive: () => true,
            onArchive,
            report: vi.fn(),
        });
        drawer.setVisible(true);
        drawer.setExpanded(true);
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(2));

        const rows = [...drawer.element.querySelectorAll<HTMLElement>('.workbench-tag-row')];
        // Workflow root has left select lead, # tag button, and inline archive button
        expect(rows[0]!.querySelector('.workbench-tag-row__lead')).not.toBeNull();
        expect(rows[0]!.querySelector('.workbench-tag-row__edit')).not.toBeNull();
        const wfArchive = rows[0]!.querySelector<HTMLButtonElement>('.workbench-tag-row__archive')!;
        expect(wfArchive).not.toBeNull();
        wfArchive.click();
        wfArchive.click();
        await vi.waitFor(() => expect(onArchive).toHaveBeenCalledWith(expect.objectContaining({path: workflowRootPath}), true));

        // Room sub-branch stays non-selectable without row actions
        expect(rows[1]!.querySelector('.workbench-tag-row__archive')).toBeNull();
        expect(rows[1]!.querySelector('.workbench-tag-row__edit')).toBeNull();
        drawer.destroy();

        // Project sidebar WorkflowFamilyList supports archived toggle and inline archive
        let archived = false;
        const listRuns = vi.fn(async (req: {archived?: boolean}) => ({
            runs: Boolean(req.archived) === archived ? [{runId, branchId, title: 'Workflow Root', createdAt: 200, archivedAt: archived ? 300 : undefined}] : [],
        }));
        const change = vi.fn(async (cmd: {kind: string}) => {
            archived = cmd.kind === 'archive';
            return {operationId: 'op', runId, branchId};
        });
        const familyList = new WorkflowFamilyList({listRuns, change} as never, async () => {}, vi.fn());
        familyList.show();
        expect(familyList.element.hidden).toBe(true);
        expect(listRuns).not.toHaveBeenCalled();
        familyList.show('p1');
        await vi.waitFor(() => expect(familyList.element.querySelectorAll('.workbench-workflow-row')).toHaveLength(1));

        const sidebarArchive = familyList.element.querySelector<HTMLButtonElement>('.workbench-tag-row__archive')!;
        sidebarArchive.click();
        sidebarArchive.click();
        await vi.waitFor(() => expect(change).toHaveBeenCalledWith(expect.objectContaining({runId, branchId, kind: 'archive'})));
        await vi.waitFor(() => expect(familyList.element.querySelectorAll('.workbench-workflow-row')).toHaveLength(0));

        familyList.element.querySelector<HTMLButtonElement>('[data-action="toggle-archived"]')!.click();
        await vi.waitFor(() => expect(familyList.element.querySelectorAll('.workbench-workflow-row')).toHaveLength(1));
    });

    it('formats long file paths compactly while preserving trailing segments', () => {
        expect(displayRelativePath('/workspace/ui/app-shell/src/projects/sync/dialog.ts'))
            .toBe('ui/app-shell/src/projects/sync/dialog.ts');
        expect(compactParentPath('/workspace/ui/app-shell/src/projects/sync/dialog.ts'))
            .toBe('ui/…/projects/sync');
        expect(compactParentPath('/workspace/README.md')).toBe('');
    });

    it('dynamically shows Files scope only when tagged files exist and hides untagged files', async () => {
        const snapshots = new Map<string, Array<{key: string; kind: 'file' | 'directory' | 'session' | 'swarm' | 'dream'; path: string; title: string; relativePath?: string; tags: string[]; updatedAt: number}>>();
        const backend = {
            ...createMemoryBackend(),
            readProjectTags: vi.fn(async () => [...snapshots.entries()].map(([projectId, entries]) => ({projectId, entries}))),
            mutateProjectTags: vi.fn(async (mutation: {projectId: string; op: string; entry?: {key: string; kind: 'file'; path: string; title: string; relativePath?: string; tags: string[]}}) => {
                const list = [...(snapshots.get(mutation.projectId) ?? [])];
                if (mutation.op === 'set' && mutation.entry) {
                    const filtered = list.filter(item => item.key !== mutation.entry!.key);
                    if (mutation.entry.tags.length) filtered.push({...mutation.entry, updatedAt: Date.now()});
                    snapshots.set(mutation.projectId, filtered);
                }
                return {projectId: mutation.projectId, entries: snapshots.get(mutation.projectId) ?? []};
            }),
        };
        const store = new ResourceTagStore(backend);
        const drawer = new TagDrawer({
            store,
            projects: async () => [makeProject('p1', 'Core')],
            recentSessions: async () => [],
            showDream: false,
            open: async () => {},
            report: vi.fn(),
        });
        drawer.setVisible(true);
        drawer.setExpanded(true);
        await vi.waitFor(() => expect(backend.readProjectTags).toHaveBeenCalled());
        const fileTab = () => drawer.element.querySelector<HTMLButtonElement>('[data-tag-kind="file"]')!;
        expect(fileTab().hidden).toBe(true);

        const filePath = `${folderBrowserPath('/p1')}/@files/workspace/docs/release.md`;
        const ref = resourceTagKey(filePath, {nodeType: 'file', projectId: 'p1'})!;
        await store.setTags(ref.key, ['Launch'], {
            key: ref.key, projectId: 'p1', kind: 'file', path: filePath, title: 'release.md', relativePath: ref.relativePath,
        });
        await vi.waitFor(() => expect(fileTab().hidden).toBe(false));
        expect(drawer.element.querySelector('.workbench-tag-row__title')?.textContent).toBe('release.md');
        const checkbox = drawer.element.querySelector<HTMLInputElement>('.workbench-tag-row input[type=checkbox]')!;
        expect(checkbox.getAttribute('aria-label')).toBe('release.md');
        expect(checkbox.closest('button')).toBeNull();

        // Removing the last tag removes the file from Tags tab and hides the Files scope again
        await store.setTags(ref.key, [], {
            key: ref.key, projectId: 'p1', kind: 'file', path: filePath, title: 'release.md', relativePath: ref.relativePath,
        });
        await vi.waitFor(() => expect(fileTab().hidden).toBe(true));
        expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(0);
        drawer.destroy();
    });

    it('renders compact parent paths and unfavorite button in global FavoritesDrawer', async () => {
        let listener: (() => void) | undefined;
        const remove = vi.fn(async () => { listener?.(); });
        let items = [{
            id: 'fav-1',
            title: 'dialog.ts',
            target: {kind: 'file' as const, path: '/workspace/ui/app-shell/src/projects/sync/dialog.ts', nodeType: 'file' as const},
        }];
        const projects = {
            navigationFavorites: vi.fn(async () => [{projectId: 'p1', projectName: 'Core', folder: '/p1', favorites: items}]),
            favorites: {
                subscribe: (cb: () => void) => { listener = cb; return () => { listener = undefined; }; },
                remove: async (projectId: string, favoriteId: string) => {
                    items = items.filter(item => item.id !== favoriteId);
                    await remove(projectId, favoriteId);
                },
            },
        } as unknown as import('@nestos/app-contracts/services').ProjectService;
        const opened: string[] = [];
        const drawer = new FavoritesDrawer(projects, async path => { opened.push(path); }, vi.fn());
        drawer.setHostVisible(true);
        drawer.setVisible(true);
        await vi.waitFor(() => expect(drawer.element.querySelector('.workbench-favorites__row')).not.toBeNull());
        expect(drawer.element.querySelector('.workbench-favorites__path')?.textContent).toBe('ui/…/projects/sync');
        expect(drawer.element.querySelector<HTMLButtonElement>('.workbench-favorites__item')?.title)
            .toBe('Core · /ui/app-shell/src/projects/sync/dialog.ts');

        drawer.element.querySelector<HTMLButtonElement>('[data-action="unfavorite"]')?.click();
        await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('p1', 'fav-1'));
        expect(opened).toEqual([]);
        await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-favorites__row')).toHaveLength(0));
        drawer.destroy();
    });

    it('pins superadmin in ProjectQuickSwitcher and sorts superadmin ahead of regular projects', () => {
        const selected: string[] = [];
        const switcher = new ProjectQuickSwitcher({
            select: async path => { selected.push(path); },
            createProject: async () => {},
            label: project => project.displayName ?? project.name,
        });
        switcher.update([makeProject('p1', 'Core'), makeProject(SUPERADMIN_PROJECT_ID, '总管')], '/', 'p1');
        // jsdom does not implement showModal on HTMLDialogElement by default
        HTMLDialogElement.prototype.showModal ??= function () { this.setAttribute('open', ''); };
        HTMLDialogElement.prototype.close ??= function () { this.removeAttribute('open'); };
        switcher.open();
        const rows = [...document.querySelectorAll<HTMLElement>('.workbench-project-switcher__row')];
        expect(rows[0]?.classList.contains('is-superadmin')).toBe(true);
        rows[0]?.querySelector<HTMLButtonElement>('.workbench-project-switcher__item')?.click();
        expect(selected).toEqual([folderBrowserPath(`/${SUPERADMIN_PROJECT_ID}`)]);
        switcher.destroy();

        const superNode = {id: '/f:root', metadata: {custom: {projectId: SUPERADMIN_PROJECT_ID}}} as never;
        const defaultNode = {id: '/f:p1', metadata: {custom: {projectId: 'p1', defaultProject: true}}} as never;
        expect(fileFirst(superNode, defaultNode)).toBeLessThan(0);
    });

    it('places tri-state select box before tag chips, renders icon-only superadmin button, and pauses auto-load in selection mode', async () => {
        const backend = createMemoryBackend();
        const row = (id: string) => ({key: 'session:' + id, path: '/' + id, kind: 'session' as const,
            title: id, tags: [], activityAt: 1, projectId: 'p1', projectName: 'Core'});
        const createSuperadminSession = vi.fn(async () => {});
        const chooseProject = vi.fn(async () => {});
        const readPage = vi.fn(async (query: WorkbenchTagQuery): Promise<WorkbenchTagPage> => {
            if (query.cursor === 'p2') return {rows: [row('c')], failures: []};
            return {rows: [row('a'), row('b')], failures: [], cursor: 'p2'};
        });
        const drawer = new TagDrawer({
            store: new ResourceTagStore(backend),
            projects: async () => [],
            readPage,
            showDream: false,
            open: async () => {},
            createSuperadminSession,
            chooseProject,
            createSwarm: true,
            report: error => { throw error; },
        });
        document.body.append(drawer.element);
        try {
            drawer.setVisible(true);
            drawer.setExpanded(true);
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(2));

            // Superadmin entry is icon-only with accessible label
            const superBtn = drawer.element.querySelector<HTMLButtonElement>('[data-action="create-superadmin-session"]')!;
            expect(superBtn.querySelector('.workbench-icon svg')).not.toBeNull();
            expect(superBtn.textContent?.trim()).toBe('');
            expect(superBtn.getAttribute('aria-label')).toBe('在总管中新建会话');
            superBtn.click();
            expect(superBtn.disabled).toBe(true);
            superBtn.click();
            expect(createSuperadminSession).toHaveBeenCalledOnce();
            await vi.waitFor(() => expect(superBtn.disabled).toBe(false));
            const menu = drawer.element.querySelector<HTMLDetailsElement>('.workbench-tags-drawer__menu')!;
            expect([...menu.querySelectorAll('button')].map(button => button.dataset.action)).toEqual([
                'create-session', 'create-swarm', 'open-project', 'refresh-tags',
            ]);
            for (const action of ['create-session', 'create-swarm', 'open-project']) {
                menu.open = true;
                menu.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click();
                expect(chooseProject).toHaveBeenLastCalledWith(action);
                expect(menu.open).toBe(false);
            }

            // Tri-state select box sits in chip bar ahead of "All" chip, not in toolbar
            expect(drawer.element.querySelector('.workbench-tags-drawer__toolbar [data-action="toggle-bulk-select"]')).toBeNull();
            const chipList = drawer.element.querySelector('.workbench-tags-drawer__chips .workbench-tag-chips__list')!;
            const selectBox = chipList.firstElementChild as HTMLButtonElement;
            expect(selectBox.dataset.action).toBe('toggle-bulk-select');
            expect(selectBox.getAttribute('aria-checked')).toBe('false');

            // First click enters selection mode without selecting all
            selectBox.click();
            expect(selectBox.classList.contains('is-active')).toBe(true);
            expect(selectBox.getAttribute('aria-checked')).toBe('false');
            expect(drawer.element.querySelectorAll('.workbench-tag-row.is-selected')).toHaveLength(0);

            // Selecting one row switches box to mixed; clicking mixed selects all loaded rows
            drawer.element.querySelector<HTMLInputElement>('.workbench-tag-row input[type=checkbox]')!.click();
            expect(selectBox.getAttribute('aria-checked')).toBe('mixed');
            selectBox.click();
            expect(selectBox.getAttribute('aria-checked')).toBe('true');
            expect(drawer.element.querySelectorAll('.workbench-tag-row.is-selected')).toHaveLength(2);

            // Auto-load on scroll is paused while in selection mode
            const list = drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__list')!;
            list.dispatchEvent(new Event('scroll'));
            await Promise.resolve();
            expect(readPage).toHaveBeenCalledTimes(1);

            // Manual load more still works and downgrades select box from true to mixed
            const moreBtn = list.querySelector<HTMLButtonElement>('.workbench-tags-drawer__more-rows')!;
            expect(moreBtn.textContent).toContain('2');
            moreBtn.click();
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-row')).toHaveLength(3));
            expect(selectBox.getAttribute('aria-checked')).toBe('mixed');
            expect(list.querySelector('.workbench-tags-drawer__list-status')?.textContent).toContain('3');

            // Clicking mixed -> true, clicking true -> clears selection
            selectBox.click();
            expect(selectBox.getAttribute('aria-checked')).toBe('true');
            selectBox.click();
            expect(selectBox.getAttribute('aria-checked')).toBe('false');

            // Back-to-top button toggles on scroll
            const scrollTopBtn = drawer.element.querySelector<HTMLButtonElement>('.workbench-tags-drawer__scroll-top')!;
            expect(scrollTopBtn.hidden).toBe(true);
            list.scrollTop = 300;
            list.dispatchEvent(new Event('scroll'));
            expect(scrollTopBtn.hidden).toBe(false);
            scrollTopBtn.click();
            expect(scrollTopBtn.hidden).toBe(true);

            // Attention & project filters stay collapsed by default to save vertical space
            const filterToggle = drawer.element.querySelector<HTMLButtonElement>('[data-action="toggle-filters"]')!;
            expect(filterToggle.querySelector('svg')).not.toBeNull();
            expect(filterToggle.getAttribute('aria-label')).toBeTruthy();
            expect(filterToggle.title).toBeTruthy();
            const filterPanel = drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__filters')!;
            expect(filterPanel.hidden).toBe(true);
            filterToggle.click();
            expect(filterPanel.hidden).toBe(false);
            const attentionBtn = filterPanel.querySelector<HTMLButtonElement>('.workbench-tags-drawer__attention-btn--attention')!;
            expect(attentionBtn.hidden).toBe(false);
            attentionBtn.click();
            expect(filterToggle.textContent).toContain('1');
            filterToggle.click();
            // Active status chip remains visible so user knows a status filter is applied
            expect(filterPanel.hidden).toBe(false);
            expect(attentionBtn.hidden).toBe(false);
        } finally { drawer.destroy(); }
    });

    it('browses project files inside TagDrawer, navigates subdirectories, and creates files and folders', async () => {
        const backend = createMemoryBackend();
        const store = new ResourceTagStore(backend);
        const alpha = makeProject('alpha', 'Alpha Project');
        const beta = makeProject('beta', 'Beta Offline');
        const alphaRoot = `${folderBrowserPath(alpha.path)}/@files`;
        const betaRoot = `${folderBrowserPath(beta.path)}/@files`;
        const fsTree: Record<string, Array<{name: string; path: string; type: 'file' | 'directory'}>> = {
            [alphaRoot]: [
                {name: 'README.md', path: `${alphaRoot}/README.md`, type: 'file'},
                {name: 'src', path: `${alphaRoot}/src`, type: 'directory'},
            ],
            [`${alphaRoot}/src`]: [
                {name: 'index.ts', path: `${alphaRoot}/src/index.ts`, type: 'file'},
            ],
            [betaRoot]: [],
        };
        const fsNode = (path: string, name: string, type: 'file' | 'directory') => ({
            path, name, type, size: 0, createdAt: 1, modifiedAt: 1, metadata: {},
        });
        const readDirectory = vi.fn(async (path: string) => ({
            node: fsNode(path, path.split('/').pop() || '', 'directory'),
            nodes: (fsTree[path] ?? []).map(item => fsNode(item.path, item.name, item.type)),
        }));
        const createEntry = vi.fn(async (dirPath: string, type: 'file' | 'directory') => {
            const name = type === 'file' ? 'notes.md' : 'components';
            const created = `${dirPath}/${name}`;
            (fsTree[dirPath] ??= []).push({name, path: created, type});
            if (type === 'directory') fsTree[created] = [];
            return created;
        });
        const upload = vi.fn(async (_path: string, files: File[]) => files.length);
        const openDirectoryTab = vi.fn(async () => {});
        const open = vi.fn(async () => {});
        const chooseProject = vi.fn(async () => {});
        const drawer = new TagDrawer({
            store, projects: async () => [alpha, beta], showDream: false, open, chooseProject,
            files: {
                readDirectory: readDirectory as never,
                createEntry, upload,
                openDirectoryTab,
                isProjectOffline: id => id === 'beta',
            },
            report: error => { throw error; },
        });
        document.body.append(drawer.element);
        try {
            drawer.setVisible(true);
            drawer.setExpanded(true);
            const fileKindBtn = drawer.element.querySelector<HTMLButtonElement>('[data-tag-kind="file"]')!;
            expect(fileKindBtn.hidden).toBe(false);
            expect(drawer.element.querySelector('[data-action="browse-project-files"]')).not.toBeNull();

            fileKindBtn.click();
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-files__project-row')).toHaveLength(2));

            // Enter Alpha Project files
            drawer.element.querySelector<HTMLButtonElement>('.workbench-tag-files__project-row[data-project-id="alpha"] [data-action="enter-project-files"]')!.click();
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(2));
            // Directories sort before files
            const entryPaths = [...drawer.element.querySelectorAll<HTMLElement>('.workbench-tag-files__entry-row')].map(el => el.dataset.entryPath);
            expect(entryPaths).toEqual([`${alphaRoot}/src`, `${alphaRoot}/README.md`]);

            const entryRows = () => drawer.element.querySelectorAll<HTMLElement>('.workbench-tag-files__entry-row');
            const calls = readDirectory.mock.calls.length;
            const original = entryRows()[0]!;
            original.querySelector<HTMLElement>('.workbench-tag-row__lead')!.click();
            expect(entryRows()[0]).toBe(original);
            entryRows()[1]!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
            expect([...entryRows()].filter(row => row.classList.contains('is-selected'))).toHaveLength(2);
            expect(drawer.element.querySelector<HTMLButtonElement>('[data-bulk-action="bulk-edit-tags"]')!.disabled).toBe(false);
            expect(open).not.toHaveBeenCalled();
            expect(readDirectory).toHaveBeenCalledTimes(calls);

            // Open file in main tabs
            drawer.element.querySelector<HTMLButtonElement>(`.workbench-tag-files__entry-row[data-entry-path="${alphaRoot}/README.md"] .workbench-tag-row__main`)!.click();
            expect(open).toHaveBeenCalledWith(`${alphaRoot}/README.md`);

            expect(drawer.element.querySelector('.workbench-tag-files__entry-row.is-selected')).toBeNull();
            expect(drawer.element.querySelector<HTMLElement>('.workbench-tags-drawer__footer')!.hidden).toBe(true);
            // Drill into subdirectory src
            drawer.element.querySelector<HTMLButtonElement>(`.workbench-tag-files__entry-row[data-entry-path="${alphaRoot}/src"] .workbench-tag-row__main`)!.click();
            await vi.waitFor(() => expect(drawer.element.querySelector('.workbench-tag-files__subpath')?.textContent).toBe(' / src'));
            expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(1);

            // Create file and directory inside /@f~alpha/@files/src
            drawer.element.querySelector<HTMLButtonElement>('[data-action="create-file"]')!.click();
            await vi.waitFor(() => expect(createEntry).toHaveBeenCalledWith(`${alphaRoot}/src`, 'file'));
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(2));

            drawer.element.querySelector<HTMLButtonElement>('[data-action="create-directory"]')!.click();
            await vi.waitFor(() => expect(createEntry).toHaveBeenCalledWith(`${alphaRoot}/src`, 'directory'));
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(3));

            const button = drawer.element.querySelector<HTMLButtonElement>('[data-action="upload-file"]')!;
            const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.png')];
            const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementationOnce(function (this: HTMLInputElement) {
                expect(this.multiple).toBe(true);
                Object.defineProperty(this, 'files', {value: files});
                this.dispatchEvent(new Event('change'));
            });
            button.click();
            picker.mockRestore();
            await vi.waitFor(() => expect(upload).toHaveBeenCalledWith(alphaRoot + '/src', files));
            await vi.waitFor(() => expect(button.disabled).toBe(false));
            const paste = (selection = files) => {
                const event = new Event('paste', {bubbles: true, cancelable: true});
                Object.defineProperty(event, 'clipboardData', {value: {files: selection, items: []}});
                button.dispatchEvent(event);
                expect(event.defaultPrevented).toBe(true);
            };
            paste([new File(['pixels'], 'image.png', {type: 'image/png'})]);
            expect(document.querySelector('.settings-modal')?.textContent).toContain('.jpg');
            expect(document.querySelector('.settings-modal')?.textContent).toContain('/src');
            document.querySelector<HTMLButtonElement>('.settings-modal-cancel')!.click();
            await vi.waitFor(() => expect(button.disabled).toBe(false));
            expect(upload).toHaveBeenCalledTimes(1);
            paste();
            expect(document.querySelector('.settings-modal')?.textContent).toContain('a.txt, b.png');
            expect(upload).toHaveBeenCalledTimes(1);
            document.querySelector<HTMLButtonElement>('.settings-modal-confirm')!.click();
            await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
            expect(upload).toHaveBeenLastCalledWith(alphaRoot + '/src', files);
            expect(openDirectoryTab).not.toHaveBeenCalled();

            // Search input filters current directory entries without leaving folder view
            const search = drawer.element.querySelector<HTMLInputElement>('input[type="search"]')!;
            search.value = 'notes';
            search.dispatchEvent(new Event('input'));
            expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(1);
            search.value = '';
            search.dispatchEvent(new Event('input'));

            // Open current folder in right-hand directory tab
            drawer.element.querySelector<HTMLButtonElement>('[data-action="open-directory-tab"]')!.click();
            expect(openDirectoryTab).toHaveBeenCalledWith(`${alphaRoot}/src`);

            // Navigate up to /alpha/@files, then back to All projects
            const upBtn = drawer.element.querySelector<HTMLButtonElement>('[data-action="tag-files-up"]')!;
            const latest = Promise.withResolvers<Awaited<ReturnType<typeof readDirectory>>>();
            readDirectory.mockReturnValueOnce(latest.promise);
            upBtn.click();
            expect(drawer.element.querySelector('.workbench-tag-files__subpath')?.textContent).toBe('');
            expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(2);
            expect(drawer.element.querySelector<HTMLButtonElement>('[data-action="create-file"]')!.disabled).toBe(true);
            latest.resolve({node: fsNode(alphaRoot, '@files', 'directory'), nodes: [fsNode(`${alphaRoot}/src`, 'src', 'directory')]});
            await vi.waitFor(() => expect(drawer.element.querySelectorAll('.workbench-tag-files__entry-row')).toHaveLength(1));
            upBtn.click();
            expect(drawer.element.querySelector<HTMLElement>('.workbench-tag-files')!.hidden).toBe(true);

            // Offline project disables file/directory creation buttons
            await drawer.browseProjectFiles(beta);
            expect(button.disabled).toBe(true);
            expect(drawer.element.querySelector<HTMLButtonElement>('[data-action="create-file"]')!.disabled).toBe(true);
            expect(drawer.element.querySelector<HTMLButtonElement>('[data-action="create-directory"]')!.disabled).toBe(true);
        } finally { drawer.destroy(); }
    });

});

it('expands native families in place without navigating or requesting local children', async () => {
    const native = (id: string) => ({key: 'remote:' + id, path: '/@harness/codex/' + id, title: id, kind: 'session' as const,
        harnessKind: id === 'main' ? 'codex' : 'agy', tags: [], activityAt: 10, projectId: 'p', projectName: 'Project'});
    const readPage = vi.fn(async () => ({rows: [{...native('main'), children: [native('worker')]}], failures: []}));
    const open = vi.fn(async () => {});
    const drawer = new TagDrawer({store: new ResourceTagStore(createMemoryBackend()), projects: async () => [], showDream: false,
        open, report: error => {throw error;}, readPage});
    document.body.append(drawer.element);
    try {
        drawer.setVisible(true); drawer.setExpanded(true);
        const toggle = () => drawer.element.querySelector<HTMLButtonElement>('.workbench-tag-family__toggle')!;
        await vi.waitFor(() => expect(toggle()?.getAttribute('aria-expanded')).toBe('false'));
        expect(drawer.element.textContent).not.toContain('worker');
        toggle().click();
        expect(drawer.element.textContent).toContain('worker');
        expect(drawer.element.querySelector('svg[aria-label="Codex"]')).not.toBeNull();
        expect(drawer.element.querySelector('svg[aria-label="Antigravity"]')).not.toBeNull();
        expect(open).not.toHaveBeenCalled();
        expect(readPage).toHaveBeenCalledOnce();
    } finally {drawer.destroy();}
});

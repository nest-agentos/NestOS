import {ACTION_ICONS, ENTITY_ICONS, FILE_BROWSER_ICONS, PROJECT_ACTION_ICONS, TOOLBOX_ICONS, createModuleLogger, harnessPresentation, fileTypeIcon, randomUUID, t} from '@nestos/common';
import {decorateButton, PagedListViewport, SegmentedControl, TagChipBar, TriStateSelectButton, type TagChipItem} from '@nestos/ui-common';
import {createNavigationRow, createSelectionLead, formatDisplayLabel, navigationTimeDetails, visibleSelectionRange} from '@nestos/vfs-ui';
import {archiveButton} from '../workbench/archive-button';
import type {ProjectFolder, RecentProjectSession, RoomSummary, WorkbenchTagPage, WorkbenchTagQuery, WorkbenchTagRow} from '@nestos/app-contracts/services';
import {resolveBrowserTarget, roomRoute, tagAttention} from '@nestos/app-contracts';
import {workbenchTimestamp} from '../workbench/directory-presentation';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {showNameDialog} from '../files/project-dialog';
import {compactParentPath, displayRelativePath} from './path-display';
import type {ResourceTagMeta, ResourceTagStore} from './resource-tags';
import {TagFilesBrowser, type TagFileBrowserPort} from './tag-files-browser';
import {monitorPhaseLabel} from './session-monitor-status';
import {
    TAG_ID_ALL,
    TAG_ID_ALL_PROJECTS,
    TAG_ID_UNTAGGED,
    activeTagIds,
    buildTagChips,
    buildTaggedEntries,
    filterTaggedEntries,
    invertProjectSelection,
    matchesKindFilter,
    projectTagId,
    toggleTagSelection,
    userTagId,
    type AttentionLevel,
    type TagFilterState,
    type TagKindFilter,
    type TaggedWorkbenchEntry,
} from './tag-workbench-index';

export interface TagDrawerOptions {
    store: ResourceTagStore;
    projects(): Promise<readonly ProjectFolder[]>;
    readPage?(query: WorkbenchTagQuery): Promise<WorkbenchTagPage>;
    showActiveSessions?(projectIds: string[]): Promise<void>;
    recentSessions?(projectIds: string[]): Promise<readonly RecentProjectSession[]>;
    listRooms?(projectId: string): Promise<readonly RoomSummary[]>;
    localStatus?(path: string): {attention?: AttentionLevel; statusText?: string} | undefined;
    showDream: boolean;
    open(path: string): Promise<void>;
    createSuperadminSession?(): Promise<void>;
    chooseProject?(action: TagProjectAction): Promise<void>;
    files?: TagFileBrowserPort;
    createSwarm?: boolean;
    canBulkMove?(entries: readonly TaggedWorkbenchEntry[]): boolean;
    onBulkMove?(entries: readonly TaggedWorkbenchEntry[]): Promise<void>;
    canArchive?(entry: TaggedWorkbenchEntry): boolean;
    onArchive?(entry: TaggedWorkbenchEntry, archived: boolean): Promise<void | false>;
    canBulkArchive?(entries: readonly TaggedWorkbenchEntry[], archived: boolean): boolean;
    onBulkArchive?(entries: readonly TaggedWorkbenchEntry[], archived: boolean): Promise<void | false>;
    canBulkDelete?(entries: readonly TaggedWorkbenchEntry[]): boolean;
    onBulkDelete?(entries: readonly TaggedWorkbenchEntry[]): Promise<void | false>;
    report(error: unknown): void;
}

export type TagProjectAction = 'create-session' | 'create-swarm' | 'open-project' | 'browse-files';

function conversationIcon(entry: TaggedWorkbenchEntry): string {
    if (entry.kind === 'swarm') return ACTION_ICONS.room;
    if (entry.harnessKind) return harnessPresentation(entry.harnessKind).icon;
    if (entry.key.startsWith('remote:')) {
        const target = resolveBrowserTarget(entry.path);
        if (target.kind === 'remote' && target.profileId) return harnessPresentation(target.profileId).icon;
    }
    return ENTITY_ICONS.chat;
}

function tagFamilyRows(entry: TaggedWorkbenchEntry): TaggedWorkbenchEntry[] {
    return [entry, ...entry.children?.flatMap(tagFamilyRows) ?? []];
}

const log = createModuleLogger('workbench-tag-drawer');
const INITIAL_RENDER_LIMIT = 40;

/** Sidebar "Tags" tab aggregating sessions, swarms, and dreams across projects by tag and attention. */
export class TagDrawer {
    readonly element = document.createElement('div');
    private readonly searchInput = document.createElement('input');
    private readonly selectButton: TriStateSelectButton;
    private readonly refreshButton = document.createElement('button');
    private readonly actionMenu = document.createElement('details');
    private readonly filterToggle = document.createElement('button');
    private readonly kindControl: SegmentedControl<TagKindFilter>;
    private readonly filterPanel = document.createElement('div');
    private readonly filterBar = document.createElement('div');
    private readonly filterActions = document.createElement('div');
    private readonly invertProjectsButton = document.createElement('button');
    private readonly resetFiltersButton = document.createElement('button');
    private readonly attentionStrip = document.createElement('div');
    private readonly attentionButton = document.createElement('button');
    private readonly runningButton = document.createElement('button');
    private readonly archivedButton = document.createElement('button');
    private readonly userChipBar: TagChipBar;
    private readonly projectChipBar: TagChipBar;
    private readonly filesBrowser?: TagFilesBrowser;
    private readonly viewport: PagedListViewport;
    private knownProjects: ProjectFolder[] = [];
    private loadingProjects = false;
    private readonly list: HTMLDivElement;
    private readonly pageStatus = document.createElement('p');
    private readonly selectionBar = document.createElement('div');
    private readonly bulkFooter = document.createElement('div');
    private readonly bulkCount = document.createElement('span');
    private readonly bulkTagButton = document.createElement('button');
    private readonly bulkMoveButton = document.createElement('button');
    private readonly bulkArchiveButton = document.createElement('button');
    private readonly bulkDeleteButton = document.createElement('button');
    private readonly bulkCancelButton = document.createElement('button');
    private readonly unsubscribe: () => void;
    private readonly abort = new AbortController();
    private entries: TaggedWorkbenchEntry[] = [];
    private visibleEntries: TaggedWorkbenchEntry[] = [];
    private directoryEntries: TaggedWorkbenchEntry[] = [];
    private readonly rowSelections = new WeakMap<Element, () => void>();
    private readonly selectedKeys = new Set<string>();
    private selectionMode = false;
    private lastSelectedKey?: string;
    private state: TagFilterState = {query: '', kind: 'all', attentionOnly: 'all', selectedTagId: TAG_ID_ALL, selectedTagIds: []};
    private showFilters = false;
    private availableProjectIds: string[] = [];
    private showAllRows = false;
    private hostVisible = false;
    private expanded = false;
    private dirty = true;
    private loading = false;
    private loadGeneration = 0;
    private nextCursor?: string;
    private facets?: WorkbenchTagPage['facets'];
    private facetChips?: {users: TagChipItem[]; projects: TagChipItem[]};
    private searchTimer?: ReturnType<typeof setTimeout>;
    private partial = false;
    private retryPage = false;

    constructor(private readonly options: TagDrawerOptions) {
        this.element.className = 'workbench-tags-drawer';
        this.kindControl = new SegmentedControl<TagKindFilter>({
            label: t('workbench.tags.tab'),
            items: [
                {id: 'all', label: t('workbench.projectScope.all')},
                {id: 'session', label: t('workbench.projectScope.sessions')},
                {id: 'swarm', label: t('workbench.projectScope.swarms'), hidden: !options.listRooms},
                {id: 'dream', label: t('workbench.projectScope.dream'), hidden: !options.showDream},
                {id: 'file', label: t('workbench.projectScope.files'), hidden: !options.files},
            ],
            value: 'all',
            datasetKey: 'tagKind',
            onChange: kind => {
                this.state.kind = kind;
                if (kind !== 'file') this.filesBrowser?.exitProject();
                else void this.ensureProjectsForFiles();
                if (kind !== 'all' && kind !== 'session') this.state.attentionOnly = 'all';
                this.changeFilter();
            },
        });
        if (options.files) {
            this.filesBrowser = new TagFilesBrowser({
                port: options.files, store: options.store, openFile: options.open,
                renderRow: entry => this.createRow(entry), showEntries: entries => this.showDirectoryEntries(entries),
                onStateChange: () => this.syncFilesBrowserLayout(), report: options.report,
            });
        }
        this.selectButton = new TriStateSelectButton({
            className: 'workbench-tags-drawer__select-box',
            action: 'toggle-bulk-select',
            label: t('workbench.tags.bulkSelect'),
            onClick: () => this.handleSelectToggleClick(),
        });
        this.userChipBar = new TagChipBar({
            label: t('workbench.tags.group.user'),
            className: 'workbench-tags-drawer__chips',
            leading: this.selectButton.element,
            maxVisible: 10,
            moreLabel: count => t('workbench.tags.more', {count}),
            lessLabel: t('workbench.tags.less'),
            onSelect: id => this.selectTag(id),
            onContextMenu: (item, event) => this.openChipMenu(item, event),
        });
        this.projectChipBar = new TagChipBar({
            label: t('workbench.tags.group.projects'),
            className: 'workbench-tags-drawer__chips workbench-tags-drawer__chips--projects',
            maxVisible: 8,
            moreLabel: count => t('workbench.tags.more', {count}),
            lessLabel: t('workbench.tags.less'),
            onSelect: id => this.selectTag(id),
            onContextMenu: (item, event) => this.openProjectChipMenu(item, event),
        });
        this.viewport = new PagedListViewport({
            className: 'workbench-tags-drawer__list-wrap',
            listClassName: 'workbench-tags-drawer__list',
            loadMoreClassName: 'workbench-tags-drawer__more-rows',
            statusClassName: 'workbench-tags-drawer__list-status',
            scrollTopClassName: 'workbench-tags-drawer__scroll-top',
            scrollTopLabel: t('workbench.tags.scrollTop'),
            shouldAutoLoad: () => !!this.options.readPage && !this.retryPage && !this.selectionMode && this.selectedKeys.size === 0,
            onLoadMore: () => this.requestNextPage(),
        });
        this.list = this.viewport.list;
        this.pageStatus.className = 'workbench-tags-drawer__empty';
        this.pageStatus.setAttribute('role', 'status');
        this.buildLayout();
        document.addEventListener('visibilitychange', () => this.syncFilesVisibility(), {signal: this.abort.signal});
        this.unsubscribe = options.store.subscribe(() => {
            if (this.isVisible()) void this.refresh(true);
            else this.dirty = true;
        });
    }

    setVisible(visible: boolean): void {
        this.hostVisible = visible;
        this.syncFilesVisibility();
        if (!visible) this.actionMenu.open = false;
        if (this.isVisible() && this.dirty) void this.refresh();
        else if (this.isVisible()) this.syncSessionFamilies();
    }

    setExpanded(expanded: boolean): void {
        this.expanded = expanded;
        this.syncFilesVisibility();
        if (!expanded) this.actionMenu.open = false;
        if (this.isVisible() && this.dirty) void this.refresh();
        else if (this.isVisible()) this.syncSessionFamilies();
    }

    invalidate(): 'refreshing' | 'pending' | 'hidden' {
        this.dirty = true;
        if (!this.isVisible()) return 'hidden';
        if (this.loading) return 'pending';
        void this.refresh();
        return 'refreshing';
    }

    markStaleWhenHidden(): void {
        if (!this.isVisible()) this.dirty = true;
    }
    invalidateFiles(projectId?: string): void {this.filesBrowser?.invalidate(projectId);}
    private syncFilesVisibility(): void {
        this.filesBrowser?.setVisible(this.isVisible() && document.visibilityState !== 'hidden');
    }

    destroy(): void {
        this.abort.abort();
        clearTimeout(this.searchTimer);
        this.unsubscribe();
        this.kindControl.destroy();
        this.selectButton.destroy();
        this.userChipBar.destroy();
        this.projectChipBar.destroy();
        this.filesBrowser?.destroy();
        this.viewport.destroy();
        this.element.remove();
    }

    async browseProjectFiles(project: ProjectFolder, directoryPath?: string): Promise<void> {
        if (!this.filesBrowser) return;
        if (this.state.kind !== 'file') {
            this.state.kind = 'file';
            this.state.attentionOnly = 'all';
            this.kindControl.select('file', false);
        }
        await this.filesBrowser.enterProject(project, directoryPath);
    }

    private async ensureProjectsForFiles(): Promise<void> {
        if (!this.filesBrowser || this.loadingProjects) return;
        this.loadingProjects = true;
        try {
            const projects = await this.options.projects();
            if (this.abort.signal.aborted) return;
            this.knownProjects = [...projects];
            if (this.state.kind === 'file' && !this.filesBrowser.isBrowsingDirectory()) this.render();
        } catch (error) {
            this.options.report(error);
        } finally {
            this.loadingProjects = false;
        }
    }

    private showDirectoryEntries(entries: TaggedWorkbenchEntry[]): void {
        this.directoryEntries = entries;
        const keys = new Set(entries.map(entry => entry.key));
        for (const key of this.selectedKeys) if (!keys.has(key)) this.selectedKeys.delete(key);
        if (!this.selectedKeys.size) {this.selectionMode = false; this.lastSelectedKey = undefined;}
        this.updateBulkFooter();
    }

    private syncFilesBrowserLayout(): void {
        const browsing = Boolean(this.filesBrowser?.isBrowsingDirectory() && this.state.kind === 'file');
        if (this.filesBrowser) this.filesBrowser.element.hidden = !browsing;
        this.userChipBar.element.hidden = browsing;
        this.viewport.element.hidden = browsing;
        this.filterToggle.hidden = browsing;
        if (browsing) {
            this.filterPanel.hidden = true;
            this.selectionBar.hidden = true;
            this.bulkFooter.hidden = true;
        } else {
            this.render();
        }
    }

    private isVisible(): boolean {
        return this.hostVisible && this.expanded;
    }

    private buildSuperadminButton(): HTMLButtonElement {
        const superadminBtn = document.createElement('button');
        superadminBtn.type = 'button';
        superadminBtn.className = 'workbench-tags-drawer__superadmin';
        superadminBtn.dataset.action = 'create-superadmin-session';
        decorateButton(superadminBtn, ACTION_ICONS.superadminView, t('workbench.superadmin.createSession'), true);
        superadminBtn.addEventListener('click', () => {
            superadminBtn.disabled = true;
            void this.options.createSuperadminSession!().catch(this.options.report).finally(() => {superadminBtn.disabled = false;});
        }, {signal: this.abort.signal});
        return superadminBtn;
    }

    private buildLayout(): void {
        const toolbar = document.createElement('div');
        toolbar.className = 'workbench-tags-drawer__toolbar';
        this.searchInput.type = 'search';
        this.searchInput.maxLength = 512;
        this.searchInput.className = 'workbench-tags-drawer__search';
        this.searchInput.placeholder = t('workbench.tags.searchPlaceholder');
        this.searchInput.setAttribute('aria-label', t('workbench.tags.searchPlaceholder'));
        this.searchInput.addEventListener('input', () => {
            this.state.query = this.searchInput.value;
            this.filesBrowser?.setQuery(this.state.query);
            if (this.filesBrowser?.isBrowsingDirectory() && this.state.kind === 'file') return;
            this.changeFilter(200);
        }, {signal: this.abort.signal});
        this.filterToggle.type = 'button';
        this.filterToggle.className = 'workbench-tags-drawer__toggle';
        this.filterToggle.dataset.action = 'toggle-filters';
        this.filterToggle.addEventListener('click', () => {
            this.showFilters = !this.showFilters;
            this.updateFilterToggle();
            this.render();
        }, {signal: this.abort.signal});
        this.updateFilterToggle();
        toolbar.append(this.searchInput, this.filterToggle);
        if (this.options.createSuperadminSession) toolbar.append(this.buildSuperadminButton());
        toolbar.append(this.buildActionMenu());
        this.buildAttentionStrip();
        this.buildFilterPanel();
        this.buildBulkFooter();
        this.element.addEventListener('keydown', event => {
            if (event.key === 'Escape' && (this.selectionMode || this.selectedKeys.size > 0)) {
                event.stopPropagation();
                this.setSelectionMode(false);
            }
        }, {signal: this.abort.signal});
        this.element.append(toolbar, this.kindControl.element, this.userChipBar.element, this.filterPanel,
            ...(this.filesBrowser ? [this.filesBrowser.element] : []), this.selectionBar, this.viewport.element, this.bulkFooter);
    }

    private buildActionMenu(): HTMLElement {
        const menu = this.actionMenu, summary = document.createElement('summary'), items = document.createElement('div');
        menu.className = 'workbench-tags-drawer__menu';
        summary.dataset.action = 'tag-actions';
        summary.title = t('workbench.tags.moreActions');
        summary.setAttribute('aria-label', summary.title);
        summary.innerHTML = FILE_BROWSER_ICONS.more;
        items.className = 'workbench-tags-drawer__menu-items';
        const close = () => {menu.open = false; summary.focus();};
        this.appendMenuActions(items, close);
        const {signal} = this.abort;
        menu.addEventListener('keydown', event => {if (event.key === 'Escape' && menu.open) {event.stopPropagation(); close();}}, {signal});
        document.addEventListener('pointerdown', event => {if (!menu.contains(event.target as Node)) menu.open = false;}, {signal, capture: true});
        menu.append(summary, items);
        return menu;
    }

    private appendMenuActions(items: HTMLElement, close: () => void): void {
        const add = (action: string, icon: string, label: string, run: () => Promise<void>, button = document.createElement('button')) => {
            button.type = 'button';
            button.dataset.action = action;
            decorateButton(button, icon, label);
            button.onclick = () => {close(); void run().catch(this.options.report);};
            items.append(button);
            return button;
        };
        const {showActiveSessions, chooseProject: choose} = this.options;
        if (showActiveSessions) {
            const recent = add('recent-sessions', ACTION_ICONS.keypad, t('workbench.monitor.recentProjects'),
                () => showActiveSessions(this.selectedProjectIds()));
            const hint = document.createElement('small');
            hint.textContent = t('workbench.monitor.overviewHint');
            recent.lastElementChild!.append(hint);
            recent.setAttribute('aria-description', hint.textContent);
            items.append(document.createElement('hr'));
        }
        if (choose) {
            add('create-session', FILE_BROWSER_ICONS.newSession, t('workbench.tags.createProjectSession'), () => choose('create-session'));
            if (this.options.createSwarm) add('create-swarm', ACTION_ICONS.room, t('workbench.tags.createProjectSwarm'), () => choose('create-swarm'));
            items.append(document.createElement('hr'));
            if (this.options.files) add('browse-project-files', TOOLBOX_ICONS.files, t('workbench.tags.browseProjectFiles'), () => choose('browse-files'));
            add('open-project', PROJECT_ACTION_ICONS.enter, t('workbench.tags.openProject'), () => choose('open-project'));
            items.append(document.createElement('hr'));
        }
        add('refresh-tags', FILE_BROWSER_ICONS.refresh, t('workbench.tags.refresh'), () => this.refresh(true), this.refreshButton);
    }

    private buildBulkFooter(): void {
        this.bulkFooter.className = 'workbench-tags-drawer__footer';
        this.bulkFooter.hidden = true;
        const actions = document.createElement('div');
        actions.className = 'workbench-tags-drawer__footer-actions';
        this.bulkTagButton.type = 'button';
        this.bulkTagButton.dataset.bulkAction = 'bulk-edit-tags';
        this.bulkTagButton.className = 'workbench-tags-drawer__footer-btn workbench-tags-drawer__footer-btn--primary';
        this.bulkTagButton.textContent = t('workbench.tags.bulkAction');
        this.bulkTagButton.addEventListener('click', () => { void this.runBulkTagEdit(); }, {signal: this.abort.signal});
        this.bulkMoveButton.type = 'button';
        this.bulkMoveButton.dataset.bulkAction = 'bulk-move';
        this.bulkMoveButton.className = 'workbench-tags-drawer__footer-btn';
        this.bulkMoveButton.textContent = t('workbench.tags.bulkMove');
        this.bulkMoveButton.addEventListener('click', () => { void this.runBulkMove(); }, {signal: this.abort.signal});
        this.bulkArchiveButton.type = 'button';
        this.bulkArchiveButton.dataset.bulkAction = 'bulk-archive';
        this.bulkArchiveButton.className = 'workbench-tags-drawer__footer-btn';
        this.bulkArchiveButton.textContent = t('workbench.tags.bulkArchive');
        this.bulkArchiveButton.addEventListener('click', () => { void this.runBulkArchive(); }, {signal: this.abort.signal});
        this.bulkDeleteButton.type = 'button';
        this.bulkDeleteButton.dataset.bulkAction = 'bulk-delete';
        this.bulkDeleteButton.className = 'workbench-tags-drawer__footer-btn workbench-tags-drawer__footer-btn--danger';
        this.bulkDeleteButton.textContent = t('workbench.tags.bulkDelete');
        this.bulkDeleteButton.addEventListener('click', () => { void this.runBulkDelete(); }, {signal: this.abort.signal});
        this.bulkCancelButton.type = 'button';
        this.bulkCancelButton.className = 'workbench-tags-drawer__footer-cancel';
        this.bulkCancelButton.textContent = t('workbench.tags.bulkCancel');
        this.bulkCancelButton.addEventListener('click', () => this.setSelectionMode(false), {signal: this.abort.signal});
        actions.append(this.bulkTagButton, this.bulkMoveButton, this.bulkArchiveButton, this.bulkDeleteButton);
        this.selectionBar.className = 'workbench-tags-drawer__selection-bar';
        this.selectionBar.hidden = true;
        this.selectionBar.append(this.bulkCount, this.bulkCancelButton);
        this.bulkFooter.append(actions);
    }

    private syncSelection(): void {
        this.updateSelectToggle();
        this.updateBulkFooter();
        for (const row of this.element.querySelectorAll('.workbench-tag-row')) this.rowSelections.get(row)?.();
    }

    private setSelectionMode(enabled: boolean): void {
        this.selectionMode = enabled;
        if (!enabled) { this.selectedKeys.clear(); this.lastSelectedKey = undefined; }
        this.syncSelection();
    }

    private selectableEntries(): readonly TaggedWorkbenchEntry[] {
        if (this.filesBrowser?.isBrowsingDirectory()) return this.directoryEntries;
        return this.options.readPage || this.showAllRows
            ? this.visibleEntries
            : this.visibleEntries.slice(0, INITIAL_RENDER_LIMIT);
    }

    private handleSelectToggleClick(): void {
        if (!this.selectionMode && this.selectedKeys.size === 0) {
            this.setSelectionMode(true);
            return;
        }
        const targets = this.selectableEntries();
        if (!targets.length) { this.setSelectionMode(false); return; }
        const selectedCount = targets.filter(entry => this.selectedKeys.has(entry.key)).length;
        if (selectedCount === targets.length) {
            this.setSelectionMode(false);
            return;
        } else {
            for (const entry of targets) this.selectedKeys.add(entry.key);
        }
        this.syncSelection();
    }

    private updateSelectToggle(): void {
        const targets = this.selectableEntries();
        const selectedCount = targets.filter(entry => this.selectedKeys.has(entry.key)).length;
        const state: 'false' | 'mixed' | 'true' = selectedCount > 0 && selectedCount === targets.length
            ? 'true' : selectedCount > 0 ? 'mixed' : 'false';
        const active = this.selectionMode || selectedCount > 0;
        const label = !active ? t('workbench.tags.bulkSelect')
            : state === 'true' ? t('workbench.tags.bulkClearSelection')
            : t('workbench.tags.bulkSelectAll');
        this.selectButton.setState(state, active, label);
    }

    private selectedEntries(): TaggedWorkbenchEntry[] {
        const entries = this.filesBrowser?.isBrowsingDirectory() ? this.directoryEntries : this.entries.flatMap(tagFamilyRows);
        return entries.filter(entry => this.selectedKeys.has(entry.key));
    }

    private toggleRowSelection(entry: TaggedWorkbenchEntry, shiftKey: boolean): void {
        if (shiftKey && this.lastSelectedKey) {
            const keys = this.selectableEntries().map(item => item.key);
            for (const key of visibleSelectionRange(keys, this.lastSelectedKey, entry.key)) this.selectedKeys.add(key);
        } else if (this.selectedKeys.has(entry.key)) {
            this.selectedKeys.delete(entry.key);
        } else {
            this.selectedKeys.add(entry.key);
        }
        this.lastSelectedKey = entry.key;
        this.selectionMode = this.selectedKeys.size > 0;
        this.syncSelection();
    }

    private toMeta(entry: TaggedWorkbenchEntry): ResourceTagMeta {
        return {
            key: entry.key, projectId: entry.projectId, kind: entry.kind,
            path: entry.path, title: entry.title,
            ...(entry.relativePath ? {relativePath: entry.relativePath} : {}),
        };
    }

    private async openTagEditor(open: (dialog: typeof import('./tag-editor-dialog')) => Promise<void>): Promise<void> {
        const {signal} = this.abort;
        if (signal.aborted) return;
        try {
            const [dialog] = await Promise.all([import('./tag-editor-dialog'), this.options.store.ensureLoaded()]);
            if (!signal.aborted) await open(dialog);
        } catch (error) {
            if (!signal.aborted) this.options.report(error);
        }
    }

    private async runBulkTagEdit(): Promise<void> {
        const selected = this.selectedEntries();
        if (!selected.length) return;
        const systemTags = [...new Set(selected.map(entry => entry.systemTagLabel))];
        await this.openTagEditor(({openBulkResourceTagEditor}) => openBulkResourceTagEditor({
            store: this.options.store,
            resourceKeys: selected.map(entry => entry.key),
            metas: selected.map(entry => this.toMeta(entry)),
            systemTags,
            onError: this.options.report,
        }));
    }

    private async runBulkMove(): Promise<void> {
        const selected = this.selectedEntries();
        if (!selected.length || !this.options.onBulkMove || !this.options.canBulkMove?.(selected)) return;
        try {
            await this.options.onBulkMove(selected);
            this.setSelectionMode(false);
            await this.refresh(true);
        } catch (error) { this.options.report(error); }
    }

    private async runBulkArchive(): Promise<void> {
        const selected = this.selectedEntries(), target = !this.state.archived;
        if (this.archiving || !selected.length || !this.options.onBulkArchive || !this.options.canBulkArchive?.(selected, target)) return;
        this.archiving = true;
        this.updateBulkFooter();
        try {
            if (await this.options.onBulkArchive(selected, target) === false) return;
            this.setSelectionMode(false);
            await this.refresh(true);
        } catch (error) { this.options.report(error); }
        finally { this.archiving = false; this.updateBulkFooter(); }
    }

    private async runBulkDelete(): Promise<void> {
        const selected = this.selectedEntries();
        if (this.deleting || !selected.length || !this.options.onBulkDelete || !this.options.canBulkDelete?.(selected)) return;
        this.deleting = true;
        this.updateBulkFooter();
        try {
            if (await this.options.onBulkDelete(selected) === false) return;
            this.setSelectionMode(false);
            await this.refresh(true);
        } catch (error) { this.options.report(error); }
        finally { this.deleting = false; this.updateBulkFooter(); }
    }

    private buildAttentionStrip(): void {
        this.attentionStrip.className = 'workbench-tags-drawer__attention';
        this.attentionStrip.hidden = true;
        this.attentionButton.type = 'button';
        this.attentionButton.className = 'workbench-tags-drawer__attention-btn workbench-tags-drawer__attention-btn--attention';
        this.attentionButton.addEventListener('click', () => this.toggleAttentionFilter('attention'), {signal: this.abort.signal});
        this.runningButton.type = 'button';
        this.runningButton.className = 'workbench-tags-drawer__attention-btn workbench-tags-drawer__attention-btn--running';
        this.runningButton.addEventListener('click', () => this.toggleAttentionFilter('running'), {signal: this.abort.signal});
        this.attentionStrip.append(this.attentionButton, this.runningButton);
    }

    private buildFilterPanel(): void {
        this.filterPanel.className = 'workbench-tags-drawer__filters';
        this.filterPanel.hidden = true;
        this.filterBar.className = 'workbench-tags-drawer__filter-bar';
        this.filterActions.className = 'workbench-tags-drawer__filter-actions';
        this.invertProjectsButton.type = 'button';
        this.invertProjectsButton.className = 'workbench-tags-drawer__filter-action';
        this.invertProjectsButton.dataset.action = 'invert-projects';
        this.invertProjectsButton.textContent = t('workbench.tags.invertProjects');
        this.invertProjectsButton.hidden = true;
        this.invertProjectsButton.addEventListener('click', () => this.invertProjects(), {signal: this.abort.signal});
        this.resetFiltersButton.type = 'button';
        this.resetFiltersButton.className = 'workbench-tags-drawer__filter-action';
        this.resetFiltersButton.dataset.action = 'reset-filters';
        this.resetFiltersButton.textContent = t('workbench.tags.resetFilters');
        this.resetFiltersButton.hidden = true;
        this.resetFiltersButton.addEventListener('click', () => this.resetFilters(), {signal: this.abort.signal});
        this.archivedButton.type = 'button';
        this.archivedButton.className = 'workbench-tags-drawer__archived-toggle';
        this.archivedButton.dataset.action = 'toggle-archived';
        this.archivedButton.textContent = t('workbench.tags.showArchived');
        this.archivedButton.setAttribute('aria-pressed', 'false');
        this.archivedButton.addEventListener('click', () => this.toggleArchivedFilter(), {signal: this.abort.signal});
        this.filterActions.append(this.invertProjectsButton, this.resetFiltersButton);
        this.filterBar.append(this.archivedButton, this.attentionStrip, this.filterActions);
        this.filterPanel.append(this.filterBar, this.projectChipBar.element);
    }

    private toggleArchivedFilter(): void {
        this.state.archived = !this.state.archived;
        this.updateFilterToggle();
        this.changeFilter();
    }

    private invertProjects(): void {
        const next = invertProjectSelection(activeTagIds(this.state), this.availableProjectIds);
        this.state.selectedTagIds = next;
        this.state.selectedTagId = next[0] ?? TAG_ID_ALL;
        this.updateFilterToggle();
        this.changeFilter();
    }

    private resetFilters(): void {
        this.state.attentionOnly = 'all';
        this.state.archived = false;
        const next = toggleTagSelection(activeTagIds(this.state), TAG_ID_ALL_PROJECTS);
        this.state.selectedTagIds = next;
        this.state.selectedTagId = next[0] ?? TAG_ID_ALL;
        this.updateFilterToggle();
        this.changeFilter();
    }

    private updateFilterToggle(): void {
        const selectedProjects = activeTagIds(this.state).filter(id => id.startsWith('@project:'));
        const archivedActive = Boolean(this.state.archived);
        const activeCount = Number(this.state.attentionOnly !== 'all') + Number(archivedActive) + selectedProjects.length;
        const label = activeCount > 0
            ? t('workbench.tags.filtersActive', {count: activeCount})
            : t('workbench.tags.filters');
        decorateButton(this.filterToggle, ACTION_ICONS.filter, label, true);
        if (activeCount) this.filterToggle.append(String(activeCount));
        this.filterToggle.classList.toggle('is-active', this.showFilters || activeCount > 0);
        this.filterToggle.setAttribute('aria-expanded', String(this.showFilters));
        this.archivedButton.hidden = !this.showFilters && !archivedActive;
        this.archivedButton.classList.toggle('is-active', archivedActive);
        this.archivedButton.setAttribute('aria-pressed', String(archivedActive));
        this.invertProjectsButton.hidden = !this.showFilters
            || this.availableProjectIds.length < 2
            || selectedProjects.length === 0
            || selectedProjects.length >= this.availableProjectIds.length;
        this.resetFiltersButton.hidden = activeCount === 0;
        this.filterActions.hidden = this.invertProjectsButton.hidden && this.resetFiltersButton.hidden;
        this.filterBar.hidden = this.archivedButton.hidden && this.attentionStrip.hidden && this.filterActions.hidden;
    }

    private toggleAttentionFilter(target: 'attention' | 'running'): void {
        this.state.attentionOnly = this.state.attentionOnly === target ? 'all' : target;
        this.updateFilterToggle();
        this.changeFilter();
    }

    private selectTag(id: string): void {
        const next = toggleTagSelection(activeTagIds(this.state), id);
        this.state.selectedTagIds = next;
        this.state.selectedTagId = next[0] ?? TAG_ID_ALL;
        this.updateFilterToggle();
        this.changeFilter();
    }

    private userChipSelection(): string[] {
        const active = activeTagIds(this.state).filter(id => !id.startsWith('@project:'));
        return active.length ? active : [TAG_ID_ALL];
    }

    private selectedProjectIds(): string[] {
        return activeTagIds(this.state).filter(id => id.startsWith('@project:')).map(id => id.slice('@project:'.length));
    }

    private projectChipSelection(): string[] {
        const active = activeTagIds(this.state).filter(id => id.startsWith('@project:'));
        return active.length ? active : [TAG_ID_ALL_PROJECTS];
    }

    private updateProjectChips(projects: readonly TagChipItem[]): void {
        this.availableProjectIds = projects.map(item => item.id);
        this.projectChipBar.setVisible(this.showFilters && projects.length > 0);
        const items = projects.length
            ? [{id: TAG_ID_ALL_PROJECTS, label: t('workbench.tags.allProjects'), system: true}, ...projects]
            : [];
        this.projectChipBar.update(items, this.projectChipSelection());
    }

    private refreshing?: Promise<void>;
    async firstResource(): Promise<string | undefined> {
        await this.refreshing;
        if (!this.isVisible() || this.abort.signal.aborted || this.loading) return;
        return this.selectableEntries().find(entry => entry.kind !== 'directory')?.path;
    }

    private refresh(force = false): Promise<void> {
        if (!force && this.loading && this.refreshing) return this.refreshing;
        return this.refreshing = this.refreshEntries(force);
    }

    private async refreshEntries(force: boolean): Promise<void> {
        if (!force && this.loading) return;
        if (this.options.readPage) {
            clearTimeout(this.searchTimer);
            this.dirty = false;
            this.viewport.resetScroll();
            await this.loadPage();
            return;
        }
        const generation = ++this.loadGeneration;
        this.loading = true;
        this.dirty = false;
        this.refreshButton.disabled = true;
        if (!this.entries.length) this.renderMessage(t('workbench.tags.loading'));
        const started = performance.now(), operationId = randomUUID();
        try {
            const [, projects] = await Promise.all([this.options.store.ensureLoaded(), this.options.projects()]);
            const projectIds = projects.map(project => project.project.id);
            const [sessions, roomsByProject] = await Promise.all([
                this.readSessions(projectIds),
                this.readRooms(projectIds),
            ]);
            if (generation !== this.loadGeneration || this.abort.signal.aborted) return;
            this.knownProjects = [...projects];
            this.entries = buildTaggedEntries({
                projects, sessions, roomsByProject,
                showDream: this.options.showDream,
                store: this.options.store,
                localStatus: this.options.localStatus,
            });
            this.render();
            log.debug('tags.drawer.load', {operationId, stage: 'read', result: 'success',
                projectCount: projects.length, entryCount: this.entries.length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (generation !== this.loadGeneration || this.abort.signal.aborted) return;
            this.renderRetry();
            this.options.report(error);
            log.warn('tags.drawer.load', {operationId, stage: 'read', result: 'failure',
                code: (error as {code?: string})?.code ?? 'TAG_DRAWER_LOAD_FAILED', durationMs: Math.round(performance.now() - started)});
        } finally {
            if (generation === this.loadGeneration) {
                this.loading = false;
                this.finishRefresh();
            }
        }
    }

    private async readSessions(projectIds: string[]): Promise<readonly RecentProjectSession[]> {
        if (!projectIds.length || !this.options.recentSessions) return [];
        try { return await this.options.recentSessions(projectIds); }
        catch { return []; }
    }

    private async readRooms(projectIds: string[]): Promise<Map<string, readonly RoomSummary[]>> {
        const result = new Map<string, readonly RoomSummary[]>();
        if (!projectIds.length || !this.options.listRooms) return result;
        const settled = await Promise.allSettled(projectIds.map(async id => [id, await this.options.listRooms!(id)] as const));
        for (const item of settled) {
            if (item.status === 'fulfilled') result.set(item.value[0], item.value[1]);
        }
        return result;
    }

    private render(): void {
        if (this.filesBrowser?.isBrowsingDirectory()) {this.filesBrowser.renderEntries(); return;}
        if (this.options.readPage) {this.renderPaged(); return;}
        const hasTaggedFiles = Boolean(this.options.files) || this.entries.some(entry => entry.kind === 'file' || entry.kind === 'directory');
        this.kindControl.setItemHidden('file', !hasTaggedFiles);
        if (!hasTaggedFiles && this.state.kind === 'file') {
            this.state.kind = 'all';
            this.kindControl.select('all', false);
        }
        const kindEntries = this.state.kind === 'all' ? this.entries : this.entries.filter(entry => matchesKindFilter(entry.kind, this.state.kind));
        const {userChips, projectChips, attentionCount, runningCount} = buildTagChips(kindEntries, this.options.store, this.showFilters);
        this.renderAttention(attentionCount, runningCount);
        this.userChipBar.update(userChips, this.userChipSelection());
        this.updateProjectChips(projectChips);
        this.updateFilterToggle();
        this.filterPanel.hidden = this.filterBar.hidden && this.projectChipBar.element.hidden;
        const filtered = filterTaggedEntries(this.entries, this.state);
        this.renderEntries(filtered);
    }

    private renderAttention(attentionCount: number, runningCount: number): void {
        const hasAny = attentionCount > 0 || runningCount > 0;
        this.attentionStrip.hidden = !hasAny;
        if (!hasAny) {
            if (this.state.attentionOnly !== 'all') this.state.attentionOnly = 'all';
            return;
        }
        this.attentionButton.hidden = attentionCount === 0;
        this.attentionButton.textContent = `${t('workbench.tags.attention')} (${attentionCount})`;
        this.attentionButton.classList.toggle('is-active', this.state.attentionOnly === 'attention');
        this.attentionButton.setAttribute('aria-pressed', String(this.state.attentionOnly === 'attention'));
        this.runningButton.hidden = runningCount === 0;
        this.runningButton.textContent = `${t('workbench.tags.running')} (${runningCount})`;
        this.runningButton.classList.toggle('is-active', this.state.attentionOnly === 'running');
        this.runningButton.setAttribute('aria-pressed', String(this.state.attentionOnly === 'running'));
    }

    private requestNextPage(): void {
        if (this.isVisible() && this.nextCursor && !this.loading) void this.loadPage(this.nextCursor);
    }

    private changeFilter(delay = 0): void {
        this.showAllRows = false;
        if (!this.options.readPage) {this.render(); return;}
        clearTimeout(this.searchTimer);
        ++this.loadGeneration;
        this.nextCursor = undefined;
        this.partial = false;
        this.retryPage = false;
        this.entries = [];
        this.selectedKeys.clear();
        this.viewport.resetScroll();
        this.loading = true;
        this.renderPaged();
        if (delay) this.searchTimer = setTimeout(() => {void this.refresh(true);}, delay);
        else void this.refresh(true);
    }

    private async loadPage(cursor?: string): Promise<void> {
        const generation = ++this.loadGeneration, operationId = randomUUID(), started = performance.now();
        this.loading = true;
        this.refreshButton.disabled = true;
        this.renderPageControls();
        try {
            const key = this.activeSessionKey;
            const expand = key && this.sessionPath.has(key) && this.isVisible() && !document.hidden;
            const page = await this.options.readPage!({...this.state, cursor, ...(expand && {expandedSessionKey: key})});
            if (!this.acceptsPage(generation)) return;
            this.applyPage(page, cursor);
            log.debug('tags.drawer.page', {operationId, stage: cursor ? 'continuation' : 'initial',
                result: page.failures.length ? 'partial' : 'success', code: page.failures[0]?.code,
                count: page.rows.length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (!this.acceptsPage(generation)) return;
            this.retryPage = true;
            this.options.report(error);
            log.warn('tags.drawer.page', {operationId, stage: cursor ? 'continuation' : 'initial', result: 'failure',
                code: (error as {code?: string})?.code ?? 'TAG_DRAWER_LOAD_FAILED', durationMs: Math.round(performance.now() - started)});
        } finally {
            if (this.acceptsPage(generation)) {
                this.loading = false;
                if (!cursor) this.renderPaged();
                else this.renderPageControls();
                this.finishRefresh();
            }
        }
    }

    private acceptsPage(generation: number): boolean {
        return generation === this.loadGeneration && !this.abort.signal.aborted;
    }

    private finishRefresh(): void {
        this.refreshButton.disabled = false;
        if (this.dirty && this.isVisible() && !this.abort.signal.aborted) void this.refresh();
    }

    private applyPage(page: WorkbenchTagPage, cursor?: string): void {
        this.partial = (cursor !== undefined && this.partial) || page.failures.length > 0 || !!cursor && page.cursor === cursor;
        this.retryPage = false;
        if (page.facets) {this.facets = page.facets; this.facetChips = undefined;}
        this.nextCursor = page.cursor !== cursor ? page.cursor : undefined;
        const previous = new Set(cursor ? this.entries.map(entry => entry.key) : []);
        const rows = page.rows.filter(row => !previous.has(row.key)).map(row => this.pagedRow(row));
        if (!cursor) {this.entries = rows; return;}
        this.entries.push(...rows);
        this.visibleEntries = this.entries;
        this.viewport.insertBeforeFooter(...rows.map(row => this.createFamily(row)));
        this.updateSelectToggle();
    }

    private pagedRow(row: WorkbenchTagRow): TaggedWorkbenchEntry {
        const local = this.options.localStatus?.(row.path), phaseAttention = tagAttention(row.phase);
        return {...row, children: row.children?.map(child => this.pagedRow(child)),
            userTags: row.tags, systemTagId: projectTagId(row.projectId), systemTagLabel: '#' + row.projectName,
            attention: local?.attention ?? phaseAttention,
            statusText: local?.statusText ?? (row.phase && phaseAttention !== 'idle' ? monitorPhaseLabel(row.phase) : undefined)};
    }

    private renderPaged(): void {
        if (this.filesBrowser?.isBrowsingDirectory()) {this.filesBrowser.renderEntries(); return;}
        const facets = this.facets;
        this.kindControl.setItemHidden('file', !this.options.files && !facets?.hasFiles && this.state.kind !== 'file');
        this.renderPagedChips();
        const supportsAttention = this.state.kind === 'all' || this.state.kind === 'session';
        this.attentionStrip.hidden = !supportsAttention || (!this.showFilters && this.state.attentionOnly === 'all');
        for (const [kind, button] of [['attention', this.attentionButton], ['running', this.runningButton]] as const) {
            const active = this.state.attentionOnly === kind;
            button.hidden = !this.showFilters && !active;
            button.textContent = t(`workbench.tags.${kind}`);
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
        }
        this.updateFilterToggle();
        this.filterPanel.hidden = this.filterBar.hidden && this.projectChipBar.element.hidden;
        this.renderEntries(this.entries);
        this.renderPageControls();
    }

    private renderPagedChips(): void {
        const {users, projects} = this.facetChips ??= this.buildFacetChips();
        this.userChipBar.update([{id: TAG_ID_ALL, label: t('workbench.tags.all')}, ...users,
            {id: TAG_ID_UNTAGGED, label: t('workbench.tags.untagged')}], this.userChipSelection());
        this.updateProjectChips(projects);
    }

    private buildFacetChips(): {users: TagChipItem[]; projects: TagChipItem[]} {
        const pinned = new Set(this.facets?.pinned.map(tag => tag.toLowerCase()));
        const tags = [...(this.facets?.tags ?? [])];
        tags.sort((a, b) => Number(pinned.has(b.toLowerCase())) - Number(pinned.has(a.toLowerCase())) || a.localeCompare(b));
        const users = tags.map(tag => ({id: userTagId(tag), label: pinned.has(tag.toLowerCase()) ? '★ ' + tag : tag,
            title: tag, pinned: pinned.has(tag.toLowerCase())}));
        const projects = this.facets?.projects.map(project => ({id: projectTagId(project.id), label: '#' + project.name, system: true})) ?? [];
        return {users, projects};
    }

    private renderPageControls(): void {
        if (this.partial || this.loading && this.entries.length === 0) {
            this.pageStatus.textContent = t(this.loading ? 'workbench.tags.loading' : 'workbench.tags.partial');
            this.list.prepend(this.pageStatus);
        } else this.pageStatus.remove();
        if (this.retryPage && !this.nextCursor) {this.viewport.setFooter({mode: 'none'}); this.renderRetry(); return;}
        if (!this.nextCursor) {
            this.viewport.setFooter(!this.loading && this.entries.length > 0
                ? {mode: 'status', text: t('workbench.tags.loadedAll', {count: this.entries.length})}
                : {mode: 'none'});
            return;
        }
        const label = this.loading ? t('workbench.tags.loading')
            : this.retryPage ? t('workbench.tags.retry')
            : this.entries.length > 0 ? t('workbench.tags.nextPageLoaded', {count: this.entries.length})
            : t('workbench.tags.nextPage');
        this.viewport.setFooter({mode: 'more', label, disabled: this.loading});
    }

    private renderEntries(entries: readonly TaggedWorkbenchEntry[]): void {
        this.list.replaceChildren();
        const existingKeys = new Set(this.entries.flatMap(tagFamilyRows).map(item => item.key));
        for (const key of [...this.selectedKeys]) if (!existingKeys.has(key)) this.selectedKeys.delete(key);
        this.visibleEntries = [...entries];
        this.updateSelectToggle();
        this.updateBulkFooter();
        const showFileProjects = Boolean(this.filesBrowser && this.state.kind === 'file' && !this.filesBrowser.isBrowsingDirectory());
        if (showFileProjects) {
            const selectedProjects = new Set(this.selectedProjectIds());
            this.filesBrowser!.updateProjectOverview(this.knownProjects, selectedProjects, entries.length > 0);
            if (!this.filesBrowser!.projectList.hidden) this.list.append(this.filesBrowser!.projectList);
        }
        if (!entries.length && !this.loading && !this.partial) {
            if (showFileProjects && !this.filesBrowser!.projectList.hidden) {
                const hint = document.createElement('p');
                hint.className = 'workbench-tags-drawer__empty';
                hint.textContent = t('workbench.tags.emptyFiles');
                this.list.append(hint);
            } else {
                this.renderMessage(t('workbench.tags.empty'));
            }
            return;
        }
        const visible = this.options.readPage || this.showAllRows ? entries : entries.slice(0, INITIAL_RENDER_LIMIT);
        for (const entry of visible) this.list.append(this.createFamily(entry));
        if (!this.options.readPage && entries.length > INITIAL_RENDER_LIMIT) {
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'workbench-tags-drawer__more-rows';
            toggle.textContent = this.showAllRows
                ? t('workbench.tags.collapse')
                : t('workbench.tags.showAll', {count: entries.length});
            toggle.addEventListener('click', () => { this.showAllRows = !this.showAllRows; this.render(); });
            this.list.append(toggle);
        }
    }

    private archiving = false;
    private deleting = false;
    private updateBulkFooter(): void {
        const selected = this.selectedEntries();
        const active = this.selectionMode || selected.length > 0;
        this.element.classList.toggle('is-selecting', active);
        this.selectionBar.hidden = !active;
        this.bulkFooter.hidden = !active;
        if (!active) return;
        const targetArchived = !this.state.archived;
        this.bulkCount.textContent = t('workbench.tags.bulkSelectedCount', {count: selected.length});
        this.bulkTagButton.disabled = selected.length === 0;
        const canMove = selected.length > 0 && !!this.options.onBulkMove && !!this.options.canBulkMove?.(selected);
        const canArchive = selected.length > 0 && !!this.options.onBulkArchive && !!this.options.canBulkArchive?.(selected, targetArchived);
        const canDelete = selected.length > 0 && !!this.options.onBulkDelete && !!this.options.canBulkDelete?.(selected);
        this.bulkMoveButton.hidden = !this.options.onBulkMove;
        this.bulkMoveButton.disabled = !canMove;
        this.bulkArchiveButton.hidden = !this.options.onBulkArchive;
        this.bulkArchiveButton.textContent = t(targetArchived ? 'workbench.tags.bulkArchive' : 'workbench.tags.bulkUnarchive');
        this.bulkArchiveButton.disabled = this.archiving || !canArchive;
        this.bulkDeleteButton.hidden = !this.options.onBulkDelete;
        this.bulkDeleteButton.disabled = this.deleting || !canDelete;
    }

    private readonly expandedFamilies = new Set<string>();
    private readonly sessionToggles = new WeakMap<Element, () => void>();
    private activeSessionKey?: string;
    private sessionPath = new Set<string>();

    setActiveSession(id?: string): void {
        const key = id && 'session:' + id;
        if (this.activeSessionKey === key) return;
        this.activeSessionKey = key;
        this.sessionPath = new Set(key ? [key] : []);
        if (key) this.includeSessionParents(this.entries, key);
        if (this.isVisible()) this.syncSessionFamilies();
    }

    private includeSessionParents(rows: readonly TaggedWorkbenchEntry[], key: string): boolean {
        return rows.some(row => {
            if (row.key === key) return true;
            if (!row.children || !this.includeSessionParents(row.children, key)) return false;
            this.sessionPath.add(row.key);
            return true;
        });
    }

    private syncSessionFamilies(): void {
        for (const toggle of this.list.querySelectorAll('.workbench-tag-family__toggle'))
            this.sessionToggles.get(toggle)?.();
    }

    private createFamily(entry: TaggedWorkbenchEntry): HTMLElement {
        if (!entry.hasChildren && !entry.children?.length) return this.createRow(entry);
        const family = document.createElement('div'), children = document.createElement('div');
        children.className = 'workbench-tag-family__children';
        const toggle = document.createElement('button');
        toggle.type = 'button'; toggle.className = 'workbench-tag-family__toggle';
        const label = t(roomRoute(entry.path)?.chain?'room.workflow.children':entry.kind === 'swarm' ? 'workbench.tags.swarmBranches' : 'workbench.tags.childSessions');
        toggle.title = label; toggle.setAttribute('aria-label', label);
        const show = (open: boolean) => {
            toggle.setAttribute('aria-expanded', String(open));
            children.hidden = !open;
            if (open && !children.firstChild) this.showFamilyChildren(entry, children);
        };
        family.append(this.createRow(entry, toggle), children);
        this.bindFamilyToggle(entry, toggle, show);
        return family;
    }

    private bindFamilyToggle(entry: TaggedWorkbenchEntry, toggle: HTMLButtonElement, show: (open: boolean) => void): void {
        const session = entry.kind === 'session' && entry.key.startsWith('session:');
        const expanded = () => session ? this.sessionPath : this.expandedFamilies;
        const sync = () => show(expanded().has(entry.key) && (!session || this.isVisible()));
        if (session) this.sessionToggles.set(toggle, sync);
        toggle.onclick = () => {
            const keys = expanded();
            if (!keys.has(entry.key) && session && entry.key !== this.activeSessionKey) {
                void this.options.open(entry.path).catch(this.options.report);
                return;
            }
            if (keys.has(entry.key)) keys.delete(entry.key); else keys.add(entry.key);
            sync();
        };
        sync();
    }

    private showFamilyChildren(entry: TaggedWorkbenchEntry, host: HTMLElement): void {
        if (entry.children) {host.replaceChildren(...entry.children.map(child => this.createFamily(child))); return;}
        if (!this.options.readPage) return;
        host.textContent = t('workbench.tags.loading');
        const request = {query: '', kind: 'all' as const, attentionOnly: 'all' as const, selectedTagId: TAG_ID_ALL,
            familyParent: {projectId: entry.projectId, path: entry.path}};
        void this.options.readPage(request).then(page => {
            if (this.abort.signal.aborted) return;
            entry.children = page.rows.map(row => this.pagedRow(row));
            host.replaceChildren(...entry.children.map(child => this.createFamily(child)));
        }).catch(error => {
            if (this.abort.signal.aborted) return;
            host.replaceChildren();
            this.options.report(error);
        });
    }

    private createRow(entry: TaggedWorkbenchEntry, disclosure?: HTMLButtonElement): HTMLElement {
        const selected = this.selectedKeys.has(entry.key);
        const route = roomRoute(entry.path);
        const roomBranch = Boolean((route?.roomId && route.branchId) || route?.invocationId);
        const main = this.createOpenButton(entry, roomBranch);
        const navigation = entry.kind === 'session' || entry.kind === 'swarm';
        const icon = navigation ? conversationIcon(entry) : entry.kind === 'dream' ? ACTION_ICONS.calendarView
            : fileTypeIcon(entry.relativePath ?? entry.path, entry.kind === 'directory');
        const lead = roomBranch ? undefined : this.createLeadCheckbox(entry, icon, selected);
        const conversation = navigation ? this.createConversationRow(entry, main, disclosure, selected, icon, lead) : undefined;
        const row = conversation?.row ?? document.createElement('div');
        row.classList.add('workbench-tag-row');
        row.classList.toggle('workbench-tag-row--conversation', navigation);
        row.classList.toggle('is-selected', selected);
        row.dataset.kind = entry.kind;
        row.dataset.attention = entry.attention;
        if (!navigation) {
            if (lead) row.append(lead);
            main.append(this.createTopLine(entry), this.createMetaLine(entry));
            row.append(main);
        }
        if (lead) this.bindSelection(row, entry, lead, conversation?.setSelected);
        row.addEventListener('click', event => {
            if (event.target instanceof Element && !event.target.closest('button, input, a, [role="button"]'))
                this.activateRow(entry, roomBranch, event);
        });
        return row;
    }

    private bindSelection(row: HTMLElement, entry: TaggedWorkbenchEntry, lead: ReturnType<typeof createSelectionLead>,
        setSelected?: (selected: boolean) => void): void {
        row.append(this.createRowActions(entry));
        this.rowSelections.set(row, () => {
            const checked = this.selectedKeys.has(entry.key);
            row.classList.toggle('is-selected', checked);
            lead.setSelection(checked, this.selectionMode);
            setSelected?.(checked);
        });
    }

    private createLeadCheckbox(entry: TaggedWorkbenchEntry, iconHtml: string, selected: boolean) {
        const lead = createSelectionLead({iconHTML: iconHtml, label: entry.title, selected,
            selectionMode: this.selectionMode || this.selectedKeys.size > 0,
            toggle: event => this.toggleRowSelection(entry, event.shiftKey)});
        lead.classList.add('workbench-tag-row__lead');
        return lead;
    }

    private createRowActions(entry: TaggedWorkbenchEntry): HTMLElement {
        const canArchive = !!this.options.onArchive && !!this.options.canArchive?.(entry);
        if (!canArchive) return this.createEditButton(entry);
        const actions = document.createElement('div');
        actions.className = 'workbench-tag-row__actions';
        actions.append(this.createEditButton(entry), this.createArchiveButton(entry));
        return actions;
    }

    private createArchiveButton(entry: TaggedWorkbenchEntry): HTMLButtonElement {
        const archived = Boolean(entry.archived);
        return archiveButton(archived, async () => {
            if (await this.options.onArchive!(entry, !archived) !== false) await this.refresh(true);
        }, this.options.report);
    }

    private createOpenButton(entry: TaggedWorkbenchEntry, roomBranch: boolean): HTMLButtonElement {
        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'workbench-tag-row__main';
        const fullRel = entry.relativePath ? displayRelativePath(entry.relativePath) : '';
        main.title = fullRel ? `${entry.projectName} · /${fullRel}` : `${entry.title} · ${entry.projectName}`;
        main.addEventListener('click', event => this.activateRow(entry, roomBranch, event));
        return main;
    }

    private activateRow(entry: TaggedWorkbenchEntry, roomBranch: boolean, event: MouseEvent): void {
        if (!roomBranch && (event.ctrlKey || event.metaKey || event.shiftKey)) {
            event.preventDefault();
            this.toggleRowSelection(entry, event.shiftKey);
            return;
        }
        if (this.selectionMode || this.selectedKeys.size) this.setSelectionMode(false);
        if (entry.kind === 'directory' && this.filesBrowser) {
            const project = this.filesBrowser.currentProject() ?? this.knownProjects.find(item => item.project.id === entry.projectId);
            if (project) void this.browseProjectFiles(project, entry.path);
            else void this.options.open(entry.path).catch(this.options.report);
        } else void this.options.open(entry.path).catch(this.options.report);
    }

    private createConversationRow(entry: TaggedWorkbenchEntry, title: HTMLButtonElement, disclosure: HTMLButtonElement | undefined, selected: boolean, icon: string, leading?: HTMLElement) {
        title.classList.add('workbench-tag-row__title');
        title.textContent = [entry.title,entry.progress].filter(Boolean).join(' · ');
        const details = navigationTimeDetails({createdAt: entry.createdAt, modifiedAt: entry.activityAt}, nestOSVFSPresentation,
            {missingText: '—', modifiedLabel: t('project.lastActivity')});
        const kind = entry.attention === 'attention' ? 'blocked' : entry.attention === 'idle' ? undefined : entry.attention;
        const navigation = createNavigationRow(title, {
            icon, selected, leading,
            details, modifiedAt: entry.activityAt, locale: nestOSVFSPresentation.locale,
            status: {kind, tooltip: entry.statusText}, disclosure,
        });
        if (entry.statusText && !kind) title.title += '\n' + entry.statusText;
        const tags = this.createMetaLine(entry, false);
        if (tags.childElementCount) navigation.details.append(tags);
        return navigation;
    }

    private createEditButton(entry: TaggedWorkbenchEntry): HTMLButtonElement {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'workbench-tag-row__edit';
        edit.title = t('workbench.tags.edit');
        edit.setAttribute('aria-label', t('workbench.tags.edit'));
        edit.textContent = '#';
        edit.addEventListener('click', event => {
            event.stopPropagation();
            void this.openTagEditor(({openResourceTagEditor}) => openResourceTagEditor({
                store: this.options.store,
                resourceKey: entry.key,
                resourceTitle: entry.title,
                meta: this.toMeta(entry),
                systemTags: [entry.systemTagLabel],
                onError: this.options.report,
            }));
        });
        return edit;
    }

    private createTopLine(entry: TaggedWorkbenchEntry): HTMLElement {
        const top = document.createElement('div');
        top.className = 'workbench-tag-row__top';
        const title = document.createElement('span');
        title.className = 'workbench-tag-row__title';
        title.textContent = formatDisplayLabel(entry.title);
        top.append(title);
        if (entry.activityAt > 0) {
            const time = document.createElement('span');
            time.className = 'workbench-tag-row__time';
            time.textContent = workbenchTimestamp(new Date(entry.activityAt)).text;
            top.append(time);
        }
        return top;
    }

    private createMetaLine(entry: TaggedWorkbenchEntry, includeStatus = true): HTMLElement {
        const meta = document.createElement('div');
        meta.className = 'workbench-tag-row__meta';
        if (includeStatus && entry.statusText) {
            const status = document.createElement('span');
            status.className = `workbench-tag-row__status workbench-tag-row__status--${entry.attention}`;
            status.textContent = entry.statusText;
            meta.append(status);
        }
        const compactParent = entry.relativePath ? compactParentPath(entry.relativePath) : '';
        if (compactParent) {
            const pathEl = document.createElement('span');
            pathEl.className = 'workbench-tag-row__path';
            pathEl.textContent = compactParent;
            meta.append(pathEl);
        }
        const activeIds = activeTagIds(this.state);
        const selectedProjects = activeIds.filter(id => id.startsWith('@project:'));
        if (!this.filesBrowser?.isBrowsingDirectory() && !(selectedProjects.length === 1 && selectedProjects[0] === entry.systemTagId)) {
            const projectPill = document.createElement('span');
            projectPill.className = 'workbench-tag-row__tag workbench-tag-row__tag--system';
            projectPill.textContent = entry.systemTagLabel;
            meta.append(projectPill);
        }
        const selectedLower = new Set(activeIds.filter(id => id.startsWith('tag:')).map(id => id.slice(4)));
        const visibleTags = entry.userTags.filter(tag => !selectedLower.has(tag.toLowerCase()));
        for (const tag of visibleTags.slice(0, 2)) {
            const pill = document.createElement('span');
            pill.className = 'workbench-tag-row__tag';
            pill.textContent = tag;
            meta.append(pill);
        }
        if (visibleTags.length > 2) {
            const extra = document.createElement('span');
            extra.className = 'workbench-tag-row__tag';
            extra.textContent = `+${visibleTags.length - 2}`;
            meta.append(extra);
        }
        return meta;
    }

    private openChipMenu(item: TagChipItem, event: MouseEvent): void {
        if (!item.id.startsWith('tag:') || !item.title) return;
        const tag = item.title;
        const menu = document.createElement('div');
        menu.className = 'workbench-tag-context-menu';
        menu.style.left = `${Math.min(event.clientX, window.innerWidth - 180)}px`;
        menu.style.top = `${Math.min(event.clientY, window.innerHeight - 130)}px`;
        const close = () => { menu.remove(); document.removeEventListener('click', close, true); };
        const addAction = (label: string, run: () => Promise<void>) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'workbench-tag-context-menu__item';
            button.textContent = label;
            button.onclick = () => { close(); void run().catch(this.options.report); };
            menu.append(button);
        };
        addAction(item.pinned ? t('workbench.tags.unpin') : t('workbench.tags.pin'), () => this.options.store.togglePin(tag));
        addAction(t('workbench.tags.rename'), async () => {
            await showNameDialog(t('workbench.tags.rename'), t('workbench.tags.tab'), this.abort.signal,
                async next => { if (next.trim()) await this.options.store.renameTag(tag, next); },
                undefined, {initialName: tag, confirmLabel: t('project.save')});
        });
        addAction(t('workbench.tags.delete'), async () => {
            await this.options.store.deleteTag(tag);
            const next = activeTagIds(this.state).filter(id => id !== item.id);
            this.state.selectedTagIds = next;
            this.state.selectedTagId = next[0] ?? TAG_ID_ALL;
        });
        document.body.append(menu);
        setTimeout(() => document.addEventListener('click', close, true), 0);
    }

    private openProjectChipMenu(item: TagChipItem, event: MouseEvent): void {
        if (!this.filesBrowser || !item.id.startsWith('@project:')) return;
        const projectId = item.id.slice(9);
        const menu = document.createElement('div');
        menu.className = 'workbench-tag-context-menu';
        menu.style.left = `${Math.min(event.clientX, window.innerWidth - 180)}px`;
        menu.style.top = `${Math.min(event.clientY, window.innerHeight - 90)}px`;
        const close = () => { menu.remove(); document.removeEventListener('click', close, true); };
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'workbench-tag-context-menu__item';
        button.textContent = t('workbench.tags.browseProjectFiles');
        button.onclick = () => {
            close();
            void (async () => {
                if (!this.knownProjects.length) this.knownProjects = [...await this.options.projects()];
                const project = this.knownProjects.find(entry => entry.project.id === projectId);
                if (project) await this.browseProjectFiles(project);
            })().catch(this.options.report);
        };
        menu.append(button);
        document.body.append(menu);
        setTimeout(() => document.addEventListener('click', close, true), 0);
    }

    private renderMessage(text: string): void {
        this.list.replaceChildren();
        const empty = document.createElement('p');
        empty.className = 'workbench-tags-drawer__empty';
        empty.textContent = text;
        this.list.append(empty);
    }

    private renderRetry(): void {
        this.list.replaceChildren();
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'workbench-tags-drawer__retry';
        button.textContent = t('workbench.tags.retry');
        button.onclick = () => { void this.refresh(true); };
        this.list.append(button);
    }
}

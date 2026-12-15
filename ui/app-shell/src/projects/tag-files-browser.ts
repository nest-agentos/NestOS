import {confirmProjectPaste} from './project-paste';
import {pickProjectFiles} from './project-upload';
import {PROJECT_ACTION_ICONS, FILE_BROWSER_ICONS, FILE_ICONS, createModuleLogger, fileTypeIcon, randomUUID, t} from '@nestos/common';
import {folderBrowserPath, parentBrowserPath} from '@nestos/app-contracts';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import type {FSNode} from '@nestos/vfs-core';
import {decorateButton} from '@nestos/ui-common';
import {displayRelativePath} from './path-display';
import {resourceTagKey, type ResourceTagStore} from './resource-tags';
import {openResourceTagEditor} from './tag-editor-dialog';

const log = createModuleLogger('workbench-tag-files');
const snapshotLifetimeMs = 30_000;
const maxSnapshots = 12;
const maxSnapshotRows = 200;

export interface TagFileDirectorySnapshot {
    node: FSNode | null;
    nodes: readonly FSNode[];
}

export interface TagFileBrowserPort {
    readDirectory(path: string, signal?: AbortSignal): Promise<TagFileDirectorySnapshot>;
    createEntry(directoryPath: string, type: 'file' | 'directory'): Promise<string | undefined>;
    upload?(path: string, files: File[]): Promise<number>;
    openDirectoryTab?(path: string): Promise<void>;
    isProjectOffline?(projectId: string): boolean;
}

export interface TagFilesBrowserOptions {
    port: TagFileBrowserPort;
    store: ResourceTagStore;
    openFile(path: string): Promise<void>;
    onStateChange(): void;
    report(error: unknown): void;
}

const filesRoot = (project: ProjectFolder): string => `${folderBrowserPath(project.path)}/@files`;
const safeCode = (error: unknown, fallback: string): string => {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
};

/** In-drawer project file browser and entry creator for the Tags view. */
export class TagFilesBrowser {
    readonly element = document.createElement('div');
    readonly projectList = document.createElement('div');
    private readonly backBtn = document.createElement('button');
    private readonly rootBtn = document.createElement('button');
    private readonly subpathEl = document.createElement('span');
    private readonly openTabBtn = document.createElement('button');
    private readonly refreshBtn = document.createElement('button');
    private readonly newFileBtn = document.createElement('button');
    private readonly uploadBtn = document.createElement('button');
    private readonly newDirBtn = document.createElement('button');
    private readonly statusEl = document.createElement('p');
    private readonly listEl = document.createElement('div');
    private readonly abort = new AbortController();
    private readAbort?: AbortController;
    private readonly snapshots = new Map<string, {projectId: string; readAt: number; nodes: FSNode[]}>();
    private visible = false;
    private invalidationQueued = false;
    private activeProject?: ProjectFolder;
    private activePath?: string;
    private dirNode: FSNode | null = null;
    private entries: FSNode[] = [];
    private query = '';
    private loading = false;
    private creating = false;
    private generation = 0;

    constructor(private readonly options: TagFilesBrowserOptions) {
        this.element.className = 'workbench-tag-files';
        if (options.port.upload) {
            this.element.tabIndex = 0;
            this.element.addEventListener('paste', event => this.paste(event), {signal: this.abort.signal});
        }
        this.element.hidden = true;
        this.projectList.className = 'workbench-tag-files__projects';
        this.projectList.hidden = true;
        this.statusEl.className = 'workbench-tags-drawer__empty';
        this.statusEl.setAttribute('role', 'status');
        this.listEl.className = 'workbench-tag-files__list';
        this.element.append(this.buildHeader(), this.buildActions(), this.statusEl, this.listEl);
    }

    isBrowsingDirectory(): boolean { return Boolean(this.activeProject && this.activePath); }
    currentProject(): ProjectFolder | undefined { return this.activeProject; }
    currentPath(): string | undefined { return this.activePath; }

    setQuery(query: string): void {
        this.query = query;
        if (this.isBrowsingDirectory()) this.renderEntries();
    }

    async enterProject(project: ProjectFolder, directoryPath?: string): Promise<void> {
        this.readAbort?.abort();
        this.activeProject = project;
        this.activePath = directoryPath ?? filesRoot(project);
        this.clearEntries();
        const snapshot = this.snapshots.get(this.activePath);
        if (snapshot?.projectId === project.project.id && performance.now() - snapshot.readAt < snapshotLifetimeMs
            && !this.options.port.isProjectOffline?.(project.project.id)) {
            this.entries = snapshot.nodes;
            this.snapshots.delete(this.activePath);
            this.snapshots.set(this.activePath, snapshot);
        }
        this.options.onStateChange();
        if (this.options.port.upload) this.element.focus({preventScroll: true});
        await this.reload();
    }

    setVisible(visible: boolean): void {
        if (this.visible === visible) return;
        this.visible = visible;
        if (!visible) this.invalidate();
        else if (this.isBrowsingDirectory()) void this.reload();
    }

    invalidate(projectId?: string): void {
        for (const [path, snapshot] of this.snapshots)
            if (!projectId || snapshot.projectId === projectId) this.snapshots.delete(path);
        if (!this.activeProject || (projectId && this.activeProject.project.id !== projectId)) return;
        this.readAbort?.abort();
        this.clearEntries();
        this.renderChrome();
        if (!this.visible || this.invalidationQueued) return;
        this.invalidationQueued = true;
        queueMicrotask(() => {
            this.invalidationQueued = false;
            if (this.visible && this.isBrowsingDirectory() && !this.loading) void this.reload();
        });
    }

    private clearEntries(): void {
        this.dirNode = null;
        this.entries = [];
        this.loading = false;
        this.listEl.replaceChildren();
    }

    exitProject(): void {
        if (!this.activeProject && !this.activePath) return;
        this.readAbort?.abort();
        this.readAbort = undefined;
        this.activeProject = undefined;
        this.activePath = undefined;
        this.clearEntries();
        this.options.onStateChange();
    }

    updateProjectOverview(projects: readonly ProjectFolder[], selectedProjectIds: ReadonlySet<string>, hasTaggedRows: boolean): void {
        this.projectList.replaceChildren();
        const needle = this.query.trim().toLocaleLowerCase();
        const filtered = projects.filter(item => (!selectedProjectIds.size || selectedProjectIds.has(item.project.id))
            && (!needle || (item.displayName ?? item.name).toLocaleLowerCase().includes(needle) || item.project.id.toLocaleLowerCase().includes(needle)));
        if (!filtered.length) { this.projectList.hidden = true; return; }
        this.projectList.hidden = false;
        this.projectList.append(sectionHeading(t('workbench.tags.projectFilesHeading')));
        for (const project of filtered) this.projectList.append(this.createProjectRow(project));
        if (hasTaggedRows) this.projectList.append(sectionHeading(t('workbench.tags.taggedFilesHeading')));
    }

    async reload(): Promise<void> {
        const project = this.activeProject, path = this.activePath;
        if (!this.visible || !project || !path) return;
        this.readAbort?.abort();
        const controller = this.readAbort = new AbortController();
        const gen = ++this.generation, started = performance.now(), operationId = randomUUID();
        const cached = this.entries.length > 0;
        this.loading = true;
        this.renderChrome();
        this.renderEntries();
        await this.readSnapshot(project, path, controller, {gen, started, operationId, cached});
    }

    private async readSnapshot(project: ProjectFolder, path: string, controller: AbortController,
        {gen, started, operationId, cached}: {gen: number; started: number; operationId: string; cached: boolean}): Promise<void> {
        try {
            const snapshot = await this.options.port.readDirectory(path, controller.signal);
            if (controller.signal.aborted || gen !== this.generation) return;
            this.dirNode = snapshot.node;
            this.entries = [...snapshot.nodes].sort(compareFsNodes);
            this.remember(path, project.project.id, snapshot.node);
            this.loading = false;
            this.renderChrome();
            this.renderEntries();
            log.debug('tag.files.read', {operationId, projectId: project.project.id, stage: 'read',
                result: 'success', cached, count: this.entries.length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (controller.signal.aborted || gen !== this.generation) return;
            this.snapshots.delete(path);
            this.clearEntries();
            this.renderChrome();
            this.setStatus(error instanceof Error ? error.message : t('workbench.tags.partial'));
            log.warn('tag.files.read', {operationId, projectId: project.project.id, stage: 'read',
                result: 'failure', code: safeCode(error, 'TAG_FILES_READ_FAILED'), durationMs: Math.round(performance.now() - started)});
        }
    }

    private remember(path: string, projectId: string, node: FSNode | null): void {
        this.snapshots.delete(path);
        if (!node || node.metadata._disabled === true || this.entries.length > maxSnapshotRows) return;
        this.snapshots.set(path, {projectId, readAt: performance.now(), nodes: this.entries});
        if (this.snapshots.size > maxSnapshots) this.snapshots.delete(this.snapshots.keys().next().value!);
    }

    destroy(): void {
        this.visible = false;
        this.abort.abort();
        this.readAbort?.abort();
        this.snapshots.clear();
        this.element.remove();
        this.projectList.remove();
    }

    private buildHeader(): HTMLElement {
        const header = document.createElement('div');
        header.className = 'workbench-tag-files__header';
        this.backBtn.type = 'button';
        this.backBtn.className = 'workbench-tag-files__nav-btn';
        this.backBtn.dataset.action = 'tag-files-up';
        this.backBtn.addEventListener('click', () => this.navigateUp(), {signal: this.abort.signal});
        const location = document.createElement('div');
        location.className = 'workbench-tag-files__location';
        this.rootBtn.type = 'button';
        this.rootBtn.className = 'workbench-tag-files__project-root';
        this.rootBtn.addEventListener('click', () => {
            if (this.activeProject) void this.enterProject(this.activeProject);
        }, {signal: this.abort.signal});
        this.subpathEl.className = 'workbench-tag-files__subpath';
        location.append(this.rootBtn, this.subpathEl);
        this.openTabBtn.type = 'button';
        this.openTabBtn.className = 'workbench-tag-files__nav-btn';
        this.openTabBtn.dataset.action = 'open-directory-tab';
        decorateButton(this.openTabBtn, FILE_BROWSER_ICONS.columns, t('workbench.tags.openDirectoryTab'), true);
        this.openTabBtn.hidden = !this.options.port.openDirectoryTab;
        this.openTabBtn.addEventListener('click', () => {
            if (this.activePath) void this.options.port.openDirectoryTab?.(this.activePath).catch(this.options.report);
        }, {signal: this.abort.signal});
        this.refreshBtn.type = 'button';
        this.refreshBtn.className = 'workbench-tag-files__nav-btn';
        this.refreshBtn.dataset.action = 'refresh-tag-files';
        decorateButton(this.refreshBtn, FILE_BROWSER_ICONS.refresh, t('action.refresh'), true);
        this.refreshBtn.addEventListener('click', () => { void this.reload(); }, {signal: this.abort.signal});
        header.append(this.backBtn, location, this.openTabBtn, this.refreshBtn);
        return header;
    }

    private buildActions(): HTMLElement {
        const bar = document.createElement('div');
        bar.className = 'workbench-tag-files__actions';
        this.configureCreateButton(this.newFileBtn, 'create-file', FILE_BROWSER_ICONS.addFile,
            t('workbench.action.newFile'), t('project.createFile'), 'file');
        this.configureCreateButton(this.newDirBtn, 'create-directory', FILE_BROWSER_ICONS.addFolder,
            t('workbench.action.newDirectory'), t('project.createFolder'), 'directory');
        bar.append(this.newFileBtn, this.newDirBtn);
        if (this.options.port.upload) {
            this.configureCreateButton(this.uploadBtn, 'upload-file', PROJECT_ACTION_ICONS.upload,
                t('workbench.action.addUpload'), t('project.uploadFile'), 'upload');
            bar.append(this.uploadBtn);
        }
        return bar;
    }

    private configureCreateButton(btn: HTMLButtonElement, action: string, icon: string, label: string, title: string, type: 'file' | 'directory' | 'upload'): void {
        btn.type = 'button';
        btn.className = 'workbench-tag-files__create-btn';
        btn.dataset.action = action;
        decorateButton(btn, icon, label);
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.addEventListener('click', () => {
            if (type !== 'upload') return void this.createEntry(type);
            const path = this.activePath;
            pickProjectFiles(files => {
                if (path === this.activePath && !this.abort.signal.aborted) void this.upload(Promise.resolve(files));
            });
        }, {signal: this.abort.signal});
    }

    private navigateUp(): void {
        if (!this.activeProject || !this.activePath) return;
        const root = filesRoot(this.activeProject);
        if (this.activePath === root) { this.exitProject(); return; }
        const parent = parentBrowserPath(this.activePath);
        void this.enterProject(this.activeProject, parent.startsWith(root) ? parent : root);
    }

    private paste(event: ClipboardEvent): void {
        if (event.defaultPrevented || !event.clipboardData?.files.length || this.uploadBtn.disabled) return;
        if ((event.target as Element).closest('input, textarea, [contenteditable]')) return;
        event.preventDefault();
        const project = this.activeProject!;
        const target = (project.displayName ?? project.name) + ' /' + this.activePath!.slice(filesRoot(project).length).replace(/^\//, '');
        void this.upload(confirmProjectPaste(event.clipboardData, target));
    }

    private async upload(selection: Promise<File[]>): Promise<void> {
        const path = this.activePath, upload = this.options.port.upload;
        if (!path || !upload || this.creating || !this.visible) return;
        this.creating = true;
        this.renderChrome();
        try {
            const files = await selection;
            if (!files.length || this.activePath !== path || !this.visible || this.unwritableReason()) return;
            const count = await upload(path, files);
            if (count) this.snapshots.delete(path);
            if (count && this.activePath === path) await this.reload();
        } catch (error) {
            this.options.report(error);
        } finally {
            this.creating = false;
            this.renderChrome();
            if (this.visible && this.activePath === path && document.activeElement === document.body)
                this.element.focus({preventScroll: true});
        }
    }

    private async createEntry(type: 'file' | 'directory'): Promise<void> {
        const project = this.activeProject, path = this.activePath;
        if (!project || !path || this.creating || this.unwritableReason()) return;
        this.creating = true;
        this.renderChrome();
        const started = performance.now(), operationId = randomUUID();
        try {
            const created = await this.options.port.createEntry(path, type);
            log.info('tag.files.create', {operationId, projectId: project.project.id, entryType: type,
                stage: 'create', result: created ? 'success' : 'cancelled', durationMs: Math.round(performance.now() - started)});
            if (created && this.activePath === path) await this.reload();
        } catch (error) {
            log.warn('tag.files.create', {operationId, projectId: project.project.id, entryType: type,
                stage: 'create', result: 'failure', code: safeCode(error, 'TAG_FILES_CREATE_FAILED'),
                durationMs: Math.round(performance.now() - started)});
            this.options.report(error);
        } finally {
            this.creating = false;
            this.renderChrome();
        }
    }

    private unwritableReason(): string | undefined {
        const project = this.activeProject;
        if (!project) return t('workbench.tags.directoryReadOnly');
        if (this.options.port.isProjectOffline?.(project.project.id)) return t('remote.projectOffline');
        if (!this.dirNode || this.dirNode.metadata._readOnly === true || this.dirNode.metadata._disabled === true)
            return t('workbench.tags.directoryReadOnly');
        return undefined;
    }

    private renderChrome(): void {
        const project = this.activeProject, path = this.activePath;
        if (!project || !path) return;
        const root = filesRoot(project), atRoot = path === root;
        const backLabel = t(atRoot ? 'workbench.tags.backToProjects' : 'workbench.tags.parentDirectory');
        decorateButton(this.backBtn, FILE_BROWSER_ICONS.up, backLabel, true);
        this.rootBtn.textContent = project.displayName ?? project.name;
        this.rootBtn.disabled = atRoot;
        const rel = atRoot ? '' : displayRelativePath(path.slice(root.length));
        this.subpathEl.textContent = rel ? ` / ${rel}` : '';
        this.subpathEl.title = rel ? `/${rel}` : '';
        this.refreshBtn.disabled = this.loading;
        const reason = this.unwritableReason();
        const disabled = this.loading || this.creating || Boolean(reason);
        this.newFileBtn.disabled = disabled;
        this.newDirBtn.disabled = disabled;
        this.uploadBtn.disabled = disabled;
        this.uploadBtn.title = reason ?? t('project.uploadFile');
        this.newFileBtn.title = reason ?? t('project.createFile');
        this.newDirBtn.title = reason ?? t('project.createFolder');
    }

    private renderEntries(): void {
        this.listEl.replaceChildren();
        const needle = this.query.trim().toLocaleLowerCase();
        const matched = needle ? this.entries.filter(item => item.name.toLocaleLowerCase().includes(needle)) : this.entries;
        if (this.loading) this.setStatus(t('workbench.tags.directoryLoading'));
        else if (!matched.length) {
            this.setStatus(t(this.entries.length ? 'workbench.tags.directoryNoMatch' : 'workbench.tags.directoryEmpty'));
            return;
        } else this.setStatus('');
        for (const node of matched) this.listEl.append(this.createEntryRow(node));
    }

    private setStatus(message: string): void {
        this.statusEl.textContent = message;
        this.statusEl.hidden = !message;
    }

    private createProjectRow(project: ProjectFolder): HTMLElement {
        const row = document.createElement('div');
        row.className = 'workbench-tag-row workbench-tag-files__project-row';
        row.dataset.projectId = project.project.id;
        const offline = Boolean(this.options.port.isProjectOffline?.(project.project.id));
        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'workbench-tag-row__main';
        main.dataset.action = 'enter-project-files';
        const top = buildIconTitleLine(FILE_ICONS.folder, project.displayName ?? project.name);
        if (offline) top.append(statusPill(t('remote.projectOffline')));
        main.append(top);
        main.addEventListener('click', () => { void this.enterProject(project); });
        row.append(main);
        if (this.options.port.openDirectoryTab) {
            const tabBtn = document.createElement('button');
            tabBtn.type = 'button';
            tabBtn.className = 'workbench-tag-row__edit';
            decorateButton(tabBtn, FILE_BROWSER_ICONS.columns, t('workbench.tags.openDirectoryTab'), true);
            tabBtn.addEventListener('click', event => {
                event.stopPropagation();
                void this.options.port.openDirectoryTab!(filesRoot(project)).catch(this.options.report);
            });
            row.append(tabBtn);
        }
        return row;
    }

    private createEntryRow(node: FSNode): HTMLElement {
        const project = this.activeProject!;
        const isDir = node.type === 'directory';
        const row = document.createElement('div');
        row.className = 'workbench-tag-row workbench-tag-files__entry-row';
        row.dataset.kind = isDir ? 'directory' : 'file';
        row.dataset.entryPath = node.path;
        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'workbench-tag-row__main';
        main.title = node.name;
        const top = buildIconTitleLine(fileTypeIcon(node.name, isDir), node.name);
        main.append(top);
        const tagRef = resourceTagKey(node.path, {nodeType: isDir ? 'directory' : 'file', projectId: project.project.id});
        const tags = tagRef ? this.options.store.getTags(tagRef.key) : [];
        if (tags.length) main.append(tagPillsLine(tags));
        main.addEventListener('click', () => {
            if (isDir) void this.enterProject(project, node.path);
            else void this.options.openFile(node.path).catch(this.options.report);
        });
        row.append(main);
        if (tagRef) row.append(this.createTagButton(node, project, tagRef));
        return row;
    }

    private createTagButton(node: FSNode, project: ProjectFolder, ref: NonNullable<ReturnType<typeof resourceTagKey>>): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'workbench-tag-row__edit';
        btn.title = t('workbench.tags.edit');
        btn.setAttribute('aria-label', t('workbench.tags.edit'));
        btn.textContent = '#';
        btn.disabled = this.loading;
        btn.addEventListener('click', event => {
            event.stopPropagation();
            const projectLabel = `#${project.displayName ?? project.name}`;
            void openResourceTagEditor({
                store: this.options.store, resourceKey: ref.key, resourceTitle: node.name,
                meta: {key: ref.key, projectId: project.project.id, kind: ref.kind, path: node.path, title: node.name, relativePath: ref.relativePath},
                systemTags: [projectLabel], onError: this.options.report,
            }).catch(this.options.report);
        });
        return btn;
    }
}

function compareFsNodes(a: FSNode, b: FSNode): number {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
}

function sectionHeading(text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = 'workbench-tag-files__section-title';
    el.textContent = text;
    return el;
}

function buildIconTitleLine(iconHtml: string, label: string): HTMLElement {
    const top = document.createElement('div');
    top.className = 'workbench-tag-row__top';
    const icon = document.createElement('span');
    icon.className = 'workbench-tag-row__icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = iconHtml;
    const title = document.createElement('span');
    title.className = 'workbench-tag-row__title';
    title.textContent = label;
    top.append(icon, title);
    return top;
}

function statusPill(text: string): HTMLElement {
    const pill = document.createElement('span');
    pill.className = 'workbench-tag-row__tag';
    pill.textContent = text;
    return pill;
}

function tagPillsLine(tags: readonly string[]): HTMLElement {
    const meta = document.createElement('div');
    meta.className = 'workbench-tag-row__meta';
    for (const tag of tags.slice(0, 3)) meta.append(statusPill(tag));
    if (tags.length > 3) meta.append(statusPill(`+${tags.length - 3}`));
    return meta;
}

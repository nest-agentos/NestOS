import {ACTION_ICONS, FILE_BROWSER_ICONS, FILE_ICONS, t} from '@nestos/common';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import {folderBrowserPath} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {decorateButton, MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common';

const PINS_KEY = 'nestos:project-switcher:pins';
const RECENT_KEY = 'nestos:project-switcher:recent';
const MAX_RECENT = 5;

export interface ProjectSwitcherOptions {
    select(path: string): Promise<void>;
    createProject(): Promise<void>;
    loadProjects?(): Promise<readonly ProjectFolder[]>;
    onError?(error: unknown): void;
    isOffline?(projectId: string): boolean;
    label(project: ProjectFolder): string;
    cell?(project: ProjectFolder): {id: string; label: string} | undefined;
}

interface ProjectEntry {project: ProjectFolder; group: string; cell: string; text: string}

export interface ProjectSelection {
    title: string;
    projects: readonly ProjectFolder[];
    select(project: ProjectFolder): Promise<void>;
    disabled?(project: ProjectFolder): string | undefined;
    report(error: unknown): void;
}

function readIds(key: string): string[] {
    try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch { return []; }
}

function writeIds(key: string, ids: readonly string[]): void {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(ids)); }
    catch { /* Ignore unavailable storage. */ }
}

/** Searchable, pinned + recent project quick switcher that stays synced with ScopeSelector. */
export class ProjectQuickSwitcher {
    readonly trigger = document.createElement('button');
    private readonly triggerLabel = document.createElement('span');
    private projects: ProjectFolder[] = [];
    private defaultProjectId?: string;
    private currentPath = '/';
    private dialog?: HTMLDialogElement;
    private selection?: ProjectSelection;
    private readonly expanded = new Map<string, boolean>();
    private entries: ProjectEntry[] = [];
    private query = '';
    private focusIndex = -1;
    private pinnedIds = new Set<string>(readIds(PINS_KEY));
    private recentIds: string[] = readIds(RECENT_KEY);
    private readonly abort = new AbortController();

    constructor(private readonly options: ProjectSwitcherOptions) {
        this.trigger.type = 'button';
        this.trigger.className = 'workbench-project-switcher__trigger';
        this.trigger.setAttribute('aria-haspopup', 'dialog');
        this.triggerLabel.className = 'workbench-project-switcher__label';
        const caret = document.createElement('span');
        caret.className = 'workbench-project-switcher__caret';
        caret.setAttribute('aria-hidden', 'true');
        caret.textContent = '▾';
        this.trigger.append(this.triggerLabel, caret);
        this.trigger.addEventListener('click', () => this.open());
        document.addEventListener('keydown', this.onGlobalKeyDown, {signal: this.abort.signal});
    }

    private onGlobalKeyDown = (event: KeyboardEvent): void => {
        if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
        if (!this.trigger.isConnected || this.trigger.closest('[hidden]')) return;
        event.preventDefault();
        if (this.dialog?.open) this.close(); else this.open();
    };

    update(projects: readonly ProjectFolder[], currentPath: string, defaultProjectId?: string): void {
        this.projects = [...projects];
        const changed = this.currentPath !== currentPath;
        this.currentPath = currentPath;
        this.defaultProjectId = defaultProjectId;
        const active = this.projects.find(item => folderBrowserPath(item.path) === currentPath);
        if (changed && active && active.project.id !== SUPERADMIN_PROJECT_ID) this.recordRecent(active.project.id);
        const label = active ? this.options.label(active) : t('workbench.allProjects');
        this.triggerLabel.textContent = label;
        this.trigger.title = label;
        this.trigger.setAttribute('aria-label', `${t('project.workspace')}: ${label}`);
        if (this.dialog?.open && !this.selection) this.indexProjects();
    }

    private recordRecent(projectId: string): void {
        const next = [projectId, ...this.recentIds.filter(id => id !== projectId)].slice(0, MAX_RECENT);
        if (next.length === this.recentIds.length && next.every((id, i) => id === this.recentIds[i])) return;
        this.recentIds = next;
        writeIds(RECENT_KEY, next);
    }

    private togglePin(projectId: string): void {
        if (this.pinnedIds.has(projectId)) this.pinnedIds.delete(projectId);
        else this.pinnedIds.add(projectId);
        writeIds(PINS_KEY, [...this.pinnedIds]);
        this.focusIndex = -1;
        this.renderList();
    }

    open(selection?: ProjectSelection): void {
        if (this.dialog?.open) return;
        this.selection = selection;
        this.query = ''; this.focusIndex = -1;
        const dialog = document.createElement('dialog');
        dialog.className = 'workbench-project-switcher';
        dialog.setAttribute('aria-label', selection?.title ?? t('project.workspace'));
        const mobile = window.matchMedia?.(MOBILE_NAVIGATION_QUERY)?.matches;
        const search = this.buildHeader(dialog, selection?.title, !!mobile);
        const list = document.createElement('div');
        list.className = 'workbench-project-switcher__list';
        dialog.append(list);
        if (!selection) dialog.append(this.buildFooter());
        dialog.addEventListener('click', e => { if (e.target === dialog) this.close(); });
        dialog.addEventListener('keydown', e => this.onDialogKeyDown(e));
        dialog.addEventListener('close', () => {
            dialog.remove();
            if (this.dialog === dialog) {this.dialog = undefined; this.selection = undefined;}
        }, {once: true});
        document.body.append(dialog);
        this.dialog = dialog;
        this.expanded.clear();
        this.indexProjects();
        dialog.showModal();
        if (!mobile && !selection) search.focus();
        if (!selection && !this.projects.length && this.options.loadProjects) void this.ensureProjectsLoaded(dialog);
    }

    private buildHeader(dialog: HTMLDialogElement, title: string | undefined, mobile: boolean): HTMLInputElement {
        const head = document.createElement('div'), close = document.createElement('button');
        head.className = 'workbench-project-switcher__header';
        close.type = 'button'; close.className = 'workbench-project-switcher__close';
        decorateButton(close, FILE_BROWSER_ICONS.close, t('action.close'), true);
        close.onclick = () => this.close();
        close.autofocus = mobile;
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'workbench-project-switcher__search';
        search.placeholder = t('workbench.projectSwitcher.placeholder');
        search.setAttribute('aria-label', search.placeholder);
        search.oninput = () => {
            this.query = search.value; this.focusIndex = -1;
            this.renderList();
            dialog.querySelector('.workbench-project-switcher__list')?.scrollTo?.(0, 0);
        };
        if (title) {
            const heading = document.createElement('h2'), reveal = document.createElement('button');
            heading.textContent = title;
            reveal.type = 'button'; reveal.className = 'workbench-project-switcher__reveal';
            decorateButton(reveal, ACTION_ICONS.search, search.placeholder, true);
            reveal.onclick = () => { head.replaceChildren(search, close); search.focus(); };
            head.append(heading, reveal);
        } else head.append(search);
        head.append(close); dialog.append(head);
        return search;
    }

    private async ensureProjectsLoaded(dialog: HTMLDialogElement): Promise<void> {
        try {
            const loaded = await this.options.loadProjects!();
            if (this.dialog !== dialog || !dialog.open || this.projects.length) return;
            this.projects = [...loaded];
            this.indexProjects();
        } catch (error) {
            this.options.onError?.(error);
        }
    }

    private buildFooter(): HTMLElement {
        const footer = document.createElement('div');
        footer.className = 'workbench-project-switcher__footer';
        const all = document.createElement('button');
        all.type = 'button'; all.textContent = t('workbench.allProjects');
        all.onclick = () => { this.close(); void this.options.select('/'); };
        const create = document.createElement('button');
        create.type = 'button';
        decorateButton(create, FILE_BROWSER_ICONS.addFolder, t('project.create'));
        create.onclick = () => { this.close(); void this.options.createProject(); };
        footer.append(all, create);
        return footer;
    }

    private indexProjects(): void {
        this.entries = (this.selection?.projects ?? this.projects).map(project => {
            const origin = this.options.cell?.(project);
            const cell = origin?.label ?? t('project.defaultName');
            const group = origin ? 'cell:' + origin.id : 'local';
            const text = [project.name, project.displayName, project.project.id, cell].join(' ').toLocaleLowerCase();
            return {project, cell, group, text};
        });
        this.renderList();
    }

    private renderList(): void {
        const list = this.dialog?.querySelector<HTMLElement>('.workbench-project-switcher__list');
        if (!list) return;
        const words = this.query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
        const matched = this.entries.filter(entry => words.every(word => entry.text.includes(word)));
        list.replaceChildren();
        if (!matched.length) {
            const empty = document.createElement('p');
            empty.className = 'workbench-project-switcher__empty';
            empty.textContent = t('workbench.projectSwitcher.empty');
            list.append(empty);
            return;
        }
        const system = matched.filter(item => item.project.project.id === SUPERADMIN_PROJECT_ID);
        const regular = matched.filter(item => item.project.project.id !== SUPERADMIN_PROJECT_ID);
        this.appendGroup(list, t('workbench.superadmin.systemGroup'), system);
        if (words.length) return this.appendGroup(list, t('workbench.projectSwitcher.all'), regular);
        this.appendShortcuts(list, regular);
        this.appendCells(list, regular);
    }

    private appendShortcuts(list: HTMLElement, entries: ProjectEntry[]): void {
        const byId = new Map(entries.map(item => [item.project.project.id, item]));
        const pinned = entries.filter(({project}) => this.pinnedIds.has(project.project.id));
        const recent = this.recentIds.flatMap(id => {
            const entry = byId.get(id);
            return entry && !this.pinnedIds.has(id) ? [entry] : [];
        }).slice(0, MAX_RECENT);
        this.appendGroup(list, t('workbench.projectSwitcher.pinned'), pinned);
        this.appendGroup(list, t('workbench.projectSwitcher.recent'), recent);
    }

    private appendCells(list: HTMLElement, entries: ProjectEntry[]): void {
        const groups = new Map<string, ProjectEntry[]>();
        for (const entry of entries) {
            const group = groups.get(entry.group) ?? [];
            group.push(entry);
            groups.set(entry.group, group);
        }
        const ordered = [...groups.values()].sort(([a], [b]) =>
            Number(b.group === 'local') - Number(a.group === 'local') || a.cell.localeCompare(b.cell));
        for (const group of ordered) {
            const {cell, group: key} = group[0];
            const details = document.createElement('details'), summary = document.createElement('summary');
            details.className = 'workbench-project-switcher__cell';
            summary.textContent = cell + ' (' + group.length + ')';
            details.append(summary);
            const fill = () => {
                if (details.open && details.childElementCount === 1)
                    for (const entry of group) details.append(this.buildRow(entry));
            };
            details.open = this.expanded.get(key) ?? (groups.size === 1 || entries.length <= 10
                || group.some(entry => entry.project.project.id === this.defaultProjectId));
            details.ontoggle = () => {
                if (!list.contains(details)) return;
                this.expanded.set(key, details.open); this.focusIndex = -1; fill();
            };
            fill();
            list.append(details);
        }
    }

    private appendGroup(container: HTMLElement, title: string, items: ProjectEntry[]): void {
        if (!items.length) return;
        const heading = document.createElement('div');
        heading.className = 'workbench-project-switcher__group';
        heading.textContent = title;
        container.append(heading);
        for (const item of items) container.append(this.buildRow(item));
    }

    private buildRow({project, cell}: ProjectEntry): HTMLElement {
        const path = folderBrowserPath(project.path), id = project.project.id;
        const system = id === SUPERADMIN_PROJECT_ID, offline = !!this.options.isOffline?.(id);
        const row = document.createElement('div');
        row.className = 'workbench-project-switcher__row';
        row.classList.toggle('is-superadmin', system);
        row.classList.toggle('is-active', path === this.currentPath);
        row.classList.toggle('is-offline', offline);
        const select = document.createElement('button');
        select.type = 'button'; select.className = 'workbench-project-switcher__item';
        select.dataset.projectPath = path;
        const name = document.createElement('span'), hint = document.createElement('small');
        const label = this.options.label(project);
        name.textContent = label.startsWith(cell + ':') ? label.slice(cell.length + 1) : label;
        const selection = this.selection, reason = selection?.disabled?.(project);
        const status = reason || (offline ? t('remote.projectOffline') : '');
        hint.textContent = [system ? t('workbench.superadmin.systemGroup') : cell, id, status].filter(Boolean).join(' · ');
        select.append(name, hint);
        select.disabled = !!reason;
        if (reason) select.title = reason;
        select.onclick = () => {
            this.close();
            const result = selection ? selection.select(project) : this.options.select(path);
            void result.then(() => { if (!system) this.recordRecent(id); })
                .catch(error => (selection?.report ?? this.options.onError)?.(error));
        };
        row.append(select);
        if (!system) row.append(this.pinButton(id));
        return row;
    }

    private pinButton(id: string): HTMLButtonElement {
        const pinned = this.pinnedIds.has(id);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'workbench-project-switcher__pin';
        decorateButton(button, pinned ? ACTION_ICONS.favorite : FILE_ICONS.pin,
            t(pinned ? 'workbench.projectSwitcher.unpin' : 'workbench.projectSwitcher.pin'), true);
        button.setAttribute('aria-pressed', String(pinned));
        button.onclick = () => this.togglePin(id);
        return button;
    }

    private onDialogKeyDown(event: KeyboardEvent): void {
        const items = [...(this.dialog?.querySelectorAll<HTMLButtonElement>('.workbench-project-switcher__item:not(:disabled)') ?? [])]
            .filter(item => !item.closest('details:not([open])'));
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            this.markFocus(items, this.focusIndex + 1);
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            this.markFocus(items, this.focusIndex <= 0 ? items.length - 1 : this.focusIndex - 1);
        } else if (event.key === 'Enter' && document.activeElement?.tagName === 'INPUT') {
            const target = items[this.focusIndex >= 0 ? this.focusIndex : 0];
            if (target) { event.preventDefault(); target.click(); }
        }
    }

    private markFocus(items: readonly HTMLButtonElement[], next: number): void {
        items.forEach(item => item.closest('.workbench-project-switcher__row')?.classList.remove('is-focused'));
        if (!items.length) { this.focusIndex = -1; return; }
        this.focusIndex = ((next % items.length) + items.length) % items.length;
        const row = items[this.focusIndex].closest<HTMLElement>('.workbench-project-switcher__row');
        row?.classList.add('is-focused');
        row?.scrollIntoView?.({block: 'nearest'});
    }

    close(): void { this.dialog?.close(); }
    destroy(): void { this.abort.abort(); this.close(); this.trigger.remove(); }
}

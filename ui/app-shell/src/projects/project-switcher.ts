import {ACTION_ICONS, FILE_BROWSER_ICONS, FILE_ICONS, t} from '@nestos/common';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import {folderBrowserPath} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {decorateButton} from '../workbench/controls';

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
}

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
    private currentPath = '/';
    private defaultProjectId?: string;
    private dialog?: HTMLDialogElement;
    private selection?: ProjectSelection;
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
        this.currentPath = currentPath;
        this.defaultProjectId = defaultProjectId;
        const active = this.projects.find(item => folderBrowserPath(item.path) === currentPath);
        if (active) this.recordRecent(active.project.id);
        const label = active ? this.options.label(active) : t('workbench.allProjects');
        this.triggerLabel.textContent = label;
        this.trigger.title = label;
        this.trigger.setAttribute('aria-label', `${t('project.workspace')}: ${label}`);
        if (this.dialog?.open) this.renderList();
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
        this.renderList();
    }

    open(selection?: ProjectSelection): void {
        if (this.dialog?.open) return;
        this.selection = selection;
        this.query = ''; this.focusIndex = -1;
        const dialog = document.createElement('dialog');
        dialog.className = 'workbench-project-switcher';
        dialog.setAttribute('aria-label', selection?.title ?? t('project.workspace'));
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'workbench-project-switcher__search';
        search.placeholder = selection?.title ?? t('workbench.projectSwitcher.placeholder');
        search.setAttribute('aria-label', search.placeholder);
        search.addEventListener('input', () => { this.query = search.value; this.focusIndex = -1; this.renderList(); });
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button'; closeBtn.className = 'workbench-project-switcher__close';
        decorateButton(closeBtn, FILE_BROWSER_ICONS.close, t('action.close'), true);
        closeBtn.onclick = () => this.close();
        const head = document.createElement('div');
        head.className = 'workbench-project-switcher__header';
        head.append(search, closeBtn);
        const list = document.createElement('div');
        list.className = 'workbench-project-switcher__list';
        dialog.append(head, list);
        if (!selection) dialog.append(this.buildFooter());
        dialog.addEventListener('click', e => { if (e.target === dialog) this.close(); });
        dialog.addEventListener('keydown', e => this.onDialogKeyDown(e));
        dialog.addEventListener('close', () => {
            dialog.remove();
            if (this.dialog === dialog) {this.dialog = undefined; this.selection = undefined;}
        }, {once: true});
        document.body.append(dialog);
        this.dialog = dialog;
        this.renderList();
        dialog.showModal();
        search.focus();
        if (!selection && !this.projects.length && this.options.loadProjects) void this.ensureProjectsLoaded(dialog);
    }

    private async ensureProjectsLoaded(dialog: HTMLDialogElement): Promise<void> {
        try {
            const loaded = await this.options.loadProjects!();
            if (this.dialog !== dialog || !dialog.open || this.projects.length) return;
            this.projects = [...loaded];
            this.renderList();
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

    private renderList(): void {
        const list = this.dialog?.querySelector<HTMLElement>('.workbench-project-switcher__list');
        if (!list) return;
        list.replaceChildren();
        const needle = this.query.trim().toLocaleLowerCase();
        const matched = (this.selection?.projects ?? this.projects).filter(item => !needle
            || (item.displayName ?? item.name).toLocaleLowerCase().includes(needle)
            || item.project.id.toLocaleLowerCase().includes(needle));
        if (!matched.length) {
            const empty = document.createElement('p');
            empty.className = 'workbench-project-switcher__empty';
            empty.textContent = t('workbench.projectSwitcher.empty');
            list.append(empty);
            return;
        }
        if (needle) {
            const ordered = [...matched].sort((a, b) => Number(b.project.id === SUPERADMIN_PROJECT_ID) - Number(a.project.id === SUPERADMIN_PROJECT_ID));
            this.appendGroup(list, t('workbench.projectSwitcher.all'), ordered);
            return;
        }
        const superadmin = matched.filter(item => item.project.id === SUPERADMIN_PROJECT_ID);
        const regular = matched.filter(item => item.project.id !== SUPERADMIN_PROJECT_ID);
        const pinned = regular.filter(item => item.project.id === this.defaultProjectId || this.pinnedIds.has(item.project.id));
        const pinnedSet = new Set(pinned.map(item => item.project.id));
        const recent = this.recentIds
            .map(id => regular.find(item => item.project.id === id && !pinnedSet.has(id)))
            .filter((item): item is ProjectFolder => !!item);
        const recentSet = new Set(recent.map(item => item.project.id));
        const rest = regular.filter(item => !pinnedSet.has(item.project.id) && !recentSet.has(item.project.id));
        if (superadmin.length) this.appendGroup(list, t('workbench.superadmin.systemGroup'), superadmin);
        if (pinned.length) this.appendGroup(list, t('workbench.projectSwitcher.pinned'), pinned);
        if (recent.length) this.appendGroup(list, t('workbench.projectSwitcher.recent'), recent);
        if (rest.length) this.appendGroup(list, t('workbench.projectSwitcher.all'), rest);
    }

    private appendGroup(container: HTMLElement, title: string, items: readonly ProjectFolder[]): void {
        const heading = document.createElement('div');
        heading.className = 'workbench-project-switcher__group';
        heading.textContent = title;
        container.append(heading);
        for (const item of items) container.append(this.buildRow(item));
    }

    private buildRow(project: ProjectFolder): HTMLElement {
        const path = folderBrowserPath(project.path);
        const isSuperadmin = project.project.id === SUPERADMIN_PROJECT_ID;
        const row = document.createElement('div');
        row.className = 'workbench-project-switcher__row';
        row.classList.toggle('is-superadmin', isSuperadmin);
        row.classList.toggle('is-active', path === this.currentPath);
        row.classList.toggle('is-offline', !!this.options.isOffline?.(project.project.id));
        const selectBtn = document.createElement('button');
        selectBtn.type = 'button';
        selectBtn.className = 'workbench-project-switcher__item';
        selectBtn.dataset.projectPath = path;
        const name = document.createElement('span');
        name.textContent = this.options.label(project);
        const idHint = document.createElement('small');
        idHint.textContent = isSuperadmin ? t('workbench.superadmin.systemGroup') : project.project.id;
        selectBtn.append(name, idHint);
        const selection = this.selection, disabled = selection?.disabled?.(project);
        selectBtn.disabled = !!disabled;
        if (disabled) selectBtn.title = disabled;
        selectBtn.onclick = () => {
            this.close();
            if (selection) void selection.select(project).catch(selection.report);
            else void this.options.select(path);
        };
        if (isSuperadmin) {
            row.append(selectBtn);
            return row;
        }
        const pinned = this.pinnedIds.has(project.project.id);
        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'workbench-project-switcher__pin';
        decorateButton(pinBtn, pinned ? ACTION_ICONS.favorite : FILE_ICONS.pin,
            t(pinned ? 'workbench.projectSwitcher.unpin' : 'workbench.projectSwitcher.pin'), true);
        pinBtn.setAttribute('aria-pressed', String(pinned));
        pinBtn.onclick = () => this.togglePin(project.project.id);
        row.append(selectBtn, pinBtn);
        return row;
    }

    private onDialogKeyDown(event: KeyboardEvent): void {
        const items = [...(this.dialog?.querySelectorAll<HTMLButtonElement>('.workbench-project-switcher__item:not(:disabled)') ?? [])];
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

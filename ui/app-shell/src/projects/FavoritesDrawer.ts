import {ACTION_ICONS, ENTITY_ICONS, createModuleLogger, fileTypeIcon, randomUUID, t} from '@nestos/common';
import {folderBrowserPath} from '@nestos/app-contracts';
import type {ProjectFavorite, ProjectNavigationFavorites, ProjectService} from '@nestos/app-contracts/services';
import {CollapsibleSection} from '@nestos/workbench-ui';
import {compactParentPath, displayRelativePath} from './path-display';

const log = createModuleLogger('workbench-favorites');

export class FavoritesDrawer {
    readonly section: CollapsibleSection;
    readonly element: HTMLElement;
    private readonly list = document.createElement('div');
    private hostVisible = true;
    private visible = false;
    private dirty = true;
    private pending = false;
    private readonly unsubscribe: () => void;

    constructor(private readonly projects: ProjectService, private readonly open: (path: string) => Promise<void>,
        private readonly report: (error: unknown) => void) {
        this.section = new CollapsibleSection({
            title: t('workbench.favorites.global'),
            iconHTML: ACTION_ICONS.favorite,
            expanded: false,
            className: 'workbench-favorites-section',
            onToggle: () => this.syncVisibility(),
        });
        this.section.element.dataset.section = 'favorites';
        this.section.toggleButton.dataset.favoritesToggle = 'true';
        this.list.className = 'workbench-favorites';
        this.section.body.append(this.list);
        this.element = this.section.element;
        this.unsubscribe = projects.favorites.subscribe(() => this.invalidate());
    }

    setHostVisible(visible: boolean): void {
        this.hostVisible = visible;
        this.syncVisibility();
    }

    setVisible(visible: boolean): void {
        this.section.setExpanded(visible, false);
        this.syncVisibility();
    }

    private syncVisibility(): void {
        const next = this.hostVisible && this.section.expanded;
        if (next === this.visible) return;
        this.visible = next;
        this.dirty = true;
        if (next) void this.load();
    }

    destroy(): void { this.visible = false; this.unsubscribe(); this.section.destroy(); }

    private invalidate(): void { this.dirty = true; void this.load(); }

    private async load(): Promise<void> {
        if (!this.visible || !this.dirty || this.pending) return;
        this.pending = true; this.dirty = false;
        this.list.setAttribute('aria-busy', 'true');
        const started = performance.now(), operationId = randomUUID();
        try {
            const projects = await this.projects.navigationFavorites();
            if (this.visible && !this.dirty) this.render(projects);
            log.info('favorites.list', {operationId, stage: 'read', result: projects.some(item => 'error' in item) ? 'partial' : 'success',
                projectCount: projects.length, durationMs: performance.now() - started});
        } catch (error) {
            if (this.visible && !this.dirty) { this.list.replaceChildren(this.retry(t('workbench.favorites.retryAll'))); this.report(error); }
            log.warn('favorites.list', {operationId, stage: 'read', result: 'failure', durationMs: performance.now() - started,
                errorType: error instanceof Error ? error.name : typeof error});
        } finally {
            this.pending = false; this.list.removeAttribute('aria-busy');
            if (!this.visible) this.dirty = true;
            else if (this.dirty) void this.load();
        }
    }

    private render(projects: readonly ProjectNavigationFavorites[]): void {
        this.list.replaceChildren();
        let count = 0;
        for (const project of projects) {
            if ('favorites' in project) {
                count += project.favorites.length;
                for (const favorite of project.favorites) this.list.append(this.entry(project, favorite));
            } else {
                this.list.append(this.retry(t('workbench.favorites.retry', {project: project.projectName})));
            }
        }
        this.section.setCount(count);
        if (!this.list.childElementCount) {
            const empty = document.createElement('p');
            empty.className = 'workbench-favorites__empty';
            empty.textContent = t('workbench.favorites.empty');
            this.list.append(empty);
        }
    }

    private retry(label: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = label; button.onclick = () => this.invalidate();
        return button;
    }

    private entry(project: ProjectNavigationFavorites, favorite: ProjectFavorite): HTMLElement {
        const row = document.createElement('div');
        row.className = 'workbench-favorites__row';
        const button = document.createElement('button'), body = document.createElement('span');
        const top = document.createElement('span'), name = document.createElement('span');
        const target = favorite.target;
        const icon = target.kind === 'file' ? fileTypeIcon(target.path, target.nodeType === 'directory')
            : target.kind === 'remote-session' ? ENTITY_ICONS.remoteSession : ENTITY_ICONS.chat;
        button.type = 'button';
        button.className = 'workbench-favorites__item';
        const iconEl = document.createElement('span');
        iconEl.className = 'workbench-icon';
        iconEl.setAttribute('aria-hidden', 'true');
        iconEl.innerHTML = icon || ACTION_ICONS.favorite;
        const titleEl = document.createElement('span');
        titleEl.className = 'workbench-favorites__title';
        titleEl.textContent = favorite.title;
        name.className = 'workbench-favorites__project';
        name.textContent = project.projectName;
        top.className = 'workbench-favorites__top';
        top.append(titleEl, name);
        body.className = 'workbench-favorites__body';
        body.append(top);
        const fullPath = target.kind === 'file' ? displayRelativePath(target.path) : '';
        const compactParent = target.kind === 'file' ? compactParentPath(target.path) : '';
        if (compactParent) {
            const pathEl = document.createElement('span');
            pathEl.className = 'workbench-favorites__path';
            pathEl.textContent = compactParent;
            body.append(pathEl);
        }
        button.append(iconEl, body);
        button.title = fullPath ? `${project.projectName} · /${fullPath}` : `${favorite.title} · ${project.projectName}`;
        button.setAttribute('aria-label', button.title);
        button.onclick = () => { void this.open(folderBrowserPath(project.folder) + '/@favorites/' + favorite.id).catch(this.report); };
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'workbench-favorites__unfavorite';
        remove.dataset.action = 'unfavorite';
        remove.innerHTML = ACTION_ICONS.favorite;
        remove.title = t('workbench.unfavorite');
        remove.setAttribute('aria-label', `${t('workbench.unfavorite')} ${favorite.title}`);
        remove.onclick = event => {
            event.stopPropagation();
            if (remove.disabled) return;
            remove.disabled = true;
            void this.projects.favorites.remove(project.projectId, favorite.id).catch(error => {
                remove.disabled = false;
                this.report(error);
            });
        };
        row.append(button, remove);
        return row;
    }
}

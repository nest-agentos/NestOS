import {ACTION_ICONS, ENTITY_ICONS, createModuleLogger, harnessPresentation, fileTypeIcon, randomUUID, t} from '@nestos/common';
import {folderBrowserPath} from '@nestos/app-contracts';
import type {ProjectFavorite, ProjectNavigationFavorites, ProjectService} from '@nestos/app-contracts/services';
import {FavoritesSection, type FavoriteRow, type FavoriteShortcut} from '@nestos/vfs-ui';
import {compactParentPath, displayRelativePath} from './path-display';

const log = createModuleLogger('workbench-favorites');

export class FavoritesDrawer {
    readonly section: FavoritesSection;
    readonly element: HTMLElement;
    private hostVisible = true;
    private visible = false;
    private dirty = true;
    private pending = false;
    private readonly unsubscribe: () => void;

    constructor(private readonly projects: ProjectService, private readonly open: (path: string) => Promise<void>,
        private readonly report: (error: unknown) => void) {
        this.section = new FavoritesSection({
            title: t('workbench.favorites.global'), iconHTML: ACTION_ICONS.favorite,
            empty: t('workbench.favorites.empty'), remove: t('workbench.unfavorite'), report,
            onToggle: () => this.syncVisibility(),
        });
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
        this.section.setBusy(true);
        const started = performance.now(), operationId = randomUUID();
        try {
            const projects = await this.projects.navigationFavorites();
            if (this.visible && !this.dirty) this.render(projects);
            log.info('favorites.list', {operationId, stage: 'read', result: projects.some(item => 'error' in item) ? 'partial' : 'success',
                projectCount: projects.length, durationMs: performance.now() - started});
        } catch (error) {
            if (this.visible && !this.dirty) { this.section.setItems([this.retry(t('workbench.favorites.retryAll'))]); this.report(error); }
            log.warn('favorites.list', {operationId, stage: 'read', result: 'failure', durationMs: performance.now() - started,
                errorType: error instanceof Error ? error.name : typeof error});
        } finally {
            this.pending = false; this.section.setBusy(false);
            if (!this.visible) this.dirty = true;
            else if (this.dirty) void this.load();
        }
    }

    private render(projects: readonly ProjectNavigationFavorites[]): void {
        const rows: FavoriteRow[] = [];
        for (const project of projects) {
            if ('favorites' in project) {
                for (const favorite of project.favorites) rows.push(this.entry(project, favorite));
            } else {
                rows.push(this.retry(t('workbench.favorites.retry', {project: project.projectName})));
            }
        }
        this.section.setItems(rows);
    }

    private retry(label: string): FavoriteRow {
        return {label, retry: () => this.invalidate()};
    }

    private entry(project: ProjectNavigationFavorites, favorite: ProjectFavorite): FavoriteShortcut {
        const target = favorite.target;
        const iconHTML = target.kind === 'file' ? fileTypeIcon(target.path, target.nodeType === 'directory')
            : target.kind === 'remote-session' ? harnessPresentation(target.profileId).icon : ENTITY_ICONS.chat;
        const fullPath = target.kind === 'file' ? displayRelativePath(target.path) : '';
        return {
            title: favorite.title, context: project.projectName, iconHTML,
            parent: target.kind === 'file' ? compactParentPath(target.path) : '',
            description: fullPath ? `${project.projectName} · /${fullPath}` : `${favorite.title} · ${project.projectName}`,
            open: () => this.open(folderBrowserPath(project.folder) + '/@favorites/' + favorite.id),
            remove: () => this.projects.favorites.remove(project.projectId, favorite.id),
        };
    }
}

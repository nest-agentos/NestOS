import {t} from '@nestos/common';
import {resolveBrowserTarget, roomRoute} from '@nestos/app-contracts';
import type {VFSNodeUI} from '@nestos/vfs-ui';
import {SegmentedControl} from '@nestos/workbench-ui';
import {isProjectDreamResource} from './navigation-policy';

export type ProjectResourceScope = 'sessions' | 'files' | 'dream';

const SCOPES: readonly ProjectResourceScope[] = ['sessions', 'files', 'dream'];

/** Compact segmented filter that separates sessions, files and dream inside a project sidebar. */
export class ProjectScopeFilter {
    readonly element: HTMLElement;
    private readonly control: SegmentedControl<ProjectResourceScope>;

    constructor(private readonly onChange: (scope: ProjectResourceScope) => void) {
        this.control = new SegmentedControl<ProjectResourceScope>({
            label: t('project.workspace'),
            items: SCOPES.map(scope => ({id: scope, label: t(`workbench.projectScope.${scope}`)})),
            value: 'sessions',
            className: 'workbench-project-scopes',
            itemClassName: 'workbench-project-scopes__tab',
            datasetKey: 'projectScope',
            onChange: scope => this.onChange(scope),
        });
        this.element = this.control.element;
        this.element.hidden = true;
    }

    get value(): ProjectResourceScope { return this.control.value; }

    setVisible(visible: boolean, showDream = false): void {
        this.control.setVisible(visible);
        this.control.setItemHidden('dream', !showDream);
        if (!showDream && this.control.value === 'dream') this.select('sessions');
    }

    select(scope: ProjectResourceScope): void {
        this.control.select(scope);
    }

    filter(items: readonly VFSNodeUI[]): VFSNodeUI[] {
        const scope = this.control.value;
        return items.filter(item => matchesScope(item, scope));
    }

    destroy(): void { this.control.destroy(); }
}

function matchesScope(item: VFSNodeUI, scope: ProjectResourceScope): boolean {
    if (scope === 'dream') return isProjectDreamResource(item.id);
    if (isProjectDreamResource(item.id)) return false;
    if (roomRoute(item.id)) return scope === 'sessions';
    try {
        const target = resolveBrowserTarget(item.id);
        if (scope === 'sessions') {
            return target.kind === 'session' || target.kind === 'project-conversations' || target.kind === 'remote'
                || target.kind === 'folder' && item.metadata.custom.sessionFolder === true;
        }
        return target.kind === 'project-files'
            || target.kind === 'folder' && item.metadata.custom.sessionFolder !== true;
    } catch {
        return false;
    }
}

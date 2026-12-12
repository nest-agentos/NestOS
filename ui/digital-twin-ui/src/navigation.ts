import {ENTITY_ICONS, t} from '@nestos/common';
import {createVFSNavigation, type BrowserNode, type VFSNavigation} from '@nestos/vfs-ui';
import type {TwinWorkbenchHost} from './host';
import {TWIN_PAGES, label} from './view';

function navigationItems(): BrowserNode[] {
    const icons = [ENTITY_ICONS.agent, ENTITY_ICONS.nav, ENTITY_ICONS.history, ENTITY_ICONS.project, ENTITY_ICONS.sync, ENTITY_ICONS.history];
    return TWIN_PAGES.map((page, index) => ({
        id: '/' + page, parentId: null, kind: 'file', label: label(page),
        icon: icons[index], readOnly: true, fileDetails: false,
    }));
}

export class TwinNavigation {
    private readonly list: VFSNavigation;
    private stopped = false;
    private pending = Promise.resolve();

    constructor(container: HTMLElement, host: TwinWorkbenchHost, navigate: (path: string) => Promise<void>,
        report: (error: unknown) => void, resource: (path: string) => string, showTitle = true) {
        this.list = createVFSNavigation({
            container, items: navigationItems(), title: t('twin.title'), searchPlaceholder: t('twin.navigationSearch'),
            presentation: host.presentation, selection: false, sort: {by: 'source'},
            appearance: {showTitle, showTimestamp: false}, actions: [host.pageShortcut(resource)],
            onUserActivate: node => {
                this.pending = this.pending.then(async () => {if (!this.stopped) await navigate(node.id);}).catch(report);
            },
            onError: report,
        });
    }

    start(): Promise<void> {return this.list.start();}
    async sync(path: string): Promise<void> {
        if (!this.stopped && this.list.getSnapshot().activeId !== path) await this.list.reveal(path);
    }
    destroy(): void {this.stopped = true; this.list.destroy();}
}

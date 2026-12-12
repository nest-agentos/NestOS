import {t} from '@nestos/common';
import {Sidebar, type WindowManagementOptions} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import type {WorkbenchSnapshot, WorkbenchStatePort} from '@nestos/workbench';

/** Persist shell preferences while delegating all sidebar controls to vfs-ui. */
export class WorkbenchSidebar {
    readonly navigation: HTMLElement;
    private readonly view: Sidebar;
    private readonly snapshot: WorkbenchSnapshot;
    constructor(private readonly sidebar: HTMLElement, opened: HTMLElement, private readonly persistence?: WorkbenchStatePort,
        navigationLabel?: string, windows?: WindowManagementOptions, defaultView?: string) {
        this.snapshot = persistence?.load() ?? {version: 1};
        sidebar.classList.add('workbench-sidebar');
        this.view = new Sidebar({container: sidebar, auxiliary: opened, title: navigationLabel ?? t('workbench.projects'),
            navigationLabel: t('workbench.projects'), presentation: nestOSVFSPresentation,
            state: {width: this.snapshot.width, view: this.snapshot.sidebarView ?? defaultView},
            changed: state => {this.snapshot.width = state.width; this.snapshot.sidebarView = state.view; this.save();},
            windowManagement: windows});
        this.navigation = this.view.navigation;
    }
    mountContext(element: HTMLElement): void {this.view.mountContext(element);}
    get activeView(): string {return this.view.activeView;}
    setViewChanged(listener: (kind: string) => void): void {this.view.setViewChanged(listener);}
    selectView(kind: string): void {this.view.selectView(kind);}
    addDrawer(kind: string, label: string, body: HTMLElement, toggle?: (collapsed: boolean) => void, options?: {before?: string}): () => void {return this.view.addDrawer(kind, label, body, toggle, options);}
    save(tabs?: WorkbenchSnapshot['tabs']): void {if (tabs) this.snapshot.tabs = tabs; this.persistence?.save({...this.snapshot});}
    destroy(): void {this.view.destroy(); this.sidebar.classList.remove('workbench-sidebar');}
}

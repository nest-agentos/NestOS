import {t} from '@nestos/common';
import {Sidebar, type WindowManagementOptions} from '@nestos/vfs-ui';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import type {WorkbenchSnapshot, WorkbenchStatePort} from '@nestos/workbench';

/** Keep shell preferences and tabs in the same host-owned snapshot. */
export class WorkbenchSidebar extends Sidebar {
    private readonly workbench: WorkbenchSnapshot;

    constructor(private readonly host: HTMLElement, opened: HTMLElement, private readonly persistence?: WorkbenchStatePort,
        navigationLabel?: string, windows?: WindowManagementOptions, defaultView?: string) {
        const snapshot: WorkbenchSnapshot = persistence?.load() ?? {version: 1};
        super({container: host, auxiliary: opened, title: navigationLabel ?? t('workbench.projects'),
            navigationLabel: t('workbench.projects'), presentation: nestOSVFSPresentation,
            state: {width: snapshot.width, view: snapshot.sidebarView ?? defaultView},
            changed: state => {
                snapshot.width = state.width;
                snapshot.sidebarView = state.view;
                persistence?.save({...snapshot});
            },
            windowManagement: windows});
        this.workbench = snapshot;
        host.classList.add('workbench-sidebar');
    }

    save(tabs?: WorkbenchSnapshot['tabs']): void {
        if (tabs) this.workbench.tabs = tabs;
        this.persistence?.save({...this.workbench});
    }

    override destroy(): void {
        super.destroy();
        this.host.classList.remove('workbench-sidebar');
    }
}

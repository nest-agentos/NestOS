import {t} from '@nestos/common';
import {moduleLoader} from '../lifecycle/module-loader';
import {observeNavigationVisibility} from './navigation-visibility';
import {workspaceStatus} from './workspace-status';

const loadSidebarStyles = moduleLoader(() => import('../styles/workspace-sidebar.css'));

/** Match the navigation data's visibility rules without delaying styles until after paint. */
export function observeSidebarStyles(layout: HTMLElement, sidebar: HTMLElement): () => void {
    let disposed = false, pending = false;
    let dismiss: (() => void) | undefined;
    const reveal = () => {delete sidebar.dataset.loadingStyles;};
    const load = () => {
        if (disposed || pending) return;
        pending = true;
        dismiss?.();
        sidebar.dataset.loadingStyles = t('status.loading');
        void loadSidebarStyles().then(() => {
            if (!disposed) {reveal(); stop();}
        }, error => {
            pending = false;
            if (!disposed) {reveal(); dismiss = workspaceStatus(sidebar, error, load, true);}
        });
    };
    const stop = observeNavigationVisibility(layout, sidebar, visible => {if (visible) load();});
    return () => {disposed = true; stop(); reveal(); dismiss?.();};
}

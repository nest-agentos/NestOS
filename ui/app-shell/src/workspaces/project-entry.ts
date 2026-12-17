import {moduleLoader} from '../lifecycle/module-loader';

/** Only code is shared. Each activation owns its services, state and subscriptions. */
export const loadProjectWorkspace = moduleLoader(() => import('../projects'));

export async function preloadProjectWorkspace(): Promise<void> {
    await loadProjectWorkspace();
}

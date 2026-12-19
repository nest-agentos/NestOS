import {SESSION_BROWSER_SCOPE} from './documents';

export const workbenchStoragePrefix = 'nestos.workbench.client.v1:';
export const workbenchStorageKey = (owner: string, scope: string) => workbenchStoragePrefix + JSON.stringify([owner, scope]);

/** A layout hint only. All reads still use the identity authenticated by the server. */
export function usesTagSidebar(owner?: string): boolean {
    if (!owner) return true;
    try {
        const raw = localStorage.getItem(workbenchStorageKey(owner, SESSION_BROWSER_SCOPE));
        const view = raw && JSON.parse(raw)?.snapshot?.sidebarView;
        return !view || view === 'tags';
    } catch {return false;}
}

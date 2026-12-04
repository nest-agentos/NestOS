import {SUPERADMIN_PROJECT_PATH, type SuperadminOverviewRequest} from '@nestos/app-contracts/superadmin';
import {folderBrowserPath, parseSessionRoute, projectConversationsPath, resolveBrowserTarget} from '@nestos/app-contracts';

export const managementProjectRoot = folderBrowserPath(SUPERADMIN_PROJECT_PATH);

export function managementSessionId(resource?: string): string | undefined {
    if (!resource || ['sessions', 'resources', 'schedules', 'archive'].includes(resource)) return;
    try {
        const target = resolveBrowserTarget(parseSessionRoute(resource).path);
        if (target.kind === 'session' && /^[A-Za-z0-9_-]{1,128}$/u.test(target.sessionId)) return target.sessionId;
    } catch { /* The workbench reports invalid routes. */ }
}

export function managementWorkbenchResource(resource?: string): string {
    if (!resource || resource === '/' || resource === 'sessions') return projectConversationsPath(SUPERADMIN_PROJECT_PATH);
    if (resource === 'resources' || resource === 'schedules' || resource === 'archive') return resource;
    const sessionId = managementSessionId(resource);
    return sessionId && !resource.includes('/') ? `${folderBrowserPath(SUPERADMIN_PROJECT_PATH + '/@sessions')}/${resource}` : resource;
}

export function superadminOverviewRequest(resource?: string): SuperadminOverviewRequest {
    if (resource === 'resources' || resource === 'schedules') return {tab: resource, includeSessionList: false};
    const sessionId = managementSessionId(resource);
    return {tab: 'sessions', ...(sessionId ? {sessionId, includeSessionList: false} : {})};
}

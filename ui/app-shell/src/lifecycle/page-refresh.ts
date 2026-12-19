import {MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common';
import type {StartupLevel, StartupSelection} from '@nestos/app-contracts/services';
import {initialReadRequest, initialWorkspaceRead} from './startup-read';
import {initialViewRequest} from './initial-view';
import {INITIAL_CHAT_DOCUMENTS} from '../persistence/documents';

type Route = {slug: string; resource?: string};

export function deferSidebar(resource?: string, level: StartupLevel = 'required'): boolean {
    return level === 'required' && !!resource && resource !== '/';
}

/** Nav and content share one authenticated read. A list landing can own the initial selection. */
export function pageRefresh(route: Route, workbench: boolean, level: StartupLevel = 'required') {
    const mobile = globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches === true;
    const late = deferSidebar(route.resource, mobile ? 'required' : level);
    const sidebar = late ? (mobile ? 'on-demand' : 'after-paint') : 'initial';
    const nav: StartupSelection = {assistant: level};
    const direct = !workbench && (route.slug === 'start' || route.slug === 'emails');
    const modules = direct ? nav : {...nav, flows: level, templates: level};
    const request = workbench ? initialViewRequest(INITIAL_CHAT_DOCUMENTS, route.resource) : undefined;
    const read = workbench ? undefined : initialReadRequest(route);
    if (request) request.modules = modules;
    if (read) read.modules = modules;
    if (request?.resourceId === '/') {
        request.tagLanding = mobile ? 'list' : 'first';
        delete request.resourceId;
    }
    if (late) {
        if (request?.initialPage) request.initialPage.sidebar = false;
        if (read?.task) read.task.includeSidebar = false;
        if (read?.inboxThreadId) delete read.inbox;
    }
    return {nav, content: {request, read, workspace: initialWorkspaceRead(route)}, sidebar} as const;
}

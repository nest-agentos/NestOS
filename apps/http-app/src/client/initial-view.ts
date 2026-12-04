import {initialManagementViewRequest, initialReadRequest, initialViewRequest, INITIAL_CHAT_DOCUMENTS, INITIAL_NATIVE_CHAT_DOCUMENTS, parseWorkspaceHash} from '@nestos/app-shell/startup';
import {ROUTE_ALIASES} from 'nestos-web/routes';
import {parseSessionRoute, resolveBrowserTarget, workbenchHarnessTarget} from '@nestos/app-contracts/routing';

const LIGHTWEIGHT_DEFERRED_SLUGS = new Set(['notes', 'kanban', 'dream', 'rooms', 'superadmin']);
export function useAppBusPageEvents(slug: string): boolean {return slug === 'kanban' || slug === 'emails';}

export function initialView(hash: string) {
    const route = parseWorkspaceHash(hash, 'start');
    const chat = route.slug === 'chat' || Object.hasOwn(ROUTE_ALIASES, route.slug);
    const editor = chat ? chatEditor(route.resource) : route.slug;
    const request = chat ? initialViewRequest(INITIAL_CHAT_DOCUMENTS, route.resource) : undefined;
    const resourceId = editor === 'chat' ? request?.resourceId : undefined;
    const isRemoteChat = Boolean(resourceId && (workbenchHarnessTarget(resourceId) || resolveBrowserTarget(resourceId).kind === 'remote'));
    const isFileOrLightweightRoute =
        (chat && Boolean(route.resource) && editor !== 'chat') ||
        LIGHTWEIGHT_DEFERRED_SLUGS.has(route.slug) ||
        (route.slug === 'settings' && route.resource === 'terminal');
    const deferEvents = Boolean(resourceId) || isFileOrLightweightRoute || useAppBusPageEvents(route.slug);
    const initialRead = chat ? undefined : initialReadRequest(route);
    const managementSession = initialRead?.superadmin?.sessionId;
    if (managementSession) return {
        deferEvents, deferCatalogs: false, page: route.slug, editor: 'chat',
        initialRead: undefined,
        request: initialManagementViewRequest(initialRead.documents ?? [], managementSession),
    };
    const deferCatalogs = isRemoteChat || isFileOrLightweightRoute || useAppBusPageEvents(route.slug);
    if (request && isRemoteChat) request.documents = INITIAL_NATIVE_CHAT_DOCUMENTS;
    return {deferEvents, deferCatalogs, page: route.slug, initialRead, request, notesRoot: route.slug === 'notes' && !route.resource, editor: isRemoteChat ? 'native' : editor};
}

function chatEditor(resource?: string): 'chat' | undefined {
    if (!resource) return;
    if (workbenchHarnessTarget(resource)) return 'chat';
    if (resource.replace(/^\//, '').startsWith('draft:')) return 'chat';
    try {
        const target = resolveBrowserTarget(parseSessionRoute(resource).path);
        if (target.kind === 'session' || target.kind === 'project-draft'
            || target.kind === 'remote' && (target.nativeSessionId || target.draft)) return 'chat';
    } catch { /* The resource loader reports invalid routes without fetching an unrelated editor. */ }
}

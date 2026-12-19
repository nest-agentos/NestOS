import {pageRefresh, isFileWorkspace, INITIAL_NATIVE_CHAT_DOCUMENTS, parseWorkspaceHash} from '@nestos/app-shell/startup';
import {ROUTE_ALIASES} from 'nestos-web/routes';
import {parseSessionRoute, resolveBrowserTarget, workbenchHarnessTarget} from '@nestos/app-contracts/routing';

const LIGHTWEIGHT_DEFERRED_SLUGS = new Set(['kanban', 'dream', 'rooms']);
export function isDirectPage(slug: string): boolean {return slug === 'start' || slug === 'emails';}
export function useAppBusPageEvents(slug: string): boolean {return slug === 'kanban' || slug === 'emails' || slug === 'twin';}

export function initialView(hash: string, level: import('@nestos/app-contracts/services').StartupLevel = 'required') {
    const route = parseWorkspaceHash(hash, 'start');
    const chat = route.slug === 'chat' || Object.hasOwn(ROUTE_ALIASES, route.slug);
    const editor = chat ? chatEditor(route.resource) : route.slug;
    const {content: {request, read: initialRead, workspace}, sidebar} = pageRefresh(route, chat, level);
    const resourceId = editor === 'chat' ? request?.resourceId : undefined;
    const isRemoteChat = Boolean(resourceId && (workbenchHarnessTarget(resourceId) || resolveBrowserTarget(resourceId).kind === 'remote'));
    const isFileOrLightweightRoute =
        (chat && Boolean(route.resource) && editor !== 'chat') ||
        isFileWorkspace(route.slug) || LIGHTWEIGHT_DEFERRED_SLUGS.has(route.slug) ||
        (route.slug === 'settings' && route.resource === 'terminal');
    // Hosted pages acquire their baseline and authenticated identity in the bootstrap reply.
    const pageInView = !chat && !isDirectPage(route.slug);
    const deferEvents = chat || pageInView || useAppBusPageEvents(route.slug);
    const deferCatalogs = level === 'required' && (!!initialRead?.twin || editor === 'chat' || isFileOrLightweightRoute || route.slug === 'emails');
    if (request && isRemoteChat) request.documents = INITIAL_NATIVE_CHAT_DOCUMENTS;
    return {workspace, sidebar, deferEvents, deferCatalogs, pageInView, page: route.slug,
        initialRead, request, editor: isRemoteChat ? 'native' : editor};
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

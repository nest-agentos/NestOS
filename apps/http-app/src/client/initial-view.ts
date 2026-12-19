import {initialReadRequest, initialViewRequest, initialWorkspaceRead, isFileWorkspace, INITIAL_CHAT_DOCUMENTS, INITIAL_NATIVE_CHAT_DOCUMENTS, parseWorkspaceHash} from '@nestos/app-shell/startup';
import {ROUTE_ALIASES} from 'nestos-web/routes';
import {parseSessionRoute, resolveBrowserTarget, workbenchHarnessTarget} from '@nestos/app-contracts/routing';

const LIGHTWEIGHT_DEFERRED_SLUGS = new Set(['kanban', 'dream', 'rooms']);
export function isDirectPage(slug: string): boolean {return slug === 'start' || slug === 'emails';}
export function useAppBusPageEvents(slug: string): boolean {return slug === 'kanban' || slug === 'emails' || slug === 'twin';}

export function initialView(hash: string) {
    const route = parseWorkspaceHash(hash, 'start');
    const chat = route.slug === 'chat' || Object.hasOwn(ROUTE_ALIASES, route.slug);
    const editor = chat ? chatEditor(route.resource) : route.slug;
    const request = chat ? initialViewRequest(INITIAL_CHAT_DOCUMENTS, route.resource) : undefined;
    const resourceId = editor === 'chat' ? request?.resourceId : undefined;
    const isRemoteChat = Boolean(resourceId && (workbenchHarnessTarget(resourceId) || resolveBrowserTarget(resourceId).kind === 'remote'));
    const isFileOrLightweightRoute =
        (chat && Boolean(route.resource) && editor !== 'chat') ||
        isFileWorkspace(route.slug) || LIGHTWEIGHT_DEFERRED_SLUGS.has(route.slug) ||
        (route.slug === 'settings' && route.resource === 'terminal');
    // Hosted pages acquire their baseline and authenticated identity in the bootstrap reply.
    const pageInView = !chat && !isDirectPage(route.slug);
    const deferEvents = chat || pageInView || useAppBusPageEvents(route.slug);
    const initialRead = chat ? undefined : initialReadRequest(route);
    // Twin source settings can request model connections without leaving their workspace.
    // The project draft factory waits for catalogs before mounting its composer.
    const draft = resourceId && !isRemoteChat && resolveBrowserTarget(resourceId).kind === 'project-draft';
    const deferCatalogs = !!initialRead?.twin || (editor === 'chat' && !draft) || isRemoteChat || isFileOrLightweightRoute || route.slug === 'emails';
    if (request && isRemoteChat) request.documents = INITIAL_NATIVE_CHAT_DOCUMENTS;
    return {workspace: initialWorkspaceRead(route), deferEvents, deferCatalogs, pageInView, page: route.slug,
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

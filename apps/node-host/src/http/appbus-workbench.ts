import {BusError} from '@nestos/appbus/core';
import {APPBUS_API_PREFIX, APPBUS_EVENT_RESOURCE, APPBUS_KANBAN_DECISION_QUERY, APPBUS_KANBAN_RESOURCE, APPBUS_NOTIFICATION_RESOURCE, APPBUS_PAGES, type NestosAppBusContract} from '@nestos/app-transport/http';
import type {AppBusServerRouter} from '@nestos/appbus/server';
import type {ApplicationRuntime} from '@nestos/app-core';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {readStartup} from '@nestos/app-core/host';
import type {AppBusMailClient} from './appbus-mail';

const prefix = APPBUS_API_PREFIX + '/bus/';
const kanbanTask = /^\/([^/]+)\/tasks\/([^/]+)$/;

export function workbenchBusRoute(method: string | undefined, url: URL): {path: string; body?: unknown} | undefined {
    const path = url.pathname;
    if (path.startsWith(APPBUS_NOTIFICATION_RESOURCE)) return notificationRoute(method, url);
    if (method === 'POST' && path === APPBUS_KANBAN_RESOURCE + '/operations')
        return {path: prefix + 'command/kanban.execute'};
    if (method === 'POST' && path === APPBUS_KANBAN_DECISION_QUERY)
        return {path: prefix + 'query/kanban.decisionSnapshot'};
    if (method !== 'GET') return;
    if (path === prefix + 'assistant/overview') return {path: prefix + 'query/assistant.overview', body: {}};
    if (path.startsWith(APPBUS_PAGES + '/')) return pageRoute(path, url.searchParams.get('read'));
    if (path === APPBUS_EVENT_RESOURCE + '/baseline') return {path: prefix + 'query/applicationEvents.baseline', body: {}};
    if (path === APPBUS_EVENT_RESOURCE) return {path: prefix + 'query/applicationEvents.read', body: eventQuery(url.searchParams)};
    if (!path.startsWith(APPBUS_KANBAN_RESOURCE + '/')) return;
    const match = kanbanTask.exec(path.slice(APPBUS_KANBAN_RESOURCE.length));
    if (!match) return;
    const includeSidebar = url.searchParams.get('includeSidebar');
    if (includeSidebar !== null && includeSidebar !== 'true' && includeSidebar !== 'false')
        throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid sidebar selector'});
    return {path: prefix + 'query/kanban.taskSnapshot', body: {
        boardId: decodeURIComponent(match[1]), itemId: decodeURIComponent(match[2]),
        options: includeSidebar === null ? undefined : {includeSidebar: includeSidebar === 'true'},
    }};
}

function notificationRoute(method: string | undefined, url: URL) {
    const path = url.pathname;
    if (method === 'PUT' && path === APPBUS_NOTIFICATION_RESOURCE + '/read-status')
        return {path: prefix + 'command/notifications.setRead'};
    if (method !== 'GET') return;
    if (path === APPBUS_NOTIFICATION_RESOURCE + '/summary') return {path: prefix + 'query/notifications.summary', body: {}};
    if (path !== APPBUS_NOTIFICATION_RESOURCE) return;
    const limit = url.searchParams.get('limit');
    return {path: prefix + 'query/notifications.list', body: {limit: limit === null ? undefined : Number(limit)}};
}

function pageRoute(path: string, selector: string | null) {
    const page = path.slice(APPBUS_PAGES.length + 1);
    if (!/^[a-z][a-z0-9-]{0,48}$/.test(page) || !selector || selector.length > 4096)
        throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid page startup request'});
    return {path: prefix + 'query/pages.open', body: {page, read: JSON.parse(selector) as unknown}};
}

function eventQuery(params: URLSearchParams) {
    const streamId = params.get('streamId'), sequence = params.get('sequence'), limit = params.get('limit');
    return {after: streamId !== null || sequence !== null ? {streamId, sequence: sequence === null ? NaN : Number(sequence)} : undefined,
        limit: limit === null ? undefined : Number(limit), includeNotifications: params.get('notifications') === 'true' || undefined};
}

export function registerWorkbenchBus(router: AppBusServerRouter<NestosAppBusContract>, runtime: Promise<ApplicationRuntime>,
    backend: () => Promise<ApplicationBackend>, mail: () => Promise<AppBusMailClient>) {
    registerNotifications(router, runtime);
    registerKanban(router, runtime);
    router.registerQuery('pages.open', async ({page, read}) => {
        if (typeof page !== 'string' || !/^[a-z][a-z0-9-]{0,48}$/.test(page) || !read ||
            page !== 'kanban' && (read.task || read.decision || read.kanbanCatalog) || page !== 'emails' && (read.inbox || read.inboxPreview || read.inboxThreadId)
            || page !== 'superadmin' && read.superadmin !== undefined)
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Startup selection does not match the page'});
        try {
            const [application, services] = await Promise.all([backend(), runtime]);
            return await readStartup(application, services, read, mail);
        }
        catch (error) {
            if ((error as {code?: string})?.code === 'EINVAL')
                throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid startup reading options'});
            throw error;
        }
    });
    router.registerQuery('applicationEvents.baseline', async () => (await runtime).events.eventBaseline());
    router.registerQuery('applicationEvents.read', async ({after, limit, includeNotifications}) => {
        if (after !== undefined && (!after || typeof after.streamId !== 'string' || !Number.isSafeInteger(after.sequence)))
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid event cursor'});
        if (includeNotifications !== undefined && includeNotifications !== true)
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid notification selector'});
        try {return await (await runtime).events.readEvents(after, limit, includeNotifications);}
        catch (error) {
            if ((error as {code?: string})?.code === 'ECONFLICT') throw new BusError({code: 'CURSOR_EXPIRED', message: 'Application event cursor expired'});
            if ((error as {code?: string})?.code === 'EINVAL') throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid event query'});
            throw error;
        }
    });
}

function registerKanban(router: AppBusServerRouter<NestosAppBusContract>, runtime: Promise<ApplicationRuntime>) {
    router.registerQuery('kanban.taskSnapshot', async ({boardId, itemId, options}) => {
        requireId(boardId); requireId(itemId);
        if (options !== undefined && (!options || typeof options !== 'object' ||
            options.includeSidebar !== undefined && typeof options.includeSidebar !== 'boolean'))
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid task snapshot options'});
        const kanban = (await runtime).kanban;
        if (!kanban?.taskSnapshot) throw new BusError({code: 'UNAVAILABLE', message: 'Task snapshots are unavailable'});
        try {return await kanban.taskSnapshot(boardId, itemId, options);}
        catch (error) {throw kanbanFailure(error);}
    });
    router.registerQuery('kanban.decisionSnapshot', async ({boardId, query}) => {
        requireId(boardId);
        const kanban = (await runtime).kanban;
        if (!kanban?.decisionSnapshot) throw new BusError({code: 'UNAVAILABLE', message: 'Decision snapshots are unavailable'});
        try {return await kanban.decisionSnapshot(boardId, query);}
        catch (error) {throw kanbanFailure(error);}
    });
    router.registerCommand('kanban.execute', async ({boardId, request}, ctx) => {
        requireId(boardId);
        if (!request || request.operationId !== ctx.operationId || !Number.isSafeInteger(request.expectedRevision) ||
            request.expectedRevision < 0 || typeof request.command?.type !== 'string')
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid Kanban operation'});
        const kanban = (await runtime).kanban;
        if (!kanban) throw new BusError({code: 'UNAVAILABLE', message: 'Kanban is unavailable'});
        try {return await kanban.execute(boardId, request);}
        catch (error) {throw kanbanFailure(error);}
    });
}

function registerNotifications(router: AppBusServerRouter<NestosAppBusContract>, runtime: Promise<ApplicationRuntime>) {
    router.registerQuery('notifications.summary', async () => (await runtime).events.notificationSummary());
    router.registerQuery('notifications.list', async ({limit}) => {
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200))
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid notification limit'});
        return (await runtime).events.listNotifications(limit);
    });
    router.registerCommand('notifications.setRead', async ({eventId, read}) => {
        if (typeof eventId !== 'string' || !eventId || eventId.length > 512 || typeof read !== 'boolean')
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid notification state'});
        try {await (await runtime).events.setNotificationRead(eventId, read);}
        catch (error) {
            if ((error as {code?: string})?.code === 'ENOENT') throw new BusError({code: 'NOT_FOUND', message: 'Notification expired or unavailable'});
            throw error;
        }
        return {ok: true} as const;
    });
}

function requireId(id: unknown): asserts id is string {
    if (typeof id !== 'string' || !id || id.length > 512) throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid Kanban resource ID'});
}

function kanbanFailure(error: unknown): BusError {
    const {code, outcome} = (error ?? {}) as {code?: string; outcome?: string};
    const domainCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(code) ? code : undefined;
    const classification = domainCode === 'REVISION_CONFLICT' || domainCode === 'ECONFLICT' ? 'CONFLICT'
        : domainCode === 'FORBIDDEN' || domainCode === 'EACCES' ? 'FORBIDDEN'
            : domainCode?.endsWith('_NOT_FOUND') ? 'NOT_FOUND' : domainCode ? 'INVALID_ARGUMENT' : 'INTERNAL_ERROR';
    return new BusError({code: classification, message: domainCode ?? 'Kanban operation failed',
        outcome: outcome === 'unknown' || outcome === 'partial' || domainCode === 'WRITE_OUTCOME_UNKNOWN' ? 'unknown' : 'failed',
        details: domainCode ? {domainCode} : undefined});
}

import {BusError, defineErrorMapping} from '@nestos/appbus/core';
import type {NestosAppBusContract} from '@nestos/app-transport/http';
import type {AppBusServerRouter} from '@nestos/appbus/server';
import type {ApplicationRuntime} from '@nestos/app-core';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {readStartup} from '@nestos/app-core/host';
import type {AppBusMailClient} from './appbus-mail';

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
        catch (error) {return kanbanFailure(error);}
    });
    router.registerQuery('kanban.decisionSnapshot', async ({boardId, query}) => {
        requireId(boardId);
        const kanban = (await runtime).kanban;
        if (!kanban?.decisionSnapshot) throw new BusError({code: 'UNAVAILABLE', message: 'Decision snapshots are unavailable'});
        try {return await kanban.decisionSnapshot(boardId, query);}
        catch (error) {return kanbanFailure(error);}
    });
    router.registerCommand('kanban.execute', async ({boardId, request}) => {
        requireId(boardId);
        if (!request || !Number.isSafeInteger(request.expectedRevision) ||
            request.expectedRevision < 0 || typeof request.command?.type !== 'string')
            throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid Kanban operation'});
        const kanban = (await runtime).kanban;
        if (!kanban) throw new BusError({code: 'UNAVAILABLE', message: 'Kanban is unavailable'});
        try {return await kanban.execute(boardId, request);}
        catch (error) {return kanbanFailure(error);}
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

const kanbanFailure = defineErrorMapping(code =>
    code === 'REVISION_CONFLICT' || code === 'ECONFLICT' ? 'CONFLICT'
        : code === 'FORBIDDEN' || code === 'EACCES' ? 'FORBIDDEN'
            : code.endsWith('_NOT_FOUND') ? 'NOT_FOUND' : 'INVALID_ARGUMENT',
    code => code === 'WRITE_OUTCOME_UNKNOWN');

import {BusError, defineRoutes, type ResourceRoute} from '@nestos/appbus/core';
import {APPBUS_API_PREFIX, APPBUS_EVENT_RESOURCE, APPBUS_KANBAN_DECISION_QUERY, APPBUS_KANBAN_RESOURCE,
    APPBUS_MAIL_RESOURCE, APPBUS_NOTIFICATION_RESOURCE, type NestosAppBusContract} from './appbus-contract';
import {APPBUS_PAGES} from './page-startup';
import {APPBUS_PROJECT_FILES, PROJECT_FILE_ROUTES} from './project-file-routes';

function selector(value: string | null, max: number) {
    if (!value || value.length > max) throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid read selector'});
    return JSON.parse(value) as unknown;
}

function params(input: Record<string, unknown>) {
    const query = new URLSearchParams();
    for (const [key,value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value));
    return query;
}

function range(value: string | null) {
    return value === null ? undefined : /^[0-9]+$/.test(value) ? Number(value) : NaN;
}

function fileRoute(key: string, route: {method: ResourceRoute['method']; suffix: string}): ResourceRoute {
    const upload = key === 'command/projectFiles.writeAsset';
    return {path: APPBUS_PROJECT_FILES + route.suffix, method: route.method,
        binaryBody: upload ? 'data' : undefined,
        binaryResponse: ['query/projectFiles.readAsset','query/projectFiles.readBytes','query/projectFiles.readImage'].includes(key),
        encode: input => params(upload ? {path: input.path, name: input.name} : input),
        decode: q => upload ? {path: q.get('path'), name: q.get('name')} : {
            path: q.get('path'), name: q.get('name'), reference: q.get('reference'),
            offset: range(q.get('offset')), length: range(q.get('length')),
            includeEntries: q.get('includeEntries') === 'true' || undefined,
            includeReadingPosition: q.get('includeReadingPosition') === 'true' || undefined,
        }};
}

const mailRead = (path: string): ResourceRoute => ({path, method: 'GET',
    encode: read => params({read: JSON.stringify(read)}), decode: q => selector(q.get('read') ?? '{}',8192)});

export const appRoutes = defineRoutes<NestosAppBusContract>({
    ...Object.fromEntries(Object.entries(PROJECT_FILE_ROUTES).map(([key,route]) => [key,fileRoute(key,route)])),
    'query/pages.open': {method: 'GET', path: APPBUS_PAGES + '/:page',
        encode: ({read}) => params({read: JSON.stringify(read)}),
        decode: (q,{page}) => ({page, read: selector(q.get('read'),4096)})},
    'query/applicationEvents.baseline': {method: 'GET', path: APPBUS_EVENT_RESOURCE + '/baseline'},
    'query/applicationEvents.read': {method: 'GET', path: APPBUS_EVENT_RESOURCE,
        encode: ({after,limit,includeNotifications}) => params({...after,limit,notifications: includeNotifications || undefined}),
        decode: q => ({after: q.has('streamId') || q.has('sequence') ? {streamId: q.get('streamId'),
            sequence: q.has('sequence') ? Number(q.get('sequence')) : NaN} : undefined,
            limit: q.has('limit') ? Number(q.get('limit')) : undefined, includeNotifications: q.get('notifications') === 'true' || undefined})},
    'query/notifications.summary': {method: 'GET', path: APPBUS_NOTIFICATION_RESOURCE + '/summary'},
    'query/notifications.list': {method: 'GET', path: APPBUS_NOTIFICATION_RESOURCE, encode: params,
        decode: q => ({limit: q.has('limit') ? Number(q.get('limit')) : undefined})},
    'command/notifications.setRead': {method: 'PUT', path: APPBUS_NOTIFICATION_RESOURCE + '/read-status'},
    'query/assistant.overview': {method: 'GET', path: APPBUS_API_PREFIX + '/bus/assistant/overview'},
    'query/kanban.taskSnapshot': {method: 'GET', path: APPBUS_KANBAN_RESOURCE + '/:boardId/tasks/:itemId',
        encode: ({options}) => params({includeSidebar: options?.includeSidebar}),
        decode: (q,path) => {
            const flag = q.get('includeSidebar');
            if (flag !== null && flag !== 'true' && flag !== 'false') throw new Error('Invalid sidebar selector');
            return {...path,options: flag === null ? undefined : {includeSidebar: flag === 'true'}};
        }},
    'query/kanban.decisionSnapshot': {method: 'POST', path: APPBUS_KANBAN_DECISION_QUERY},
    'command/kanban.execute': {method: 'POST', path: APPBUS_KANBAN_RESOURCE + '/operations'},
    'query/mail.list': mailRead(APPBUS_MAIL_RESOURCE),
    'query/mail.thread': mailRead(APPBUS_MAIL_RESOURCE + '/threads'),
    'query/mail.sourceConfigs': {method: 'GET', path: APPBUS_MAIL_RESOURCE + '/source-configs'},
    'command/mail.markRead': {method: 'PUT', path: APPBUS_MAIL_RESOURCE + '/read-status'},
    'command/mail.setThreadsRead': {method: 'PUT', path: APPBUS_MAIL_RESOURCE + '/read-status/batch'},
    'command/mail.setThreadsArchived': {method: 'PUT', path: APPBUS_MAIL_RESOURCE + '/archive'},
    'command/mail.setThreadsPinned': {method: 'PUT', path: APPBUS_MAIL_RESOURCE + '/pin'},
    'command/mail.moveThreads': {method: 'PUT', path: APPBUS_MAIL_RESOURCE + '/folder-assignment'},
    'command/mail.createFolder': {method: 'POST', path: APPBUS_MAIL_RESOURCE + '/folders'},
    'command/mail.deleteFolder': {method: 'POST', path: APPBUS_MAIL_RESOURCE + '/folders/delete'},
    'command/mail.deleteThreads': {method: 'POST', path: APPBUS_MAIL_RESOURCE + '/delete'},
    'command/mail.saveSourceConfig': {method: 'PUT', path: APPBUS_MAIL_RESOURCE + '/source-configs'},
    'command/mail.deleteSourceConfig': {method: 'POST', path: APPBUS_MAIL_RESOURCE + '/source-configs/delete'},
    'command/mail.requestMessageRefresh': {method: 'POST', path: APPBUS_MAIL_RESOURCE + '/message-refresh'},
    'command/mail.refresh': {method: 'POST', path: APPBUS_MAIL_RESOURCE + '/refresh'},
});

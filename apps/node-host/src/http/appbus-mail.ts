import {BusError} from '@nestos/appbus/core';
import type {AppBusServerRouter} from '@nestos/appbus/server';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {APPBUS_API_PREFIX, APPBUS_MAIL_RESOURCE, type NestosAppBusContract} from '@nestos/app-transport/http';

export type AppBusMailClient = Awaited<ReturnType<ApplicationBackend['mailView']>>;
const prefix = APPBUS_API_PREFIX + '/bus/';

export function mailBusRoute(method: string | undefined, url: URL): {path: string; body?: unknown} | undefined {
    if (method === 'PUT' && url.pathname === APPBUS_MAIL_RESOURCE + '/read-status')
        return {path: prefix + 'command/mail.markRead'};
    if (method === 'PUT' && url.pathname === APPBUS_MAIL_RESOURCE + '/read-status/batch')
        return {path: prefix + 'command/mail.setThreadsRead'};
    if (method === 'PUT' && url.pathname === APPBUS_MAIL_RESOURCE + '/archive')
        return {path: prefix + 'command/mail.setThreadsArchived'};
    if (method === 'PUT' && url.pathname === APPBUS_MAIL_RESOURCE + '/pin')
        return {path: prefix + 'command/mail.setThreadsPinned'};
    if (method === 'PUT' && url.pathname === APPBUS_MAIL_RESOURCE + '/folder-assignment')
        return {path: prefix + 'command/mail.moveThreads'};
    if (method === 'POST' && url.pathname === APPBUS_MAIL_RESOURCE + '/folders')
        return {path: prefix + 'command/mail.createFolder'};
    if (method === 'POST' && url.pathname === APPBUS_MAIL_RESOURCE + '/folders/delete')
        return {path: prefix + 'command/mail.deleteFolder'};
    if (method === 'POST' && url.pathname === APPBUS_MAIL_RESOURCE + '/delete')
        return {path: prefix + 'command/mail.deleteThreads'};
    if (method === 'PUT' && url.pathname === APPBUS_MAIL_RESOURCE + '/source-configs')
        return {path: prefix + 'command/mail.saveSourceConfig'};
    if (method === 'POST' && url.pathname === APPBUS_MAIL_RESOURCE + '/source-configs/delete')
        return {path: prefix + 'command/mail.deleteSourceConfig'};
    if (method === 'GET' && url.pathname === APPBUS_MAIL_RESOURCE + '/source-configs')
        return {path: prefix + 'query/mail.sourceConfigs', body: {}};
    if (method === 'POST' && url.pathname === APPBUS_MAIL_RESOURCE + '/refresh')
        return {path: prefix + 'command/mail.refresh'};
    if (method === 'POST' && url.pathname === APPBUS_MAIL_RESOURCE + '/message-refresh')
        return {path: prefix + 'command/mail.requestMessageRefresh'};
    if (method !== 'GET') return;
    const name = url.pathname === APPBUS_MAIL_RESOURCE ? 'list' : url.pathname === APPBUS_MAIL_RESOURCE + '/threads' ? 'thread' : undefined;
    if (!name) return;
    const selector = url.searchParams.get('read') ?? '{}';
    if (selector.length > 8192) throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid mail read selector'});
    return {path: prefix + 'query/mail.' + name, body: JSON.parse(selector) as unknown};
}

export function registerMailBus(router: AppBusServerRouter<NestosAppBusContract>,
    mail: () => Promise<AppBusMailClient>, notifyRead: (operationId: string) => void) {
    router.registerQuery('mail.list', input => withMail(mail, client => client.queryMail(input)));
    router.registerQuery('mail.thread', input => withMail(mail, client => client.readThread(input)));
    router.registerQuery('mail.sourceConfigs', () => withMail(mail, client => requireMethod(client.listSourceConfigs, 'listSourceConfigs')()));
    router.registerCommand('mail.markRead', async (input, ctx) => {
        await withMail(mail, client => client.confirmThreadRead(input));
        notifyRead(ctx.operationId);
        return {ok: true} as const;
    });
    router.registerCommand('mail.setThreadsRead', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.setThreadsRead, 'setThreadsRead')({...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.setThreadsArchived', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.setThreadsArchived, 'setThreadsArchived')({...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.setThreadsPinned', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.setThreadsPinned, 'setThreadsPinned')({...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.moveThreads', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.moveThreadsToFolder, 'moveThreadsToFolder')({...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.createFolder', async (input, ctx) => {
        const folder = await withMail(mail, client => requireMethod(client.createFolder, 'createFolder')({...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return folder;
    });
    router.registerCommand('mail.deleteFolder', async (input, ctx) => {
        await withMail(mail, client => requireMethod(client.deleteFolder, 'deleteFolder')({...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return {ok: true} as const;
    });
    router.registerCommand('mail.deleteThreads', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.deleteThreads, 'deleteThreads')({...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.saveSourceConfig', async (input, ctx) => {
        const saved = await withMail(mail, client => requireMethod(client.saveSourceConfig, 'saveSourceConfig')({...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return saved;
    });
    router.registerCommand('mail.deleteSourceConfig', async (input, ctx) => {
        await withMail(mail, client => requireMethod(client.deleteSourceConfig, 'deleteSourceConfig')({...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return {ok: true} as const;
    });
    router.registerCommand('mail.refresh', async () => {
        await withMail(mail, client => client.refreshMail());
        return {ok: true} as const;
    });
    router.registerCommand('mail.requestMessageRefresh', async (input, ctx) => {
        await withMail(mail, async client => {
            if (!client.requestMessageRefresh) throw new BusError({code: 'UNAVAILABLE', message: 'Mail refresh unavailable'});
            await client.requestMessageRefresh({...input, operationId: ctx.operationId});
        });
        return {ok: true} as const;
    });
}

function requireMethod<T>(method: T | undefined, name: string): T {
    if (!method) throw new BusError({code: 'UNAVAILABLE', message: `Mail ${name} unavailable`});
    return method;
}

async function withMail<T>(mail: () => Promise<AppBusMailClient>, read: (client: AppBusMailClient) => Promise<T>): Promise<T> {
    try {return await read(await mail());}
    catch (error) {
        const code = (error as {code?: unknown})?.code;
        const domainCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : undefined;
        const classification = domainCode === 'MAIL_READ_STALE' || domainCode === 'ECONFLICT' ? 'CONFLICT'
            : domainCode === 'ENOENT' || domainCode?.endsWith('_NOT_FOUND') ? 'NOT_FOUND'
                : domainCode === 'EINVAL' || domainCode?.startsWith('INVALID_') ? 'INVALID_ARGUMENT' : 'INTERNAL_ERROR';
        throw new BusError({code: classification, message: domainCode ?? 'Mail operation failed',
            details: domainCode ? {domainCode} : undefined});
    }
}

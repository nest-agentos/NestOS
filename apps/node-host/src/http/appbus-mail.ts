import {BusError, defineErrorMapping} from '@nestos/appbus/core';
import type {AppBusServerRouter} from '@nestos/appbus/server';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {mailModule, type NestosAppBusContract} from '@nestos/app-transport/http';

export type AppBusMailClient = Awaited<ReturnType<ApplicationBackend['mailView']>>;
export function registerMailBus(router: AppBusServerRouter<NestosAppBusContract>,
    mail: () => Promise<AppBusMailClient>, notifyRead: (operationId: string) => void) {
    router.bind({...mailModule, commands: {}}, {
        resolve: async () => {
            const client = await mail();
            return {
                list: input => client.queryMail(input),
                thread: input => client.readThread(input),
                sourceConfigs: () => requireMethod(client.listSourceConfigs, 'listSourceConfigs').call(client),
            };
        },
        errors: mailFailure,
    });
    registerThreadWrites(router,mail,notifyRead);
    registerConfigurationWrites(router,mail,notifyRead);
    router.registerCommand('mail.markRead', async (input, ctx) => {
        await withMail(mail, client => client.confirmThreadRead(input));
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

function registerThreadWrites(router: AppBusServerRouter<NestosAppBusContract>,
    mail: () => Promise<AppBusMailClient>, notifyRead: (operationId: string) => void) {
    router.registerCommand('mail.setThreadsRead', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.setThreadsRead, 'setThreadsRead').call(client, {...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.setThreadsArchived', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.setThreadsArchived, 'setThreadsArchived').call(client, {...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.setThreadsPinned', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.setThreadsPinned, 'setThreadsPinned').call(client, {...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.moveThreads', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.moveThreadsToFolder, 'moveThreadsToFolder').call(client, {...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
    router.registerCommand('mail.deleteThreads', async (input, ctx) => {
        const result = await withMail(mail, client => requireMethod(client.deleteThreads, 'deleteThreads').call(client, {...input, operationId: ctx.operationId}));
        if (result.succeeded.length) notifyRead(ctx.operationId);
        return result;
    });
}

function registerConfigurationWrites(router: AppBusServerRouter<NestosAppBusContract>,
    mail: () => Promise<AppBusMailClient>, notifyRead: (operationId: string) => void) {
    router.registerCommand('mail.createFolder', async (input, ctx) => {
        const folder = await withMail(mail, client => requireMethod(client.createFolder, 'createFolder').call(client, {...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return folder;
    });
    router.registerCommand('mail.deleteFolder', async (input, ctx) => {
        await withMail(mail, client => requireMethod(client.deleteFolder, 'deleteFolder').call(client, {...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return {ok: true} as const;
    });
    router.registerCommand('mail.saveSourceConfig', async (input, ctx) => {
        const saved = await withMail(mail, client => requireMethod(client.saveSourceConfig, 'saveSourceConfig').call(client, {...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return saved;
    });
    router.registerCommand('mail.deleteSourceConfig', async (input, ctx) => {
        await withMail(mail, client => requireMethod(client.deleteSourceConfig, 'deleteSourceConfig').call(client, {...input, operationId: ctx.operationId}));
        notifyRead(ctx.operationId);
        return {ok: true} as const;
    });
}

function requireMethod<T>(method: T | undefined, name: string): T {
    if (!method) throw new BusError({code: 'UNAVAILABLE', message: `Mail ${name} unavailable`});
    return method;
}

async function withMail<T>(mail: () => Promise<AppBusMailClient>, read: (client: AppBusMailClient) => Promise<T>): Promise<T> {
    try {return await read(await mail());}
    catch (error) {return mailFailure(error);}
}

const mailFailure = defineErrorMapping(code =>
    code === 'MAIL_READ_STALE' || code === 'ECONFLICT' ? 'CONFLICT'
        : code === 'ENOENT' || code.endsWith('_NOT_FOUND') ? 'NOT_FOUND'
            : code === 'EINVAL' || code.startsWith('INVALID_') ? 'INVALID_ARGUMENT' : 'INTERNAL_ERROR');

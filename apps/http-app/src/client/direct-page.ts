import {startupSources} from './startup-sources';
import {workbenchHash} from '@nestos/app-contracts/routing';
import {appBusApplicationEvents, appBusMailClient, appBusUiDocuments} from '@nestos/app-transport/http';
import type {ApplicationClient, StartupReadResult} from '@nestos/app-contracts/services';
import type {BrowserAppBus} from './browser-appbus';
import type {ApplicationConnection} from './application-connection';
import {stylesReady} from './styles-ready';
import {markEditorReady} from './startup-timing';

type Page = {slug: string; resource?: string};

export function openDirectPage(route: Page, result: Promise<StartupReadResult>, {bus: appBus}: BrowserAppBus,
    signal: AbortSignal, preloadThread: boolean, verifiedUser: () => string | undefined, onReady: () => void) {
    const events = appBusApplicationEvents(appBus);
    const actions = pageActions(verifiedUser, signal);
    let unmount: (() => Promise<void>) | undefined;
    signal.addEventListener('abort', () => {void Promise.allSettled([unmount?.(), actions.close()]);}, {once: true});
    const ready = Promise.all([result, stylesReady(), loadPage(route, () => appBusMailClient(appBus), preloadThread)]).then(async ([startup, , mount]) => {
        signal.throwIfAborted();
        const close = await mount({startup, adminAudit: verifiedUser() === 'admin', events, documents: appBusUiDocuments(appBus), actions: actions.get, navigate,
            readAssistant: startupSources(startup.modules ?? {}, appBus, signal).assistant,
            assistantOverview: () => appBus.request('assistant.overview', {})});
        if (signal.aborted) {await close(); return;}
        unmount = close;
        markEditorReady(); onReady();
    });
    return ready;
}

type Options = Parameters<typeof import('@nestos/app-shell/http-start').mountHttpStart>[0];

async function loadPage(route: Page, createMail: () => ReturnType<typeof appBusMailClient>, preloadThread: boolean) {
    if (route.slug === 'emails') {
        const [{mountHttpMail, preloadMailThreadReader}] = await Promise.all([
            import('@nestos/app-shell/http-mail'),
            import('@nestos/common').then(m => m.ensureLocaleDomain('mail')),
        ]);
        const client = createMail();
        if (preloadThread) void preloadMailThreadReader().catch(() => {});
        return (options: Options) => mountHttpMail({...options, client, onContentSelection: selectionHandler(options.actions)}, route.resource);
    }
    const [{mountHttpStart}, {WORKSPACES}] = await Promise.all([import('@nestos/app-shell/http-start'), import('nestos-web/workspaces')]);
    return (options: Options) => mountHttpStart(options, WORKSPACES);
}

function pageActions(verifiedUser: () => string | undefined, signal: AbortSignal) {
    let connection: ApplicationConnection | undefined, pending: Promise<ApplicationClient> | undefined;
    async function open() {
        const user = verifiedUser();
        if (!user) throw Object.assign(new Error('Mail user is not authenticated'), {code: 'UNAUTHENTICATED'});
        const {connectApplication} = await import('./application-connection');
        signal.throwIfAborted();
        connection = connectApplication(user, true);
        return connection.ready;
    }
    return {get: () => pending ??= open().catch(async error => {
        await connection?.close().catch(() => {}); connection = undefined; pending = undefined; throw error;
    }), close: () => connection?.close()};
}

function selectionHandler(get: () => Promise<ApplicationClient>) {
    type Handler = ReturnType<typeof import('@nestos/app-shell/document-selection').createContentSelectionChat>;
    let pending: Promise<Handler> | undefined;
    async function prepare(): Promise<Handler> {
        const [{services, backend}, {createContentSelectionChat}, {prepareSessionChatRequest}] = await Promise.all([
            get(), import('@nestos/app-shell/document-selection'), import('@nestos/llm-ui-adapter/independent'),
        ]);
        return createContentSelectionChat(services, backend, prepareSessionChatRequest, async request => {
            navigate(workbenchHash(request.resourceId));
        });
    }
    return async (...args: Parameters<Handler>) => (await (pending ??= prepare().catch(error => {pending = undefined; throw error;})))(...args);
}

function navigate(hash: string): void {
    history.pushState(null, '', hash);
    location.reload();
}

import { createStartupStatus } from './client/startup-status';
import {authenticatedStartupFetch, connectApplication} from './client/application-connection';
import {isDirectPage} from './client/initial-view';
import {authenticatedUserHint} from './client/identity';
import {pageRefresh, parseWorkspaceHash} from '@nestos/app-shell/startup';
import {readPageStartup} from '@nestos/app-transport/http/startup';
import {installStartupNavigation} from './client/startup-navigation';
import {preloadBrowserEditor} from 'nestos-web/preload';

const startup = createStartupStatus(), stopStartupNavigation = installStartupNavigation();
performance.mark('nestos:entry');
const route = parseWorkspaceHash(location.hash, 'start');
if (isDirectPage(route.slug)) void startDirectPage(route).catch(failure);
else startWorkbench();

async function startDirectPage(route: {slug: string; resource?: string}) {
    let user: string | undefined;
    const fetcher = authenticatedStartupFetch(id => {user = id;}, authenticatedUserHint());
    const abort = new AbortController();
    window.addEventListener('pagehide', event => {if (!event.persisted) abort.abort();}, {signal: abort.signal});
    const {createBrowserAppBus} = await import('./client/browser-appbus');
    if (abort.signal.aborted) return;
    const appBus = createBrowserAppBus(fetcher, abort.signal);
    abort.signal.addEventListener('abort', () => {void appBus.bus.close();}, {once: true});
    const request = pageRefresh(route, false).content.read!;
    const result = readPageStartup(appBus.bus, route.slug, request, abort.signal).then(data => {
        performance.mark('nestos:data-ready'); return data;
    });
    void result.catch(() => {});
    const preloadThread = !!(request.inboxPreview || request.inboxThreadId);
    void import('./client/direct-page').then(module => module.openDirectPage(route, result, appBus, abort.signal, preloadThread, () => user, () => {
        document.body.dataset.httpNavReady = '';
        delete document.body.dataset.appStarting;
        startup.ready();
    })).catch(error => {if (!abort.signal.aborted) {abort.abort(); failure(error);}});
}

function startWorkbench() {
    const connection = connectApplication();
    void connection.ready.catch(() => {});
    void preloadBrowserEditor(connection.editor).catch(() => {});
    void import('./client/hosted-application').then(module => module.startApplicationClient(message => startup.progress(message), () => {
        stopStartupNavigation();
        document.body.dataset.httpNavReady = '';
        const mobileDetail = document.documentElement.hasAttribute('data-http-entry-detail')
            && matchMedia('(max-width: 768px)').matches;
        if (!mobileDetail) delete document.body.dataset.appStarting;
        startup.ready();
    }, connection))
    .catch(error => {
        failure(error);
        void connection.close().catch(() => {});
    });
}

function failure(error: unknown) {
    console.error('[Bootstrap] Fatal:', error);
    startup.fail(error);
}

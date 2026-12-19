import {startupSources} from './startup-sources';
import {randomUUID} from '@nestos/common/startup';
import {PreparedHttpBootstrap, SnapshotCache, RPC_VERSION, readPageStartup} from '@nestos/app-transport/http/startup';
import {setFileRecoveryOwner, usesTagSidebar} from '@nestos/app-shell/startup';
import {BrowserRequestTrace} from './request-trace';
import {ConnectionStatus, type ConnectionState} from './connection-status';
import {acceptAuthenticatedUser, authenticatedUserHint, pinnedPageUser, rememberAuthenticatedUser, resolveUser} from './identity';
import {ACCOUNT_MANAGEMENT_HEADER, USER_PERMISSIONS_HEADER} from '@nestos/app-contracts/user-permissions';
import {cellsIdentities} from './user-permissions';
import {initialView,useAppBusPageEvents} from './initial-view';
export type {ConnectionState} from './connection-status';

let preparedVmmUser: string | undefined;

/** Start authenticated data transfer independently of the UI and RPC implementation. */
export function connectApplication(terminalUser?: string, demandEvents = false, level: import('@nestos/app-contracts/services').StartupLevel = 'required') {
    const terminalOnly = terminalUser !== undefined;
    const listeners = new AbortController(), status = new ConnectionStatus(!terminalOnly);
    const route = initialView(terminalOnly ? '' : location.hash, level);
    const tracing = new BrowserRequestTrace();
    if (!terminalOnly) tracing.bindNavigation(listeners.signal);
    // A remembered certificate user lets bootstrap start without waiting for /api/identity;
    // every response is still checked against the authenticated user header.
    const pinned = pinnedPageUser();
    const hint = terminalOnly || pinned ? undefined : authenticatedUserHint();
    if (route.request?.tagLanding && !usesTagSidebar(pinned ?? hint)) delete route.request.tagLanding;
    const deferEvents = demandEvents || route.deferEvents || !!hint;
    const eventsOnDemand=demandEvents || !terminalOnly && useAppBusPageEvents(route.page);
    let verifiedUser: string | undefined;
    const pinUser=(userId:string)=>{verifiedUser=userId;setFileRecoveryOwner(userId);tracing.restore(userId);};
    const identity=terminalOnly?Promise.resolve(terminalUser):deferEvents?undefined:resolveUser(listeners.signal);
    const fetchAuthenticated = tracing.wrap(identity ? authenticatedFetch(identity) : authenticatedStartupFetch(pinUser, pinned ?? hint));
    let permissionsAvailable = false, accountManagement = false;
    const fetcher: typeof fetch = async (input, init) => {
        const response = await fetchAuthenticated(input, init);
        if (response.ok && response.headers.get(USER_PERMISSIONS_HEADER) === 'cells') {
            permissionsAvailable = true;
            accountManagement = response.headers.get(ACCOUNT_MANAGEMENT_HEADER) === 'enabled';
        }
        return response;
    };
    const clientId = randomUUID();
    const busReady = import('./browser-appbus').then(({createBrowserAppBus}) => {
        listeners.signal.throwIfAborted();
        return createBrowserAppBus(fetcher, listeners.signal);
    });
    const startup = terminalOnly ? undefined : route.initialRead;
    // The dedicated mail endpoint can read a thread without creating a hosted mail view.
    const page = startup && !route.pageInView ? busReady.then(({bus}) =>
        readPageStartup(bus, route.page, startup, listeners.signal)) : undefined;
    void page?.catch(() => {});
    let live: ReturnType<typeof import('./live-connection').adoptConnection> | undefined;
    const preparing = Promise.resolve(identity).then(userId => {
        listeners.signal.throwIfAborted();
        if (userId && !terminalOnly) {pinUser(userId); rememberAuthenticatedUser(userId);}
        const snapshots = !terminalOnly && (userId || deferEvents) ? authenticatedSnapshots(() => userId ?? hint, () => verifiedUser) : undefined;
        const prepared = new PreparedHttpBootstrap({clientId, fetcher, snapshots, initialView: route.request,
            startup: route.pageInView && startup ? {read: startup, ...route.workspace}
                : !route.request ? {read: {modules: {flows: level, templates: level}}} : undefined,
            deferCatalogs: terminalOnly || route.deferCatalogs});
        tracing.bootstrap(prepared.packet); return prepared;
    });
    const ready = Promise.all([preparing, import('./live-connection'), busReady]).then(([prepared, module, applicationBus]) => {
        listeners.signal.throwIfAborted();
        live = module.adoptConnection(prepared, fetcher, applicationBus, status, listeners.signal, {
            compatibility: error => tracing.compatibility(error),
            updateFailure: error => tracing.viewUpdateFailure(clientId, error),
        }, deferEvents, eventsOnDemand);
        return live.ready;
    }).then(async root => {
        const initialRead = page ? await page : root.initialRead;
        const modules = root.modules ?? root.initialRead?.modules;
        const sources = modules && startupSources({...modules, ...initialRead?.modules}, (await busReady).bus, listeners.signal);
        const report = root.backend.reportClientDiagnostic?.bind(root.backend);
        if (!terminalOnly) {
            if(report&&!deferEvents)tracing.setReporter(report);
            performance.mark('nestos:data-ready');
            if (permissionsAvailable && verifiedUser && verifiedUser !== 'admin' && !hint && preparedVmmUser !== verifiedUser) {
                preparedVmmUser = verifiedUser;
                void cellsIdentities(fetchAuthenticated).ownProjects?.prepare(randomUUID()).catch(() => {});
            }
        }
        return {...root, initialRead, sources};
    });
    let closing: Promise<void> | undefined;
    const startDeferredEvents=deferEvents?async()=>{
        const root=await ready;
        const report=root.backend.reportClientDiagnostic?.bind(root.backend);
        if(report)tracing.setReporter(report);
        if (!eventsOnDemand) await live!.startEvents();
    }:undefined;
    const prepareWorkspaceEvents = (slug: string) => {
        if (eventsOnDemand && !useAppBusPageEvents(slug))
            void ready.then(() => live!.startEvents()).catch(() => {});
    };
    const prepareCatalogs = () => ready.then(root => root.deferredCatalogs ? live!.prepareCatalogs() : undefined);
    const close = () => closing ??= (async () => {
        listeners.abort(); status.close();
        await Promise.allSettled([busReady.then(({bus}) => bus.close()), live ? live.close() : preparing.then(prepared => prepared.close(), () => {})]);
    })();
    // A page in the back/forward cache still owns its view and can resume the event stream.
    window.addEventListener('pagehide', event => {if (!event.persisted) void close();}, {signal: listeners.signal});
    return {ready, verifiedUser: () => verifiedUser,
        cellsIdentities: () => permissionsAvailable ? cellsIdentities(fetchAuthenticated, accountManagement, verifiedUser === 'admin') : undefined,
        editor: route.editor, startDeferredEvents, prepareWorkspaceEvents, prepareCatalogs, subscribeStatus: (listener: (state: ConnectionState) => void) => status.subscribe(listener),
        close};
}
export type ApplicationConnection = ReturnType<typeof connectApplication>;

function authenticatedSnapshots(readUser:()=>string|undefined, writeUser:()=>string|undefined):SnapshotCache {
    const key=(userId:string)=>`mindos.snapshot-cache.v${RPC_VERSION}:${userId}`;
    return new SnapshotCache({read:()=>{const user=readUser(); return user ? sessionStorage.getItem(key(user)) : null;},
        write:value=>{const user=writeUser(); if (user) sessionStorage.setItem(key(user),value);}});
}
export function authenticatedStartupFetch(pinUser:(id:string)=>void, hint?:string):typeof fetch {
    let userId:string|undefined;
    return async(input,init)=>{
        const headers=new Headers(init?.headers);
        const expected=userId??hint;
        if(expected)headers.set('X-NestOS-User',expected);
        const response=await globalThis.fetch(input,{...init,headers,redirect:'error'});
        if (response.ok) {
            const authenticated=response.headers.get('X-NestOS-Authenticated-User');
            const pinned = userId ?? expected;
            if (pinned && authenticated && authenticated !== pinned) {
                rememberAuthenticatedUser();
                throw Object.assign(new Error('Certificate user changed; reload this page'),{code:'STARTUP_USER_CHANGED'});
            }
            if (!userId) {
                userId=acceptAuthenticatedUser(authenticated);
                if (expected && userId !== expected) {
                    rememberAuthenticatedUser();
                    throw Object.assign(new Error('Certificate user changed; reload this page'),{code:'STARTUP_USER_CHANGED'});
                }
                rememberAuthenticatedUser(userId); pinUser(userId);
            }
        }
        if (!userId && hint && response.status === 403) rememberAuthenticatedUser();
        return response;
    };
}

function authenticatedFetch(identity: Promise<string>): typeof fetch {
    return async (input, init) => {
        const userId = await identity, headers = new Headers(init?.headers); headers.set('X-NestOS-User', userId);
        return globalThis.fetch(input, {...init, headers});
    };
}

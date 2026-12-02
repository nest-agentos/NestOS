import {HttpViewClient, ViewExpiredError, createSessionRecoveryClient, createNestosAppBusClient, overlayAppBusBackend} from '@nestos/app-transport/http';
import {t} from '@nestos/common';
import type {PreparedHttpBootstrap} from '@nestos/app-transport/http/startup';
import {withSessionRecovery} from './session-recovery';
import type {ConnectionStatus} from './connection-status';

const sessionRecoveryRequests = new Map<string, string>();
interface ViewDiagnostics {compatibility(error: unknown): void; updateFailure(error: unknown): void}
/** Adopt the original bootstrap identity and install live behavior after code arrives. */
export function adoptConnection(prepared: PreparedHttpBootstrap, fetcher: typeof fetch, status: ConnectionStatus, signal: AbortSignal, diagnostics: ViewDiagnostics, deferEvents = false) {
    const appBus = createNestosAppBusClient({
        fetcher,
        isVisible: () => !document.hidden,
    });
    const client = new HttpViewClient(prepared.options.clientId, prepared.url, fetcher,
        error => {
            if (!(error instanceof ViewExpiredError)) {status.publish('reconnecting'); return;}
            error.message = t('httpApp.viewRecovering');
            status.publish('expired');
        },
        error => {diagnostics.updateFailure(error); status.publish('view-error');},
        () => status.publish('connected'), error => diagnostics.compatibility(error), () => !document.hidden);
    for (const event of ['online', 'focus', 'nestos:http-retry', 'pageshow'])
        window.addEventListener(event, () => {client.retryConnection(); appBus.triggerProbe();}, {signal});
    document.addEventListener('visibilitychange', () => {if (!document.hidden) {client.retryConnection(); appBus.triggerProbe();}}, {signal});
    const ready = client.start({prepared,deferEvents}).then(root => {
        const overlaid = {...root, backend: overlayAppBusBackend(root.backend, appBus)};
        return withSessionRecovery(overlaid, createSessionRecoveryClient(fetcher), sessionRecoveryRequests);
    });
    return {
        ready,
        appBus,
        startEvents: () => client.startDeferredEvents(),
        prepareCatalogs: () => client.prepareCatalogs(),
        close: async () => { await Promise.allSettled([appBus.close(), client.close()]); },
    };
}

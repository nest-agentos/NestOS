import {HttpViewClient, ViewExpiredError, createSessionRecoveryClient, attachAppBus} from '@nestos/app-transport/http';
import {startupText} from '@nestos/common/startup';
import type {PreparedHttpBootstrap} from '@nestos/app-transport/http/startup';
import {withSessionRecovery} from './session-recovery';
import type {ConnectionStatus} from './connection-status';
import type {BrowserAppBus} from './browser-appbus';

const sessionRecoveryRequests = new Map<string, string>();
interface ViewDiagnostics {compatibility(error: unknown): void; updateFailure(error: unknown): void}
/** Adopt the original bootstrap identity and install live behavior after code arrives. */
export function adoptConnection(prepared: PreparedHttpBootstrap, fetcher: typeof fetch, {bus: appBus}: BrowserAppBus,
    status: ConnectionStatus, signal: AbortSignal, diagnostics: ViewDiagnostics, deferEvents = false, eventsOnDemand = false) {
    const client = new HttpViewClient(prepared.options.clientId, prepared.url, fetcher,
        error => {
            if (!(error instanceof ViewExpiredError)) {status.publish('reconnecting'); return;}
            error.message = startupText('httpApp.viewRecovering');
            status.publish('expired');
        },
        error => {diagnostics.updateFailure(error); status.publish('view-error');},
        () => status.publish('connected'), error => diagnostics.compatibility(error), () => !document.hidden);
    for (const event of ['online', 'focus', 'nestos:http-retry', 'pageshow'])
        window.addEventListener(event, () => client.retryConnection(), {signal});
    document.addEventListener('visibilitychange', () => {if (!document.hidden) client.retryConnection();}, {signal});
    const ready = client.start({prepared,deferEvents,eventsOnDemand}).then(root => {
        const overlaid = attachAppBus(root,appBus,'workbench');
        const recovered = withSessionRecovery(overlaid, createSessionRecoveryClient(fetcher), sessionRecoveryRequests);
        return {...recovered, applicationEventSource: overlaid.applicationEventSource};
    });
    return {
        ready,
        startEvents: () => client.startDeferredEvents(),
        prepareCatalogs: () => client.prepareCatalogs(),
        close: () => client.close(),
    };
}

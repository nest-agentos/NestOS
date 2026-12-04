import type {UserModuleGate} from '../storage/user-module-permissions';
import type {SshStore} from '../terminal/ssh-store';
import type {IncomingMessage, ServerResponse} from './message-types';
import type {ApplicationRuntime} from '@nestos/app-core';
import type {AuditPort} from '../logging/audit-log';
import type {OperationStore} from '@nestos/appbus/server';
import {ViewApi} from './view-api';
import {AppBusApi, isAppBusRoute} from './appbus-api';
import {isSessionRecoveryRequest, SessionRecoveryApi} from './session-recovery-api';
/** Business operations borrow the user runtime directly; views only own presentation. */
export class RuntimeApi {
    private readonly views: ViewApi;
    private readonly appBus: AppBusApi;
    private readonly recovery: SessionRecoveryApi;
    constructor(runtime: Promise<ApplicationRuntime>, audit?: AuditPort, ownsRuntime = true, configurationReadonly = false, terminalDirectory?: string, remoteStore?: SshStore, allowHostTerminals = !remoteStore, userId?: string, modules?: UserModuleGate, operationStore?: OperationStore) {
        this.views = new ViewApi(runtime, audit, ownsRuntime, configurationReadonly, terminalDirectory, remoteStore, allowHostTerminals, userId, modules);
        this.appBus = new AppBusApi(runtime, audit, configurationReadonly, userId ?? 'admin', operationStore);
        const service = runtime.then(value => value.sessionRecovery);
        void service.catch(() => {});
        this.recovery = new SessionRecoveryApi(service, audit);
    }
    handle(request: IncomingMessage, response: ServerResponse, authorize?: () => Promise<boolean>): Promise<void> {
        const pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
        if (isAppBusRoute(pathname)) return this.appBus.handle(request, response, authorize);
        return isSessionRecoveryRequest(request) ? this.recovery.handle(request, response) : this.views.handle(request, response, authorize);
    }
    endStreams(): void {this.appBus.endStreams(); this.views.endStreams();}
    async close(): Promise<void> {
        await Promise.allSettled([this.appBus.close(), this.views.close()]);
    }
}

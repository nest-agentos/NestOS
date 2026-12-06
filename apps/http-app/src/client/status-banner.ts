import {createModuleLogger, randomUUID, t} from '@nestos/common';
import { ConnectionRecovery } from './connection-recovery';
import type {ApplicationConnection, ConnectionState} from './application-connection';

type Status = 'disconnected' | 'reconnecting' | 'expired' | 'update' | 'release-update' | 'view-error';
const log = createModuleLogger('http-client');
const releaseVersion = /^\d{8}T\d{6}-[a-f0-9]{8}(?:-dirty)?$/;
interface StatusOptions {
    fetcher?: typeof fetch; reload?: () => void; recover?: () => Promise<void>; connection?: Pick<ApplicationConnection, 'subscribeStatus'>;
    deferExpired?: () => boolean; canRecoverUpdate?: () => boolean;
    release?: {changed: boolean};
}

/** Present transport recovery without discarding potentially unsaved input. */
export function installHttpStatus(options: StatusOptions = {}) {
    const status = new HttpStatusBanner(options);
    return Object.assign(() => status.dispose(), {reportRecoveryFailure: (error: unknown) => status.reportRecoveryFailure(error)});
}

class HttpStatusBanner {
    private readonly abort = new AbortController();
    private readonly banner = document.createElement('aside');
    private readonly text = document.createElement('span');
    private readonly action = document.createElement('button');
    private readonly recovery: ConnectionRecovery;
    private readonly uiVersion = document.querySelector<HTMLMetaElement>('meta[name="nestos-http-release"]')?.content;
    private readonly release: {changed: boolean};
    private readonly reload: () => void;
    private state?: Status;
    private recovering?: Promise<void>;
    private readonly recover?: () => Promise<void>;
    private approveContentReload?: () => void;
    private requiresDocumentReload = false;
    private readonly deferExpired?: () => boolean;
    private readonly canRecoverUpdate?: () => boolean;
    constructor(options: StatusOptions) {
        this.recover = options.recover;
        this.deferExpired = options.deferExpired;
        this.canRecoverUpdate = options.canRecoverUpdate;
        this.release = options.release ?? {changed: false};
        this.reload = options.reload ?? (() => location.reload());
        this.recovery = new ConnectionRecovery(signal => this.checkReadiness(options.fetcher ?? globalThis.fetch, signal),
            () => this.ready(), () => !document.hidden);
        this.banner.className = 'http-status'; this.banner.setAttribute('role', 'alert'); this.banner.hidden = true;
        this.action.type = 'button'; this.action.textContent = t('httpApp.reload');
        this.action.onclick = () => {
            if (this.state === 'reconnecting') window.dispatchEvent(new Event('nestos:http-retry'));
            else if ((this.state === 'expired' || this.state === 'disconnected' || this.state === 'view-error') && this.recover && !this.requiresDocumentReload) {
                this.approveContentReload?.(); this.restore();
            }
            else this.reload();
        };
        this.banner.append(this.text, this.action); document.body.append(this.banner);
        const signal = this.abort.signal;
        if (options.connection) signal.addEventListener('abort', options.connection.subscribeStatus(state => this.connectionChanged(state)), {once: true});
        else this.listenConnection(signal);
        if (!this.state && this.release.changed) this.showReleaseUpdate();
        window.addEventListener('vite:preloadError', () => {
            // Let the dynamic import reject with the original resource error.
            this.recovery.stop();
            this.show('update', t('httpApp.updated'), false);
        }, {signal});
        for (const event of ['online', 'focus']) window.addEventListener(event, () => this.recovery.retry(), {signal});
        document.addEventListener('visibilitychange', () => {if (!document.hidden) this.recovery.retry();}, {signal});
    }
    private listenConnection(signal: AbortSignal): void {
        window.addEventListener('nestos:http-disconnected', event => this.disconnected(event), {signal});
        window.addEventListener('nestos:http-reconnected', () => this.connectionChanged('connected'), {signal});
        window.addEventListener('nestos:http-view-error', () => this.connectionChanged('view-error'), {signal});
    }
    private connectionChanged(state: ConnectionState): void {
        if (state === 'view-error') this.viewUpdateFailed();
        else if (state !== 'connected') this.disconnected(new CustomEvent('nestos:http-disconnected', {detail: {state}}));
        else if (this.state === 'reconnecting') {
            this.banner.hidden = true; this.state = undefined;
            if (this.release.changed) this.showReleaseUpdate();
        }
    }
    private viewUpdateFailed(): void {
        if (this.state === 'update') return;
        const deferred = !!this.recover && this.deferExpired?.() === true;
        const automatic = !!this.recover && !deferred && this.canRecoverUpdate?.() !== false;
        this.show('view-error', t(this.recover ? 'httpApp.viewContentError' : 'httpApp.viewError'), automatic);
        if (!automatic && !deferred) this.banner.hidden = false;
    }
    private disconnected(event: Event): void {
        if (this.state === 'view-error' || this.state === 'update') return;
        const detail = (event as CustomEvent).detail?.state;
        const state = detail === 'expired' || detail === 'reconnecting' ? detail : 'disconnected';
        this.show(state, t(state === 'expired' ? 'httpApp.viewExpired' : state === 'reconnecting' ? 'httpApp.reconnecting' : 'httpApp.disconnected'),
            state !== 'reconnecting' && !(state === 'expired' && this.deferExpired?.()));
    }
    private ready(): void {
        if (this.state !== 'expired' && this.state !== 'disconnected' && (this.state !== 'view-error' || !this.recover)) return;
        if (this.recover) {this.restore(); return;}
        if (this.release.changed) {this.showReleaseUpdate(); return;}
        this.text.textContent = t('httpApp.viewExpiredReady');
        this.banner.hidden = false;
    }
    private showReleaseUpdate(): void {
        this.show('release-update', t('httpApp.releaseChanged'), false);
    }
    private async checkReadiness(fetcher: typeof fetch, signal: AbortSignal): Promise<boolean> {
        const started = performance.now();
        const response = await fetcher('/api/health', {cache: 'no-store', redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])});
        if (!response.ok) {await response.body?.cancel(); return false;}
        const {ready, version} = await response.json() as {ready?: boolean; version?: string};
        if (!ready || signal.aborted) return false;
        if (!this.release.changed && this.uiVersion && releaseVersion.test(this.uiVersion) && typeof version === 'string'
            && releaseVersion.test(version) && version !== this.uiVersion) {
            this.release.changed = true;
            log.info('HTTP release changed', {operation: 'http.view.recovery', operationId: randomUUID(),
                stage: 'release.check', result: 'reload-required', code: 'HTTP_UI_RELEASE_CHANGED',
                durationMs: Math.round(performance.now() - started), uiVersion: this.uiVersion, serverVersion: version});
        }
        return ready === true;
    }
    private restore(): void {
        if (this.recovering || this.abort.signal.aborted) return;
        this.banner.hidden = true; this.action.disabled = true;
        this.approveContentReload = undefined;
        const state = this.state;
        this.recovering = Promise.resolve().then(() => this.recover!()).catch(error => {
            if (!this.abort.signal.aborted && this.state === state) this.recoveryFailed(error);
        }).finally(() => {this.recovering = undefined; this.action.disabled = false;});
    }
    reportRecoveryFailure(error: unknown): void {
        if (this.abort.signal.aborted || this.state === 'update') return;
        this.state ??= 'expired';
        this.recoveryFailed(error);
    }
    private recoveryFailed(error: unknown): void {
        const failure = error as {code?: string; viewReason?: string; approveContentReload?: () => void};
        const code = failure?.code;
        const reason = error instanceof Error ? error.message : t('httpApp.recoveryUnsupported');
        const incompatible = code === 'RPC_METHOD_UNSUPPORTED' || failure?.viewReason === 'VIEW_PROTOCOL_MISMATCH'
            || code === 'ECAPABILITY' && /^(?:\[ECAPABILITY\] fs: )?Unsupported view protocol version$/.test(reason);
        const unsupported = code === 'RECOVERY_UNSUPPORTED_EDITOR' || code === 'RECOVERY_UNSUPPORTED_WORKSPACE';
        this.requiresDocumentReload = incompatible;
        this.approveContentReload = code === 'RECOVERY_SETTINGS_FORM' ? failure.approveContentReload : undefined;
        this.text.textContent = incompatible ? t('httpApp.clientUpdateRequired')
            : unsupported ? t('httpApp.recoveryContentUnsupported')
            : code === 'RECOVERY_SETTINGS_FORM' || code === 'RECOVERY_BUSY' || code === 'RECOVERY_NAVIGATION_CHANGED'
                ? reason : t('httpApp.autoRecoveryFailed', {reason});
        this.action.textContent = t(incompatible ? 'httpApp.reload'
            : this.approveContentReload ? 'httpApp.discardAndReloadContent' : 'httpApp.retryContent');
        this.banner.hidden = false;
    }
    private show(state: Status, message: string, recover = true): void {
        this.approveContentReload = undefined; this.requiresDocumentReload = false;
        this.state = state;
        this.banner.hidden = state === 'reconnecting' || (state === 'expired' || state === 'disconnected' || state === 'view-error') && !!this.recover;
        this.text.textContent = message;
        this.action.textContent = t(state === 'view-error' && this.recover ? 'httpApp.reloadContent'
            : state === 'reconnecting' || state === 'expired' && this.recover ? 'httpApp.retry' : 'httpApp.reload');
        if (recover) this.recovery.start();
    }
    dispose(): void { this.abort.abort(); this.recovery.stop(); this.banner.remove(); }
}

import {randomUUID, t} from '@nestos/common';

export interface RecoverableView<T> {
    captureRecovery(): T;
    suspendForRecovery(): void;
    destroy(): Promise<void>;
}
export interface PreparedRecovery<T, V> {
    open(state: T): Promise<V>;
    close(): Promise<void>;
}

/** A route may change while the replacement is loading. Close it and prepare the latest route once. */
export async function prepareRecoveryRoute<P extends {close(): Promise<void>}>(signal: AbortSignal,
    readRoute: () => string, prepare: () => Promise<P>): Promise<P> {
    const operationId = randomUUID(), started = performance.now();
    for (let attempt = 1; attempt <= 2; attempt++) {
        signal.throwIfAborted();
        const route = readRoute();
        let prepared: P | undefined;
        try {prepared = await prepare();}
        catch (error) {if (signal.aborted || readRoute() === route) throw error;}
        if (prepared && !signal.aborted && readRoute() === route) return prepared;
        await prepared?.close().catch(() => {});
        signal.throwIfAborted();
        console.info('http.view.recovery', {operationId, stage: 'prepare', outcome: 'superseded',
            code: 'RECOVERY_NAVIGATION_CHANGED', attempt, durationMs: Math.round(performance.now() - started)});
    }
    throw Object.assign(new Error(t('httpApp.recoveryNavigationChanged')), {code: 'RECOVERY_NAVIGATION_CHANGED'});
}

/** Keep the checkpoint in memory across failed reconstruction, without replaying writes. */
export class ViewRecovery<T, V extends RecoverableView<T>> {
    private checkpoint?: {state: T};
    private running?: Promise<void>;
    private closed = false;
    private released = false;
    private readonly abort = new AbortController();
    constructor(public current: V, private readonly open: (state: T) => Promise<V>,
        private readonly prepare?: (signal: AbortSignal) => Promise<PreparedRecovery<T, V>>) {}
    get recovering(): boolean {return this.running !== undefined;}
    recover(): Promise<void> {
        if (this.closed) return Promise.resolve();
        return this.running ??= this.run().finally(() => {this.running = undefined;});
    }
    private async run(): Promise<void> {
        const operationId = randomUUID(), started = performance.now();
        let stage = 'capture';
        let prepared: PreparedRecovery<T, V> | undefined;
        try {
            if (!this.checkpoint) {
                let state = this.current.captureRecovery();
                if (this.prepare) {
                    stage = 'prepare'; prepared = await this.prepare(this.abort.signal);
                    if (this.closed) return;
                    stage = 'capture'; state = this.current.captureRecovery();
                }
                this.checkpoint = {state};
            }
            stage = 'release';
            await this.releaseCurrent();
            if (this.closed) return;
            stage = 'open';
            const opened = prepared?.open(this.checkpoint.state) ?? this.open(this.checkpoint.state);
            const next = await opened;
            prepared = undefined;
            if (this.closed) {next.suspendForRecovery(); await next.destroy(); return;}
            this.current = next; this.checkpoint = undefined; this.released = false;
            console.info('http.view.recovery', {operationId, stage: 'complete', outcome: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const detail = error as {code?: unknown; viewReason?: unknown};
            const code = detail?.viewReason ?? detail?.code;
            const outcome = code === 'RECOVERY_NAVIGATION_CHANGED' ? 'superseded'
                : code === 'RECOVERY_SETTINGS_FORM' || code === 'RECOVERY_BUSY' ? 'blocked' : 'failure';
            console.warn('http.view.recovery', {operationId, stage, outcome,
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'RECOVERY_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        } finally {
            await prepared?.close().catch(() => {});
        }
    }
    private async releaseCurrent(): Promise<void> {
        if (this.released) return;
        this.current.suspendForRecovery();
        await this.current.destroy();
        this.released = true;
    }
    async close(): Promise<void> {
        this.closed = true; this.abort.abort();
        await this.running?.catch(() => {});
        if (!this.released) await this.current.destroy(); this.checkpoint = undefined;
    }
}

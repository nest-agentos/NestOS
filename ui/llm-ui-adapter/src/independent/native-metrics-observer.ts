import type {ConversationControls, ConversationSnapshot} from '../contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';

const log = createModuleLogger('native-metrics');
/** Refresh at session/turn boundaries, never on token deltas or an independent timer. */
export class NativeMetricsObserver {
    private state?: ConversationSnapshot;
    private key?: string;
    private completed?: string;
    private busy = false;
    private pending?: Promise<void>;
    private manual?: Promise<void>;
    private active = true;
    private closed = false;
    constructor(private readonly controls: ConversationControls, private readonly changed: (state: ConversationSnapshot) => void, private prepared = false) {}
    observe(state: ConversationSnapshot): void {
        this.state = state;
        this.key = state.supportsMetrics && state.sessionId && this.controls.refreshMetrics
            ? JSON.stringify([state.sessionId, state.observation?.activeTurnId ?? null, state.observation?.lastResult ?? null]) : undefined;
        if (this.prepared) {this.prepared = false; this.completed = this.key;}
        this.schedule();
    }
    private schedule(): void {
        if (this.closed || !this.active || this.busy || this.manual || !this.key || this.key === this.completed) return;
        this.pending = this.read(this.key, this.state!.sessionId!, false);
    }
    refresh(): Promise<void> {
        if (this.closed || !this.active || !this.key) return Promise.resolve();
        if (this.manual) return this.manual;
        const sessionId = this.state!.sessionId!;
        this.manual = Promise.resolve(this.pending).then(async () => {
            if (!this.closed && this.active && this.key && this.state?.sessionId === sessionId)
                await this.read(this.key, sessionId, true);
        }).finally(() => {this.manual = undefined; this.schedule();});
        return this.manual;
    }
    private async read(key: string, sessionId: string, fresh: boolean): Promise<void> {
        this.busy = true; this.completed = key;
        const operationId = randomUUID(), started = Date.now();
        try {
            const state = await (fresh ? this.controls.refreshMetrics!({fresh: true}) : this.controls.refreshMetrics!());
            if (!this.closed && this.active && state.sessionId === sessionId && this.state?.sessionId === sessionId) {
                if(this.key===key)this.completed=key;
                this.changed(state);
            }
        } catch (error) {
            const raw = (error as {code?: string})?.code;
            const code = raw && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'HARNESS_METRICS_UNAVAILABLE';
            try {log.warn('chat.native.metrics', {operationId, stage: 'refresh', result: 'failure', code, durationMs: Date.now() - started});} catch { /* Diagnostics are observational. */ }
            if (!this.closed && this.active && this.state?.sessionId === sessionId) this.changed({...this.state, metricsError: {code}});
        } finally {this.busy = false; this.pending = undefined; this.schedule();}
    }
    setActive(value: boolean): void {this.active = value; if (!value) this.completed = undefined; else this.schedule();}
    dispose(): void {this.closed = true;}
}

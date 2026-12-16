import type {ConversationControls, ConversationSnapshot} from '../contracts';
import {createModuleLogger, randomUUID} from '@nestos/common';

const log = createModuleLogger('native-metrics');

/** Metrics are secondary reads. The menu and composer share a single in-flight read. */
export class NativeMetricsObserver {
    private state?: ConversationSnapshot;
    private pending?: Promise<ConversationSnapshot>;
    private active = true;
    private closed = false;

    constructor(private readonly controls: ConversationControls, private readonly changed: (state: ConversationSnapshot) => void) {}

    observe(state: ConversationSnapshot): void {this.state = state;}

    async refresh(fresh = true): Promise<ConversationSnapshot> {
        const state = this.state ?? this.controls.snapshot?.();
        if (!state) throw Object.assign(new Error('Conversation snapshot unavailable'), {code: 'NATIVE_SNAPSHOT_UNAVAILABLE'});
        if (this.closed || !this.active || !state.sessionId || !state.supportsMetrics || !this.controls.refreshMetrics) return state;
        if (this.pending) return this.pending;
        if (!fresh && state.metrics && !state.metricsError) return state;
        const pending = this.read(state, fresh).finally(() => {if (this.pending === pending) this.pending = undefined;});
        this.pending = pending;
        return pending;
    }

    private async read(state: ConversationSnapshot, fresh: boolean): Promise<ConversationSnapshot> {
        const operationId = randomUUID(), started = Date.now();
        let result: ConversationSnapshot;
        try {
            result = await (fresh ? this.controls.refreshMetrics!({fresh: true}) : this.controls.refreshMetrics!());
        } catch (error) {
            const raw = (error as {code?: unknown})?.code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'HARNESS_METRICS_UNAVAILABLE';
            try {log.warn('chat.native.metrics', {operationId, stage: 'refresh', result: 'failure', code, durationMs: Date.now() - started});}
            catch { /* Diagnostics are observational. */ }
            result = {...state, metricsError: {code}};
        }
        if (!this.closed && this.active && this.state?.sessionId === result.sessionId) this.changed(result);
        const latest = this.state;
        return latest && latest.sessionId === result.sessionId ? {...latest, metrics: result.metrics, metricsError: result.metricsError,
            usage: result.usage, usageUnavailable: result.usageUnavailable, usageEstimate: result.usageEstimate} : result;
    }

    setActive(value: boolean): void {this.active = value;}
    dispose(): void {this.closed = true;}
}

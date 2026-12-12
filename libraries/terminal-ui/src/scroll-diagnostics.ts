import type {InputBatch, WheelStep} from './input-batch';

export interface ScrollDiagnostic {
    operation: 'terminal.scroll';
    operationId: string;
    result: 'failure';
    stage: string;
    code: string;
    durationMs: number;
    scroll: {
        gestures: number; steps: number; dropped: number; batches: number; maxBatch: number;
        queueMs: number; rpcMs: number; frameMs: number;
    };
}

type Metrics = ScrollDiagnostic['scroll'];

function metrics(): Metrics {
    return {gestures: 0, steps: 0, dropped: 0, batches: 0, maxBatch: 0, queueMs: 0, rpcMs: 0, frameMs: 0};
}

function slowest(m: Metrics) {
    const durationMs = Math.max(m.queueMs, m.rpcMs, m.frameMs);
    const stage = durationMs === m.rpcMs ? 'rpc' : durationMs === m.queueMs ? 'queue' : 'frame';
    return {stage, durationMs, code: 'TERMINAL_SCROLL_' + stage.toUpperCase() + '_SLOW'};
}

function issue(scroll: Metrics, failed: boolean) {
    if (failed) return {stage: 'send', durationMs: scroll.rpcMs, code: 'TERMINAL_SCROLL_SEND_FAILED'};
    const peak = slowest(scroll);
    if (peak.durationMs >= 300) return peak;
    if (scroll.gestures >= 3 && scroll.dropped >= 8 && scroll.dropped * 2 >= scroll.steps) {
        return {stage: 'queue', durationMs: scroll.queueMs, code: 'TERMINAL_SCROLL_BACKLOG'};
    }
}

/** One summary per burst. Only slow or failed bursts can reach the optional host reporter. */
export class ScrollDiagnostics {
    wheel?: WheelStep;
    private current?: Metrics;
    private lastGesture?: number;
    private frameStart?: number;
    private timer?: ReturnType<typeof setTimeout>;
    private lastReport = -Infinity;

    constructor(private readonly newId?: () => string,
        private readonly report?: (diagnostic: ScrollDiagnostic) => void | Promise<void>) {}

    readonly dispatch = (gesture: number, steps: number, emit: () => void): void => {
        this.wheel = {gesture, direction: Math.sign(steps)};
        try { emit(); } finally { this.wheel = undefined; }
    };

    record(gesture: number, dropped: number): void {
        if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
        const m = this.current ??= metrics();
        if (gesture !== this.lastGesture) m.gestures++;
        this.lastGesture = gesture;
        m.steps++;
        m.dropped += dropped;
    }

    begin(batch: InputBatch): ((failed?: boolean) => void) | undefined {
        const m = this.current;
        if (!m || !batch.steps) return;
        clearTimeout(this.timer);
        const start = performance.now();
        this.frameStart ??= start;
        m.queueMs = Math.max(m.queueMs, Math.round(start - batch.queuedAt));
        m.maxBatch = Math.max(m.maxBatch, batch.steps);
        m.batches++;
        return failed => {
            if (m !== this.current) return;
            m.rpcMs = Math.max(m.rpcMs, Math.round(performance.now() - start));
            if (failed) this.flush(true);
            else this.timer = setTimeout(() => this.flush(false), 800);
        };
    }

    readonly rendered = (): void => {
        if (!this.current || this.frameStart === undefined) return;
        this.current.frameMs = Math.max(this.current.frameMs, Math.round(performance.now() - this.frameStart));
        this.frameStart = undefined;
    };

    reset(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.current = undefined;
        this.lastGesture = this.frameStart = undefined;
    }

    private flush(failed: boolean): void {
        const scroll = this.current;
        this.reset();
        if (!scroll) return;
        const operationId = this.newId?.();
        const detail = issue(scroll, failed);
        if (!detail) {
            const durationMs = slowest(scroll).durationMs;
            console.debug('terminal.scroll', {operationId, stage: 'summary', result: 'success', durationMs, scroll});
            return;
        }
        console.warn('terminal.scroll', {operationId, result: 'failure', ...detail, scroll});
        if (!operationId || !this.report || performance.now() - this.lastReport < 15000) return;
        this.lastReport = performance.now();
        const value: ScrollDiagnostic = {operation: 'terminal.scroll', operationId, result: 'failure', ...detail, scroll};
        void Promise.resolve().then(() => this.report?.(value)).catch(() => {});
    }
}

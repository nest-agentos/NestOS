import type {InputBatch, WheelStep} from './input-batch';

export interface ScrollDiagnostic {
    operation: 'terminal.scroll';
    operationId: string;
    result: 'failure';
    stage: string;
    code: string;
    durationMs: number;
    scroll: Metrics;
}

function metrics() {
    return {gestures: 0, steps: 0, dropped: 0, batches: 0, maxBatch: 0, queueMs: 0, rpcMs: 0, frameMs: 0,
        starts: 0, moves: 0, vertical: 0, cancelled: 0, forwarded: 0, untracked: 0, local: 0, pointerMoves: 0,
        eventMs: 0, historyMs: 0, frames: 0, outputs: 0, truncated: 0, bottom: 0, pending: 0, received: 0, detached: 0};
}
type Metrics = ReturnType<typeof metrics>;

function slowest(m: Metrics) {
    const times = {rpc: m.rpcMs, queue: m.queueMs, frame: m.frameMs, event: m.eventMs, history: m.historyMs};
    const [stage, durationMs] = Object.entries(times).reduce((a, b) => a[1] >= b[1] ? a : b);
    return {stage, durationMs, code: 'TERMINAL_SCROLL_' + stage.toUpperCase() + '_SLOW'};
}

function issue(m: Metrics, failed: boolean) {
    if (failed) return {stage: 'send', durationMs: m.rpcMs, code: 'TERMINAL_SCROLL_SEND_FAILED'};
    const peak = slowest(m);
    if (peak.durationMs >= 300) return peak;
    if (m.pointerMoves && !m.vertical) return {stage: 'touch', durationMs: m.eventMs, code: 'TERMINAL_SCROLL_TOUCH_LOST'};
    if (m.forwarded > m.steps) return {stage: 'wheel', durationMs: m.eventMs, code: 'TERMINAL_SCROLL_WHEEL_MISSING'};
    if (m.truncated) return {stage: 'output', durationMs: m.frameMs, code: 'TERMINAL_SCROLL_OUTPUT_TRUNCATED'};
    if (m.gestures >= 3 && m.dropped >= 8 && m.dropped * 2 >= m.steps) {
        return {stage: 'queue', durationMs: m.queueMs, code: 'TERMINAL_SCROLL_BACKLOG'};
    }
}

/** One summary per burst, including gestures that never reached xterm or the input port. */
export class ScrollDiagnostics {
    wheel?: WheelStep;
    private current?: Metrics;
    private lastGesture?: number;
    private frameStart?: number;
    private queueStart?: number;
    private rpcStart?: number;
    private historyStart?: number;
    private timer?: ReturnType<typeof setTimeout>;
    private deadline = 0;
    private lastReport = -Infinity;

    constructor(private readonly newId?: () => string,
        private readonly report?: (diagnostic: ScrollDiagnostic) => void | Promise<void>) {}

    private activity(): Metrics {
        this.deadline = performance.now() + 800;
        this.timer ??= setTimeout(this.summarize, 800);
        return this.current ??= metrics();
    }

    private readonly summarize = (): void => {
        const delay = Math.ceil(this.deadline - performance.now());
        if (delay > 0) this.timer = setTimeout(this.summarize, delay);
        else this.flush(false);
    };

    touch(kind: 'starts' | 'moves' | 'cancelled', time: number, detached = false): void {
        const m = this.activity();
        m[kind]++;
        if (detached) m.detached++;
        const lag = performance.now() - time;
        if (lag >= 0 && lag <= 86400000) m.eventMs = Math.max(m.eventMs, Math.round(lag));
    }

    count(kind: 'vertical' | 'local' | 'pointerMoves' | 'bottom' | 'untracked'): void {
        this.activity()[kind]++;
    }

    output(truncated = false): void {
        if (!this.current) return;
        this.current.outputs++;
        if (truncated) this.current.truncated++;
    }

    history(): (() => void) | undefined {
        const m = this.current;
        if (!m) return;
        const start = this.historyStart = performance.now();
        return () => {
            if (m !== this.current) return;
            m.historyMs = Math.max(m.historyMs, Math.round(performance.now() - start));
            this.historyStart = undefined;
        };
    }

    dispatch(gesture: number, steps: number, emit: () => void): void {
        const wheel: WheelStep = {gesture, direction: Math.sign(steps), limit: Math.abs(steps)};
        this.activity().forwarded += Math.abs(steps);
        this.wheel = wheel;
        try { emit(); } finally { this.wheel = undefined; }
    }

    record(gesture: number, dropped: number): void {
        const m = this.activity();
        if (gesture !== this.lastGesture) m.gestures++;
        this.lastGesture = gesture;
        this.queueStart ??= performance.now();
        m.steps++;
        m.dropped += dropped;
    }

    begin(batch: InputBatch): ((failed?: boolean) => void) | undefined {
        const m = this.current;
        if (!m || !batch.steps) return;
        this.activity();
        const start = this.rpcStart = performance.now();
        this.queueStart = undefined;
        this.frameStart ??= start;
        m.queueMs = Math.max(m.queueMs, Math.round(start - batch.queuedAt));
        m.maxBatch = Math.max(m.maxBatch, batch.steps);
        m.batches++;
        return failed => {
            if (m !== this.current) return;
            this.rpcStart = undefined;
            m.rpcMs = Math.max(m.rpcMs, Math.round(performance.now() - start));
            if (failed) this.flush(true);
            else this.activity().received++;
        };
    }

    readonly rendered = (): void => {
        if (!this.current) return;
        this.current.frames++;
        if (this.frameStart === undefined) return;
        this.current.frameMs = Math.max(this.current.frameMs, Math.round(performance.now() - this.frameStart));
        this.frameStart = undefined;
    };

    reset(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.current = undefined;
        this.lastGesture = this.frameStart = this.queueStart = this.rpcStart = this.historyStart = undefined;
    }

    private flush(failed: boolean): void {
        const scroll = this.current;
        if (!scroll) return;
        const now = performance.now();
        const elapsed = (start?: number) => start === undefined ? 0 : Math.round(now - start);
        scroll.pending = Number(this.queueStart !== undefined) + Number(this.rpcStart !== undefined) + Number(this.historyStart !== undefined);
        scroll.queueMs = Math.max(scroll.queueMs, elapsed(this.queueStart));
        scroll.rpcMs = Math.max(scroll.rpcMs, elapsed(this.rpcStart));
        scroll.historyMs = Math.max(scroll.historyMs, elapsed(this.historyStart));
        this.reset();
        if (!scroll.vertical && !scroll.steps && !scroll.pointerMoves && !scroll.forwarded) return;
        const operationId = this.newId?.();
        const detail = issue(scroll, failed);
        if (!detail) {
            const durationMs = slowest(scroll).durationMs;
            console.debug('terminal.scroll', {operationId, stage: 'summary', result: 'success', durationMs, scroll});
            return;
        }
        console.warn('terminal.scroll', {operationId, result: 'failure', ...detail, scroll});
        if (!operationId || !this.report || now - this.lastReport < 15000) return;
        this.lastReport = now;
        const value: ScrollDiagnostic = {operation: 'terminal.scroll', operationId, result: 'failure', ...detail, scroll};
        void Promise.resolve().then(() => this.report?.(value)).catch(() => {});
    }
}

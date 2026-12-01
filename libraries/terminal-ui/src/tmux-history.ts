// Each scroll may also wake a separate PTY output read.
const SCROLL_INTERVAL_MS = 110;

/** Send the first update immediately, then coalesce deltas while waiting for the host or the next update interval. */
export class TmuxHistory {
    private pending?: number;
    private inFlight?: Promise<void>;
    private timer?: ReturnType<typeof setTimeout>;
    private destroyed = false;
    private lastSent = -Infinity;

    constructor(private readonly send: (lines: number) => Promise<void>, private readonly error: (error: unknown) => void) {}

    scroll(lines: number): void {
        if (this.destroyed) return;
        if (!lines) {
            this.pending = 0;
            clearTimeout(this.timer); this.timer = undefined;
            this.flush();
        } else {
            const total = Math.max(-64, Math.min(64, (this.pending ?? 0) + lines));
            if (this.pending === 0) return;
            this.pending = total || undefined;
            this.schedule();
        }
    }

    private schedule(): void {
        if (this.timer || this.inFlight || this.pending === undefined || this.destroyed) return;
        const delay = SCROLL_INTERVAL_MS - (performance.now() - this.lastSent);
        if (delay <= 0 || this.pending === 0) this.flush();
        else this.timer = setTimeout(() => {this.timer = undefined; this.flush();}, delay);
    }

    private flush(): void {
        const lines = this.pending;
        if (this.inFlight || lines === undefined || this.destroyed) return;
        this.pending = undefined;
        this.lastSent = performance.now();
        this.inFlight = this.send(lines).catch(error => {if (!this.destroyed) this.error(error);})
            .finally(() => {this.inFlight = undefined; this.schedule();});
    }

    async clearPending(): Promise<void> {
        clearTimeout(this.timer); this.timer = undefined;
        this.pending = undefined;
        await this.inFlight;
    }

    async settle(): Promise<void> {
        while (!this.destroyed && (this.pending !== undefined || this.inFlight)) {
            clearTimeout(this.timer); this.timer = undefined;
            this.flush();
            await this.inFlight;
        }
    }

    destroy(): void {this.destroyed = true; void this.clearPending();}
}

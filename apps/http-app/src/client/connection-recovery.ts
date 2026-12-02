import {computeEqualJitterDelayMs} from '@nestos/appbus/client';

/** Probe only after a disconnect; never replay application calls. */
export class ConnectionRecovery {
    private readonly abort = new AbortController();
    private running = false;
    private completed = false;
    private wake?: () => void;
    constructor(private readonly check: (signal: AbortSignal) => Promise<boolean>, private readonly ready: () => void,
        private readonly canProbe: () => boolean = () => true) {}
    start(): void {
        if (this.running || this.completed || this.abort.signal.aborted) return;
        this.running = true;
        void this.run().finally(() => { this.running = false; }).catch(() => {});
    }
    retry(): void { if (this.running && this.canProbe()) this.wake?.(); }
    stop(): void { this.abort.abort(); this.wake?.(); }
    private async run(): Promise<void> {
        for (let attempt = 0; !this.abort.signal.aborted; attempt++) {
            while (!this.canProbe() && !this.abort.signal.aborted) await this.pause();
            if (this.abort.signal.aborted) return;
            let ready = false;
            try { ready = await this.check(this.abort.signal); } catch { /* Retry readiness, never the failed command. */ }
            if (this.abort.signal.aborted) return;
            if (!this.canProbe()) continue;
            if (ready) { this.completed = true; this.ready(); return; }
            const delay = computeEqualJitterDelayMs({attempt, baseMs: 1000, maxMs: 15000});
            await this.pause(delay);
        }
    }
    private pause(delay?: number): Promise<void> {
        return new Promise(resolve => {
            const done = () => {
                clearTimeout(timer); this.abort.signal.removeEventListener('abort', done); this.wake = undefined; resolve();
            };
            const timer = delay === undefined ? undefined : setTimeout(done, delay); this.wake = done;
            this.abort.signal.addEventListener('abort', done, { once: true });
        });
    }
}

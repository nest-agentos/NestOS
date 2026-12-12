/** Continue the live gesture locally. The browser owns subsequent history gestures. */
export class TouchMomentum {
    private frame?: number;
    private last = 0;
    private velocity = 0;
    private pending = 0;
    private remaining = 0;
    private flick?: number;

    constructor(private readonly output: HTMLElement) {}

    get visible(): boolean { return !this.output.hidden; }

    start(): void {
        this.stop();
        this.last = performance.now();
    }

    move(distance: number): void {
        const now = performance.now();
        const speed = distance / Math.max(8, now - this.last);
        this.last = now;
        this.velocity = Math.max(-3, Math.min(3, speed * 0.65 + this.velocity * 0.35));
        if (this.visible) {
            this.pending += distance;
            this.schedule();
        }
    }

    release(flick = 0): void {
        if (performance.now() - this.last > 90 || reducedMotion()) return;
        this.flick = flick;
        this.resume();
    }

    resume(): void {
        if (!this.visible || this.flick === undefined) return;
        const height = this.output.clientHeight;
        const inertia = Math.abs(this.velocity) >= 0.15 ? this.velocity * 240 : 0;
        this.remaining = this.flick ? this.flick * Math.max(height * 0.8, Math.abs(inertia)) : inertia;
        this.velocity = 0;
        this.flick = undefined;
        this.last = performance.now();
        if (this.remaining) this.schedule();
    }

    private schedule(): void {
        this.frame ??= requestAnimationFrame(this.advance);
    }

    private readonly advance = (now: number): void => {
        this.frame = undefined;
        const elapsed = Math.min(48, Math.max(1, now - this.last));
        const step = this.remaining * (1 - Math.exp(-elapsed / 210));
        if (this.remaining) this.last = now;
        this.remaining -= step;
        const top = this.output.scrollTop;
        this.output.scrollTop = top + this.pending + step;
        this.pending = 0;
        if (this.output.scrollTop !== top && Math.abs(this.remaining) > 3) this.schedule();
    };

    stop(): void {
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = undefined;
        this.pending = this.remaining = this.velocity = 0;
        this.flick = undefined;
    }
}

export function reducedMotion(): boolean {
    return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/** Continue only the gesture that started on the live pane. Later gestures scroll natively. */
export class TouchMomentum {
    private frame?: number;
    private last = 0;
    private velocity = 0;
    private released = false;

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
    }

    release(): void {
        if (performance.now() - this.last > 90 || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
        this.released = true;
        this.resume();
    }

    resume(): void {
        if (!this.released || this.output.hidden || this.frame !== undefined || Math.abs(this.velocity) < 0.15) return;
        this.last = performance.now();
        this.frame = requestAnimationFrame(this.advance);
    }

    private readonly advance = (now: number): void => {
        this.frame = undefined;
        const elapsed = Math.min(48, Math.max(1, now - this.last));
        this.last = now;
        const top = this.output.scrollTop;
        this.output.scrollTop += this.velocity * elapsed;
        this.velocity *= Math.exp(-elapsed / 240);
        if (this.output.scrollTop !== top && Math.abs(this.velocity) > 0.05)
            this.frame = requestAnimationFrame(this.advance);
    };

    stop(): void {
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = undefined;
        this.velocity = 0;
        this.released = false;
    }
}

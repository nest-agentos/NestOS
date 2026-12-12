import {TOUCH_WHEEL_LIMIT} from './input-batch';
import {reducedMotion} from './touch-momentum';

/** Decide between a single page gesture and direct scrolling before sending the first wheel report. */
export class TouchWheel {
    private timer?: ReturnType<typeof setTimeout>;
    private pending = 0;
    private pageDirection = 0;
    private direct = reducedMotion();

    constructor(private readonly rows: number, private readonly height: number,
        private readonly emit: (steps: number) => void) {}

    move(lines: number, distance: number, elapsed: number): void {
        if (this.pageDirection === Math.sign(lines)) return;
        const reversed = this.pageDirection || this.pending * lines < 0;
        if (reversed) this.cancel();
        this.pending += lines;
        if (this.direct || reversed || elapsed > 350 || (elapsed >= 80 && distance < elapsed * 0.65)) {
            return this.flush();
        }
        clearTimeout(this.timer);
        if (distance >= Math.max(160, this.height * 0.25)) {
            this.pageDirection = Math.sign(lines);
            this.pending = 0;
            this.emit(this.pageDirection * Math.min(64, Math.round(this.rows * 0.8)));
            return;
        }
        // A pause turns the remainder of this gesture into fine scrolling.
        this.timer = setTimeout(() => this.flush(), 80);
    }

    flush(): void {
        if (!this.pending) return;
        const steps = Math.sign(this.pending) * Math.min(TOUCH_WHEEL_LIMIT, Math.abs(this.pending));
        this.cancel();
        this.emit(steps);
    }

    cancel(): void {
        clearTimeout(this.timer);
        this.pending = this.pageDirection = 0;
        this.direct = true;
    }
}

export const TOUCH_WHEEL_LIMIT = 8;
export type WheelStep = {direction: number; gesture: number; limit?: number};

/** Reduce only the unsent tail of a touch drag. Other input is an ordering boundary. */
export class InputBatch {
    data = '';
    steps = 0;
    queuedAt = 0;
    private tail?: {start: number; count: number; direction: number; gesture: number; limit: number};

    append(data: string, wheel?: WheelStep): number {
        if (!wheel) {
            this.tail = undefined;
            this.data += data;
            return 0;
        }
        const {gesture, direction} = wheel;
        const limit = Math.max(TOUCH_WHEEL_LIMIT, Math.min(64, wheel.limit ?? 0));
        const dropped = this.tail && (this.tail.direction !== direction || this.tail.gesture !== gesture)
            ? this.discardTail() : 0;
        this.tail ??= {start: this.data.length, count: 0, direction, gesture, limit};
        if (this.tail.count >= this.tail.limit) return 1;
        if (!this.steps) this.queuedAt = performance.now();
        this.steps++;
        this.tail.count++;
        this.data += data;
        return dropped;
    }

    discardTail(): number {
        if (!this.tail) return 0;
        const {count, start} = this.tail;
        this.steps -= count;
        this.data = this.data.slice(0, start);
        this.tail = undefined;
        return count;
    }
}

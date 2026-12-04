import type { Call, Reply, WireValue } from '@nestos/app-transport/rpc';
import type {ApplicationViewEvent} from '@nestos/app-contracts/services';

interface NotificationStream {
    destroyed: boolean;
    write(frame: string): unknown;
    end(code?: 'VIEW_NOTIFICATION_QUEUE_LIMIT' | 'VIEW_NOTIFICATION_REFRESH_FAILED'): unknown;
}

/** Preserve event order while computing and transmitting one view update per short batch. */
export class ViewNotifications {
    private calls: Call[] = [];
    private viewEvents: ApplicationViewEvent[] = [];
    private timer?: ReturnType<typeof setTimeout>;
    private closed = false;
    private running = false;
    private dirty = false;
    private inFlight = 0;
    private queuedBytes = 0;
    private inFlightBytes = 0;
    private lastBatchLarge = false;
    constructor(private readonly stream: () => NotificationStream | undefined, private readonly refresh: () => Promise<Reply['updates']>,
        private readonly report: (error: unknown) => void, private readonly delay = 16, private readonly stage?: (data: string, fallback?: object) => string) {}
    enqueue(call?: Call): Promise<Reply> {
        const stream = this.stream();
        if (this.closed || !stream || stream.destroyed) return Promise.resolve({ value: null });
        const bytes = call ? Buffer.byteLength(JSON.stringify(call)) : 0;
        if ((call && this.calls.length + this.viewEvents.length + this.inFlight >= 256) || this.queuedBytes + this.inFlightBytes + bytes > 1024 * 1024) {
            stream.end('VIEW_NOTIFICATION_QUEUE_LIMIT'); this.close(); return Promise.resolve({ value: null });
        }
        if (call) { this.calls.push(call); this.queuedBytes += bytes; }
        this.dirty = true; this.schedule();
        return Promise.resolve({ value: null });
    }
    enqueueView(event: ApplicationViewEvent): void {
        if (this.closed) return;
        this.viewEvents.push(event); this.queuedBytes += Buffer.byteLength(JSON.stringify(event));
        if (this.calls.length + this.viewEvents.length + this.inFlight > 256 || this.queuedBytes + this.inFlightBytes > 1024 * 1024) {
            this.stream()?.end('VIEW_NOTIFICATION_QUEUE_LIMIT'); this.close(); return;
        }
        void this.enqueue();
    }
    private schedule(): void {
        if (this.closed || this.running || this.timer || !this.dirty) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.flush().catch(error => {
                this.close(); this.stream()?.end('VIEW_NOTIFICATION_REFRESH_FAILED'); this.report(error);
            });
        }, this.lastBatchLarge ? Math.max(this.delay, 64) : this.delay);
    }
    private async flush(): Promise<void> {
        const stream = this.stream(); if (this.closed || !stream || stream.destroyed) return;
        const calls = this.calls.splice(0), viewEvents = this.viewEvents.splice(0);
        this.inFlight = calls.length + viewEvents.length; this.running = true; this.dirty = false;
        this.inFlightBytes = this.queuedBytes; this.queuedBytes = 0;
        try {
            const updates = await this.refresh();
            if (this.closed || stream.destroyed) return;
            if (calls.length || viewEvents.length || updates?.length) {
                const ordered = {calls, ...(viewEvents.length ? {viewEvents} : {})};
                const data = JSON.stringify({...ordered, updates});
                this.lastBatchLarge = Buffer.byteLength(data) > 64 * 1024;
                const fallback = this.lastBatchLarge ? recoverableUpdate(updates, ordered) : undefined;
                stream.write(`data: ${this.stage?.(data, fallback) ?? data}\n\n`);
            }
        } finally { this.inFlight = 0; this.inFlightBytes = 0; this.running = false; this.schedule(); }
    }
    close(): void { this.closed = true; this.dirty = false; if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.calls.length = 0; this.viewEvents.length = 0; this.queuedBytes = 0; }
}

function recoverableUpdate(updates: WireValue[] = [], ordered: {calls: Call[]; viewEvents?: ApplicationViewEvent[]}): object | undefined {
    const targets = new Set<string>();
    for (const update of updates) {
        if (!update || typeof update !== 'object' || Array.isArray(update)) return;
        const descriptor = update.$patch ?? update.$capability;
        const id = typeof update.$retired === 'string' ? update.$retired
            : descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor) ? descriptor.id : undefined;
        if (typeof id !== 'string') return;
        targets.add(id);
    }
    if (!targets.size || targets.size > 64 || Buffer.byteLength(JSON.stringify(ordered)) > 16 * 1024) return;
    return {...ordered, targets: [...targets]};
}

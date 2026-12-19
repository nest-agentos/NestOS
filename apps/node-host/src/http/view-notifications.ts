import type { Call, Reply, WireValue } from '@nestos/app-transport/rpc';
import type {ApplicationViewEvent} from '@nestos/app-contracts/services';

interface NotificationStream {
    destroyed: boolean;
    write(frame: string): unknown;
    end(code?: 'VIEW_NOTIFICATION_QUEUE_LIMIT' | 'VIEW_NOTIFICATION_REFRESH_FAILED', frameBytes?: number, queue?: {queueBytes: number; queueCount: number}): unknown;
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
        private readonly report: (error: unknown) => void, private readonly delay = 16, private readonly stage?: (data: string, fallback?: object, detail?: Record<string, unknown>) => string) {}
    private overflow(bytes: number): boolean {
        const queueCount = this.calls.length + this.viewEvents.length + this.inFlight + 1;
        const queueBytes = this.queuedBytes + this.inFlightBytes + bytes;
        if (queueCount <= 256 && queueBytes <= 1024 * 1024) return false;
        this.stream()?.end('VIEW_NOTIFICATION_QUEUE_LIMIT', undefined, {queueCount, queueBytes});
        this.close();
        return true;
    }
    enqueue(call?: Call): Promise<Reply> {
        const stream = this.stream();
        if (this.closed || !stream || stream.destroyed) return Promise.resolve({ value: null });
        const bytes = call ? Buffer.byteLength(JSON.stringify(call)) : 0;
        if (call && this.overflow(bytes)) return Promise.resolve({value: null});
        if (call) { this.calls.push(call); this.queuedBytes += bytes; }
        this.dirty = true; this.schedule();
        return Promise.resolve({ value: null });
    }
    enqueueView(event: ApplicationViewEvent): void {
        if (this.closed) return;
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (this.overflow(bytes)) return;
        this.viewEvents.push(event); this.queuedBytes += bytes;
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
                const detail = this.lastBatchLarge ? summarizeLargeBatch(calls, viewEvents, updates) : undefined;
                stream.write(`data: ${this.stage?.(data, fallback, detail) ?? data}\n\n`);
                for (const call of calls) tracePublication(call);
            }
        } finally { this.inFlight = 0; this.inFlightBytes = 0; this.running = false; this.schedule(); }
    }
    close(): void { this.closed = true; this.dirty = false; if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.calls.length = 0; this.viewEvents.length = 0; this.queuedBytes = 0; }
}

// Only events carrying an explicit timestamp and a UUID opt into transport timing.
function tracePublication(call: Call): void {
    const arg = call.args[0];
    if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return;
    const event = arg.$object;
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const {operationId,publishedAt} = event;
    if (typeof operationId !== 'string' || !/^[a-f0-9-]{36}$/i.test(operationId)
        || typeof publishedAt !== 'number' || !Number.isSafeInteger(publishedAt)) return;
    const stagedAt = Date.now();
    console.info('[ViewDelivery]',JSON.stringify({operation:'view.delivery',operationId,stage:'stream.write',
        result:'success',stagedAt,durationMs:Math.max(0,stagedAt-publishedAt)}));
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

const safeToken = /^[a-zA-Z0-9:._$-]{1,64}$/;
function safeLabel(value: unknown): string | undefined {
    return typeof value === 'string' && safeToken.test(value) ? value : undefined;
}
function summarizeLargeBatch(calls: Call[], viewEvents: ApplicationViewEvent[], updates: WireValue[] = []): Record<string, unknown> {
    const callsBytes = Buffer.byteLength(JSON.stringify(calls));
    const viewEventsBytes = Buffer.byteLength(JSON.stringify(viewEvents));
    const updatesBytes = Buffer.byteLength(JSON.stringify(updates));
    const callGroups = new Map<string, {count: number; bytes: number}>();
    for (const call of calls) {
        const first = call.args?.[0] as {type?: unknown; kind?: unknown; reason?: unknown} | undefined;
        const tag = safeLabel(first?.type) ?? safeLabel(first?.kind) ?? safeLabel(first?.reason) ?? 'unknown';
        const key = `${safeLabel(call.method) ?? 'call'}:${tag}`;
        const entry = callGroups.get(key) ?? {count: 0, bytes: 0};
        entry.count += 1; entry.bytes += Buffer.byteLength(JSON.stringify(call));
        callGroups.set(key, entry);
    }
    const callsSummary = [...callGroups.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 10)
        .map(([key, stats]) => ({key, ...stats}));
    const updatesSummary = updates.slice(0, 12).map(summarizeUpdate);
    return {callsBytes, viewEventsBytes, updatesBytes, callCount: calls.length, viewEventCount: viewEvents.length,
        updateCount: updates.length, callsSummary, updatesSummary};
}
function summarizeUpdate(update: WireValue): Record<string, unknown> {
    const bytes = Buffer.byteLength(JSON.stringify(update));
    if (!update || typeof update !== 'object' || Array.isArray(update)) return {mode: 'other', bytes};
    if (typeof update.$retired === 'string') return {mode: 'retired', bytes};
    const patch = update.$patch as {changes?: Array<{path?: unknown[]; append?: unknown; splice?: unknown; remove?: unknown}>} | undefined;
    if (patch && typeof patch === 'object') {
        const changes = Array.isArray(patch.changes) ? patch.changes : [];
        const paths = changes.slice(0, 4).map(change => (Array.isArray(change.path) ? change.path : []).slice(0, 4)
            .map(part => typeof part === 'number' ? String(part) : (safeLabel(part) ?? '*')).join('.'));
        return {mode: 'patch', bytes, changeCount: changes.length, paths};
    }
    const capability = update.$capability as {kind?: unknown} | undefined;
    if (capability && typeof capability === 'object') {
        return {mode: 'full', kind: safeLabel(capability.kind) ?? 'unknown', bytes};
    }
    return {mode: 'other', bytes};
}

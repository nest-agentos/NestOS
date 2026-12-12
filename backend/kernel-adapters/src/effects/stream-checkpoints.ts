import type { LlmCommunicationEvent } from '@nestos/driver-llm/contracts';

type Delta = Extract<LlmCommunicationEvent, {type: 'stream:thinking' | 'stream:content'}>;
export type StreamEmitter = (event: LlmCommunicationEvent | Delta[]) => Promise<void>;

const UNIT_LIMIT = 16 * 1024;
const SEGMENT_LIMIT = 32;

/** Bound both queued bytes and outstanding writes. Only adjacent deltas of the same kind can merge. */
export class StreamCheckpoints {
    private pending: Delta[] = [];
    private units = 0;
    private timer?: ReturnType<typeof setTimeout>;
    private active?: Promise<void>;
    private failure?: {error: unknown};
    private delayMs = 40;

    constructor(private readonly emit: StreamEmitter) {}

    async push(type: Delta['type'], text: string): Promise<void> {
        if (this.active) await this.active;
        if (this.failure) throw this.failure.error;
        let offset = 0;
        while (offset < text.length) {
            const end = segmentEnd(text, offset, UNIT_LIMIT - this.units);
            if (end > offset) this.append(type, text.slice(offset, end));
            offset = end;
            if (offset < text.length || this.units === UNIT_LIMIT || this.pending.length === SEGMENT_LIMIT) {
                await this.flush();
            }
        }
        if (this.units && !this.timer) {
            this.timer = setTimeout(() => void this.flush().catch(() => { /* Rethrow on the producer path. */ }), this.delayMs);
        }
    }

    private append(type: Delta['type'], delta: string): void {
        const last = this.pending[this.pending.length - 1];
        if (last?.type === type) last.delta += delta;
        else this.pending.push({type, delta});
        this.units += delta.length;
    }

    async flush(): Promise<void> {
        if (this.active) return this.active;
        if (this.failure) throw this.failure.error;
        if (!this.units) return;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.delayMs = 250;
        const batch = this.pending;
        this.pending = [];
        this.units = 0;
        try {
            this.active = this.emit(batch);
            await this.active;
        } catch (error) {
            this.failure = {error};
            throw error;
        } finally { this.active = undefined; }
    }
}

function segmentEnd(text: string, offset: number, room: number): number {
    const end = Math.min(text.length, offset + room);
    const high = text.charCodeAt(end - 1);
    if (end < text.length && high >= 0xd800 && high <= 0xdbff) return end - 1;
    return end;
}

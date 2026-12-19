import {responseOpen} from './view-heartbeat';
import type { ServerResponse } from './message-types';
import {writeText} from './message-types';

type ViewStreamCode = 'VIEW_STREAM_BACKPRESSURE' | 'VIEW_STREAM_FRAME_TOO_LARGE' | 'VIEW_NOTIFICATION_QUEUE_LIMIT' | 'VIEW_NOTIFICATION_REFRESH_FAILED';
type QueueStats = {queueBytes: number; queueCount: number};
type StreamDiagnostic = Partial<QueueStats> & {code: ViewStreamCode; bufferedBytes: number; journalBytes: number; head: number; frameBytes?: number};

/** A bounded journal bridges transport interruptions without recreating view capabilities. */
export class ViewEventStream {
    private frames: Array<{ id: number; frame: string; bytes: number }> = [];
    private bytes = 0;
    private sequence = 0;
    private includeIds = true;
    private stream?: ServerResponse;
    destroyed = false;
    constructor(private readonly report?: (event: StreamDiagnostic) => void) {}
    get writableLength(): number { return this.stream?.writableLength ?? 0; }
    get head(): number { return this.sequence; }
    canResume(after: number): boolean {
        return !this.destroyed && Number.isSafeInteger(after) && after >= (this.frames[0]?.id ?? this.sequence + 1) - 1 && after <= this.sequence;
    }
    attach(stream: ServerResponse, after = 0, includeIds = true): void {
        this.stream?.end(); this.stream = stream; this.includeIds = includeIds;
        const detach=()=>{if(this.stream===stream)this.stream=undefined;};
        stream.once('close',detach);stream.once('finish',detach);stream.once('error',detach);
        for (const entry of this.frames) if (entry.id > after && responseOpen(stream)) writeText(stream, includeIds ? entry.frame : entry.frame.slice(entry.frame.indexOf('\n') + 1));
    }
    write(data: string): boolean {
        if (this.destroyed) return false;
        const frame = `id: ${++this.sequence}\n${data}`, bytes = Buffer.byteLength(frame);
        if (bytes > 2 * 1024 * 1024) { this.end('VIEW_STREAM_FRAME_TOO_LARGE', bytes); return false; }
        this.detachSlowReader();
        this.frames.push({ id: this.sequence, frame, bytes }); this.bytes += bytes;
        while (this.frames.length > 256 || this.bytes > 2 * 1024 * 1024) this.bytes -= this.frames.shift()!.bytes;
        if (this.stream && responseOpen(this.stream)) writeText(this.stream, this.includeIds ? frame : data);
        return true;
    }
    detachSlowReader(): void {
        if (this.writableLength <= 1024 * 1024) return;
        this.diagnostic('VIEW_STREAM_BACKPRESSURE');
        const stream = this.stream; this.stream = undefined;
        stream?.end();
    }
    end(code?: Exclude<ViewStreamCode, 'VIEW_STREAM_BACKPRESSURE'>, frameBytes?: number, queue?: QueueStats): void {
        if (code) this.diagnostic(code, frameBytes, queue);
        this.destroyed = true; this.stream?.end(); this.stream = undefined; this.frames = []; this.bytes = 0;
    }
    private diagnostic(code: ViewStreamCode, frameBytes?: number, queue?: QueueStats): void {
        try { this.report?.({code, frameBytes, ...queue, bufferedBytes: this.writableLength, journalBytes: this.bytes, head: this.sequence}); }
        catch { /* Diagnostics do not control event delivery. */ }
    }
}

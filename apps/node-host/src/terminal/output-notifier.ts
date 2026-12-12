import {createModuleLogger} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';

const log = createModuleLogger('terminal-output');
const MAX_INLINE_CHUNK_CHARS = 8192;
type Listener = (cursor: number, ended: boolean, startOffset?: number, chunk?: string) => void;

/** Coalesce PTY writes and inline small chunks directly into the wake-up to eliminate extra readOutput RTTs. */
export class TerminalOutputNotifier {
    private readonly listeners = new Set<Listener>();
    private timer?: ReturnType<typeof setTimeout>;
    private pending?: {cursor: number; ended: boolean; startOffset?: number; chunk?: string; inlineValid: boolean};
    private sending = false;
    private lastFlush = -Infinity;

    private burst = 0;

    constructor(private readonly operationId: string, private readonly tmux = false) {}

    async subscribe(listener: Listener): Promise<() => void> {
        if (this.listeners.size >= 8) throw new FSError('EBUSY', 'Terminal output has too many observers');
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
            if (!this.listeners.size) this.clear();
        };
    }

    changed(cursor: number, ended = false, startOffset?: number, chunk?: string): void {
        if (!this.listeners.size) return;
        const prev = this.pending;
        if (!prev) {
            const canInline = chunk !== undefined && startOffset !== undefined && chunk.length <= MAX_INLINE_CHUNK_CHARS;
            this.pending = {
                cursor,
                ended,
                startOffset: canInline ? startOffset : undefined,
                chunk: canInline ? chunk : undefined,
                inlineValid: canInline,
            };
        } else {
            let nextChunk = prev.chunk;
            let inlineValid = prev.inlineValid;
            if (inlineValid && chunk !== undefined && startOffset === prev.cursor && nextChunk !== undefined && nextChunk.length + chunk.length <= MAX_INLINE_CHUNK_CHARS) {
                nextChunk += chunk;
            } else if (chunk !== undefined || startOffset !== undefined) {
                inlineValid = false;
                nextChunk = undefined;
            }
            this.pending = {
                cursor,
                ended: ended || prev.ended,
                startOffset: inlineValid ? prev.startOffset : undefined,
                chunk: inlineValid ? nextChunk : undefined,
                inlineValid,
            };
        }
        this.schedule();
    }

    private schedule(): void {
        if (this.sending || this.timer || !this.pending || !this.listeners.size) return;
        // Keep isolated echoes immediate. Batch sustained redraws to conserve the event journal.
        const interval = this.tmux && this.burst >= 8 ? 64 : 16;
        const delay = Math.max(0, interval - (performance.now() - this.lastFlush));
        this.timer = setTimeout(() => void this.flush(), delay);
    }

    private async flush(): Promise<void> {
        this.timer = undefined;
        const update = this.pending;
        this.pending = undefined;
        if (!update) return;
        this.sending = true;
        const now = performance.now();
        this.burst = now - this.lastFlush < 100 ? this.burst + 1 : 1;
        this.lastFlush = now;
        const started = Date.now();
        try {
            const results = await Promise.allSettled([...this.listeners].map(async listener =>
                listener(update.cursor, update.ended, update.startOffset, update.chunk)));
            if (results.some(result => result.status === 'rejected')) {
                log.warn('terminal.output.notify', {operationId: this.operationId, stage: 'notify', result: 'failure',
                    code: 'TERMINAL_OUTPUT_NOTIFY_FAILED', durationMs: Date.now() - started});
            }
        } finally {
            this.sending = false;
            this.schedule();
        }
    }

    clear(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.pending = undefined;
        this.listeners.clear();
    }
}

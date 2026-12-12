import {createModuleLogger, diagnosticContext} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';

const log = createModuleLogger('terminal-output');
const MAX_INLINE_CHUNK_CHARS = 8192;
const TMUX_INLINE_BURST = 64 * 1024;
const TMUX_INLINE_BYTES_PER_SECOND = 32 * 1024;
const TMUX_CURSOR_INTERVAL_MS = 128;
type Listener = (cursor: number, ended: boolean, startOffset?: number, chunk?: string) => void;

/** Coalesce PTY writes and inline small chunks directly into the wake-up to eliminate extra readOutput RTTs. */
export class TerminalOutputNotifier {
    private readonly listeners = new Set<Listener>();
    private timer?: ReturnType<typeof setTimeout>;
    private pending?: {cursor: number; ended: boolean; startOffset?: number; chunk?: string; inlineValid: boolean};
    private sending = false;
    private lastFlush = -Infinity;
    private burst = 0;
    private inlineBudget = TMUX_INLINE_BURST;
    private lastBudgetLog = -Infinity;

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
        const normal = this.tmux && this.burst >= 8 ? 64 : 16;
        const interval = this.inlineBudget === 0 ? TMUX_CURSOR_INTERVAL_MS : normal;
        const delay = Math.max(0, interval - (performance.now() - this.lastFlush));
        this.timer = setTimeout(() => void this.flush(), delay);
    }

    private reserveInline(now: number, chunk?: string): boolean {
        if (!this.tmux) return true;
        const refill = (now - this.lastFlush) * TMUX_INLINE_BYTES_PER_SECOND / 1000;
        const available = Math.min(TMUX_INLINE_BURST, this.inlineBudget + refill);
        // Count escaped control sequences and UTF-8, and charge oversized redraws at least one full chunk.
        const bytes = chunk === undefined ? MAX_INLINE_CHUNK_CHARS : Buffer.byteLength(JSON.stringify(chunk));
        this.inlineBudget = Math.max(0, available - bytes);
        if (bytes <= available) return true;
        if (now - this.lastBudgetLog >= 15000) {
            this.lastBudgetLog = now;
            console.info('[TerminalOutput]', {...diagnosticContext(), operation: 'terminal.output.notify',
                operationId: this.operationId, stage: 'coalesce', result: 'success',
                code: 'TERMINAL_OUTPUT_CURSOR_ONLY', durationMs: Math.round(performance.now() - now),
                intervalMs: TMUX_CURSOR_INTERVAL_MS, budgetBytes: Math.floor(available)});
        }
        return false;
    }

    private async flush(): Promise<void> {
        this.timer = undefined;
        const update = this.pending;
        this.pending = undefined;
        if (!update) return;
        this.sending = true;
        const now = performance.now();
        // Cursor-only hints use the existing retained output read and allow compressed responses.
        if ((!update.ended || update.chunk !== undefined) && !this.reserveInline(now, update.chunk)) {
            update.startOffset = undefined;
            update.chunk = undefined;
        }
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
        this.lastFlush = -Infinity;
        this.burst = 0;
        this.inlineBudget = TMUX_INLINE_BURST;
        this.listeners.clear();
    }
}

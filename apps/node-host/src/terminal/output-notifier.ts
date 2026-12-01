import {createModuleLogger} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';

const log = createModuleLogger('terminal-output');
type Listener = (cursor: number, ended: boolean) => void;

/** Coalesce PTY writes into wake-ups. Output is still fetched by cursor. */
export class TerminalOutputNotifier {
    private readonly listeners = new Set<Listener>();
    private timer?: ReturnType<typeof setTimeout>;
    private pending?: {cursor: number; ended: boolean};
    private sending = false;

    constructor(private readonly operationId: string) {}

    async subscribe(listener: Listener): Promise<() => void> {
        if (this.listeners.size >= 8) throw new FSError('EBUSY', 'Terminal output has too many observers');
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
            if (!this.listeners.size) this.clear();
        };
    }

    changed(cursor: number, ended = false): void {
        if (!this.listeners.size) return;
        this.pending = {cursor, ended: ended || this.pending?.ended === true};
        this.schedule();
    }

    private schedule(): void {
        if (this.sending || this.timer || !this.pending || !this.listeners.size) return;
        this.timer = setTimeout(() => void this.flush(), 16);
    }

    private async flush(): Promise<void> {
        this.timer = undefined;
        const update = this.pending;
        this.pending = undefined;
        if (!update) return;
        this.sending = true;
        const started = Date.now();
        try {
            const results = await Promise.allSettled([...this.listeners].map(async listener => listener(update.cursor, update.ended)));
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

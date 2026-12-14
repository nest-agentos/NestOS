import {createModuleLogger, randomUUID} from '@nestos/common';

const log = createModuleLogger('window-navigation');

export interface WindowDescription {
    key: object;
    read(): Promise<void>;
}

/** One bounded queue per dialog, shared by the contributing workspaces. */
export class WindowDescriptions {
    private readonly attempted = new WeakSet<object>();
    private readonly pending = new Map<object, WindowDescription>();
    private readonly observer?: IntersectionObserver;
    private active = 0;

    constructor(private readonly visible: () => boolean, root?: HTMLElement) {
        if (!root || typeof IntersectionObserver === 'undefined') return;
        this.observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const item = this.rows.get(entry.target);
                if (!item) continue;
                if (entry.isIntersecting) this.add(item);
                else this.pending.delete(item.key);
            }
        }, {root});
    }

    private readonly rows = new WeakMap<Element, WindowDescription>();
    watch(row: HTMLElement, item: WindowDescription): void {
        if (!this.observer) {this.add(item); return;}
        this.rows.set(row, item);
        this.observer.observe(row);
    }

    add(item: WindowDescription): void {
        if (this.attempted.has(item.key)) return;
        this.pending.set(item.key, item);
        this.drain();
    }

    reset(): void {
        this.observer?.disconnect();
        this.pending.clear();
    }

    private drain(): void {
        while (this.active < 4 && this.pending.size && this.visible()) {
            const item = this.pending.values().next().value!;
            this.pending.delete(item.key);
            this.attempted.add(item.key);
            this.active++;
            void this.read(item).finally(() => {this.active--; this.drain();});
        }
    }

    private async read(item: WindowDescription): Promise<void> {
        const operationId = randomUUID(), started = performance.now();
        const fields = () => ({operationId, stage: 'read', durationMs: Math.round(performance.now() - started)});
        try {
            await item.read();
            log.debug('window.describe', {...fields(), result: 'success'});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            log.warn('window.describe', {...fields(), result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : 'WINDOW_DESCRIPTION_FAILED'});
        }
    }
}

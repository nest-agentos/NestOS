import type {SessionHandle, TaskHandle} from '@nestos/durable-kernel';

export type Pending = {key: string; handle: TaskHandle};
type Change = {key: string; exit: NonNullable<Awaited<ReturnType<TaskHandle['poll']>>>}
    | {key: string; interaction: true} | {tick: true};

/** One journal tail per scheduler. New handles and expired cursors require a current-state check. */
export class PendingObserver {
    private readonly controller = new AbortController();
    private known = new Set<string>();
    private readonly dirty = new Set<string>();
    private notify?: () => void;
    private failure?: unknown;
    private source?: Promise<void>;

    constructor(private readonly session: SessionHandle, private readonly root: TaskHandle) {}

    async close() {
        this.controller.abort();
        this.notify?.();
        await this.source;
    }

    async next(pending: Pending[]): Promise<Change> {
        this.source ??= this.follow().catch(error => {
            if (!this.controller.signal.aborted) this.failure = error;
            this.notify?.();
        });
        const current = new Map(pending.map(item => [item.handle.id, item]));
        for (const id of current.keys()) if (!this.known.has(id)) this.dirty.add(id);
        this.known = new Set(current.keys());
        if (!this.dirty.size && !this.failure) await this.waitForChange();
        if (this.failure) throw this.failure;
        for (const id of [...this.dirty]) {
            this.dirty.delete(id);
            const item = current.get(id);
            if (!item) continue;
            const {task} = await item.handle.status();
            if (task.exit) return {key: item.key, exit: task.exit};
            if (Object.values(task.interactions ?? {}).some(record => record.status === 'pending'))
                return {key: item.key, interaction: true};
        }
        return {tick: true};
    }

    private async follow() {
        const signal = this.controller.signal;
        while (!signal.aborted) {
            const {asOfSequence} = await this.root.snapshot();
            for (const id of this.known) this.dirty.add(id);
            this.notify?.();
            try {
                for await (const event of this.session.watch({after: asOfSequence, signal})) {
                    if (!event.taskId || !this.known.has(event.taskId)) continue;
                    if (!['task.succeeded', 'task.failed', 'task.cancelled', 'task.interaction.requested'].includes(event.type)) continue;
                    this.dirty.add(event.taskId);
                    this.notify?.();
                }
                return;
            } catch (error) {
                if ((error as {code?: string})?.code !== 'CURSOR_EXPIRED') throw error;
            }
        }
    }

    private waitForChange(): Promise<void> {
        return new Promise(resolve => {
            const timer = setTimeout(() => this.notify?.(), 100);
            this.notify = () => {clearTimeout(timer); this.notify = undefined; resolve();};
        });
    }
}

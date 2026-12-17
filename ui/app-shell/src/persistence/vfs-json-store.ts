import type { ApplicationBackend } from '@nestos/app-contracts/services';

type DocumentPort = Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'>;

/** Coalesce presentation changes; persistence and upsert stay behind the backend port. */
export class VfsJsonStore {
    private static readonly transientCodes = new Set(['HTTP_CONNECTION_LOST', 'HTTP_RESPONSE_READ_FAILED']);
    private static readonly maxTransientRetries = 3;
    private static readonly retryBaseMs = 100;
    private readonly pending = new Map<string, string>();
    private readonly saved = new Map<string, string>();
    private readonly reads = new Map<string, Array<(value: unknown) => void>>();
    private readonly prefetched = new Map<string, unknown>();
    private readonly preloads = new Map<string, Promise<unknown>>();
    private reading = false;
    private writing?: Promise<void>;
    private suspended = false;
    private transactionDepth = 0;
    constructor(private readonly backend: DocumentPort) {}

    /** Batch the current route's known documents, consuming each prepared read once. */
    prefetch(names: readonly string[]): void {
        for (const name of names) if (!this.preloads.has(name)) this.preloads.set(name, this.read(name));
    }

    /** Consume a navigation response without replacing newer local edits. */
    seed(documents: Record<string, unknown>, requested: readonly string[] = []): void {
        // JSON omits missing documents. A successful snapshot already resolved those reads.
        for (const name of requested) {
            if (!Object.hasOwn(documents, name) && !this.saved.has(name) && !this.pending.has(name))
                this.prefetched.set(name, undefined);
        }
        for (const [name, value] of Object.entries(documents))
            if (!this.saved.has(name) && !this.pending.has(name)) this.prefetched.set(name, value);
    }
    read(name: string): Promise<unknown> {
        const content = this.pending.get(name);
        if (content !== undefined) return Promise.resolve(JSON.parse(content));
        const preload = this.preloads.get(name);
        if (preload) { this.preloads.delete(name); return preload; }
        if (this.prefetched.has(name)) {
            const value = this.prefetched.get(name); this.prefetched.delete(name);
            if (value !== undefined) this.saved.set(name, JSON.stringify(value));
            return Promise.resolve(value);
        }
        const pending = new Promise(resolve => this.reads.set(name, [...(this.reads.get(name) ?? []), resolve]));
        if (!this.reading) { this.reading = true; queueMicrotask(() => { void this.readBatch(); }); }
        return pending;
    }
    private async readBatch(): Promise<void> {
        const readers = new Map(this.reads); this.reads.clear(); this.reading = false;
        let values: Record<string, unknown> = {};
        try {
            const names = [...readers.keys()];
            for (let offset = 0; offset < names.length; offset += 32)
                Object.assign(values, await this.backend.readUiDocuments(names.slice(offset, offset + 32)));
        }
        catch (error) { console.error('[ui-state] failed to read', error); }
        for (const [name, callbacks] of readers) {
            const content = this.pending.get(name), value = content === undefined ? values[name] : JSON.parse(content);
            if (value !== undefined && content === undefined) this.saved.set(name, JSON.stringify(value));
            for (const resolve of callbacks) resolve(value);
        }
    }
    write(name: string, value: unknown): void {
        if (this.suspended) return;
        const content = JSON.stringify(value);
        if (content === (this.pending.get(name) ?? this.saved.get(name))) return;
        this.prefetched.delete(name);
        this.preloads.delete(name);
        this.pending.set(name, content);
        if (!this.writing && !this.transactionDepth) {
            this.writing = Promise.resolve().then(() => this.drain());
            void this.writing.catch(error => {if (!this.suspended) console.error('[ui-state] failed to persist', error);});
        }
    }
    /** Save the final presentation state when one navigation transaction settles. */
    begin(): () => void {
        this.transactionDepth++; let closed = false;
        return () => {
            if (closed) return; closed = true;
            if (!--this.transactionDepth && this.pending.size && !this.writing) {
                this.writing = Promise.resolve().then(() => this.drain());
                void this.writing.catch(() => console.error('[ui-state] presentation persistence failed'));
            }
        };
    }
    private async drain(): Promise<void> {
        try {
            while (this.pending.size && !this.transactionDepth && !this.suspended) {
                const batch = this.nextBatch();
                if (!batch.length) continue;
                await this.writeBatch(batch);
                for (const [name, content] of batch) {
                    this.saved.set(name, content);
                    if (this.pending.get(name) === content) this.pending.delete(name);
                }
            }
        } finally { this.writing = undefined; }
    }
    /** UI-state writes are keyed last-writer-wins, so re-sending a batch is safe; ride out brief transport blips. */
    private async writeBatch(batch: Array<[string, string]>): Promise<void> {
        const payload = Object.fromEntries(batch.map(([name, content]) => [name, JSON.parse(content)]));
        for (let attempt = 0; ; attempt++) {
            try { await this.backend.writeUiDocuments(payload); return; }
            catch (error) {
                const transient = VfsJsonStore.transientCodes.has((error as {code?: string})?.code ?? '');
                if (!transient || this.suspended || attempt >= VfsJsonStore.maxTransientRetries) {
                    for (const [name] of batch) this.saved.delete(name);
                    throw error;
                }
                await new Promise<void>(resolve => setTimeout(resolve, VfsJsonStore.retryBaseMs * 2 ** attempt));
            }
        }
    }
    private nextBatch(): Array<[string, string]> {
        const batch: Array<[string, string]> = [];
        for (const [name, content] of this.pending) {
            if (content === this.saved.get(name)) this.pending.delete(name);
            else batch.push([name, content]);
            if (batch.length === 32) break;
        }
        return batch;
    }
    /** Retry failed writes, and report failures to the caller retaining the draft. */
    async flush(): Promise<void> {
        if (this.suspended) {await this.writing?.catch(() => {}); return;}
        if (this.transactionDepth) {await this.writing; return;}
        if (!this.writing && this.pending.size) this.writing = Promise.resolve().then(() => this.drain());
        await this.writing;
    }
    /** A dead view must not retry presentation writes while its replacement is opening. */
    suspend(): void { this.suspended = true; this.pending.clear(); }
}

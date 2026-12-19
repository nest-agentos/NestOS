import type {ImageAttachmentOptions, ImageAttachments} from './ImageAttachments';

/** Block submission while loading the editor, with the same retry path as a failed encode. */
export class DeferredImageAttachments {
    private active?: ImageAttachments;
    private loading?: Promise<void>;
    private failure?: unknown;
    private disposed = false;
    constructor(private readonly options: ImageAttachmentOptions) {}

    get busy(): boolean {return this.active?.busy ?? !!(this.loading || this.failure);}
    get error(): unknown {return this.active?.error ?? this.failure;}
    refresh(force = false): void {
        if (this.disposed) return;
        if (this.active) return this.active.refresh(force);
        if (!this.options.getFiles().some(file => file.type.startsWith('image/'))) {
            if (this.busy) {this.loading = undefined; this.failure = undefined; this.options.changed();}
            return;
        }
        if (this.loading || this.failure && !force) return;
        this.failure = undefined;
        const task = import('./ImageAttachments').then(({ImageAttachments}) => {
            if (this.loading !== task) return;
            this.active = new ImageAttachments(this.options);
            this.loading = undefined;
            this.active.refresh();
        }).catch(error => {
            if (this.loading !== task) return;
            this.loading = undefined; this.failure = error; this.options.changed();
        });
        this.loading = task; this.options.changed();
    }
    async open(file: File): Promise<void> {
        if (!this.active) this.refresh();
        await this.loading;
        if (!this.disposed) await this.active?.open(file);
    }
    async ready(): Promise<void> {
        await this.loading;
        if (this.failure) throw this.failure;
        await this.active?.ready();
    }
    destroy(): void {
        this.disposed = true; this.loading = undefined; this.active?.destroy();
    }
}

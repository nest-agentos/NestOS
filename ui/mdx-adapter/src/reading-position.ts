import {EditorView} from '@codemirror/view';
import {createModuleLogger, randomUUID} from '@nestos/common';
import type {MDxEditor} from '@nestos/mdxeditor';
import type {EditorOptions} from '@nestos/ui-common-adapter';

const log = createModuleLogger('file-reading-position');
type ReadingPosition = NonNullable<EditorOptions['readingPosition']>;

export function attachReadingPosition(editor: MDxEditor, position: ReadingPosition): void {
    let binding: ReadingLineBinding | undefined;
    const bind = () => {
        if (binding || editor.getMode() !== 'edit') return;
        const view = editor.getEditorView();
        if (view) binding = new ReadingLineBinding(view, editor, position);
    };
    bind();
    if (!binding) editor.on('modeChanged', bind);
    editor.getRenderer().getPluginManager().listen('beforeDestroy', () => binding?.close());
}

class ReadingLineBinding {
    private last?: number;
    private pending?: {path: string; line: number};
    private committed?: {path: string; line: number};
    private saving?: Promise<void>;
    private timer?: number;
    private frame?: number;
    private closed = false;
    private ready = false;
    private readonly observer: ResizeObserver;

    constructor(private readonly view: EditorView, private readonly editor: MDxEditor, private readonly position: ReadingPosition) {
        this.observer = new ResizeObserver(() => this.restore());
        this.observer.observe(view.scrollDOM);
        view.scrollDOM.addEventListener('scroll', this.onScroll, {passive: true});
        document.addEventListener('visibilitychange', this.onVisibilityChange);
    }

    private restore(): void {
        const {view} = this;
        if (this.ready || this.frame !== undefined || !view.scrollDOM.clientHeight || this.editor.getMode() !== 'edit') return;
        this.observer.disconnect();
        const line = this.position.line, path = this.editor.config.documentPath;
        if (line && path) this.committed = {line, path};
        if (line && line > 1 && view.scrollDOM.scrollTop === 0 && view.state.selection.main.head === 0) {
            const target = view.state.doc.line(Math.min(line, view.state.doc.lines));
            view.dispatch({effects: EditorView.scrollIntoView(target.from, {y: 'start'})});
        }
        this.frame = requestAnimationFrame(() => {
            this.frame = requestAnimationFrame(() => {
                this.frame = undefined;
                if (this.editor.getMode() === 'edit' && view.scrollDOM.clientHeight) this.last = this.visibleLine();
                this.ready = true;
            });
        });
    }

    private visibleLine(): number {
        const {view} = this;
        const height = Math.max(0, view.scrollDOM.scrollTop - view.documentPadding.top);
        return view.state.doc.lineAt(view.lineBlockAtHeight(height).from).number;
    }

    private onScroll = (): void => {
        if (!this.ready || !this.view.scrollDOM.clientHeight || this.editor.getMode() !== 'edit') return;
        const line = this.visibleLine(), path = this.editor.config.documentPath;
        if (line === this.last || !path) return;
        this.last = line;
        this.pending = {path, line};
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = window.setTimeout(() => {this.timer = undefined; void this.flush();}, 450);
    };

    private onVisibilityChange = (): void => {
        if (document.visibilityState === 'hidden') void this.flush();
    };

    private async flush(): Promise<void> {
        if (this.saving) {await this.saving; if (this.pending) await this.flush(); return;}
        const pending = this.pending;
        this.pending = undefined;
        if (!pending || this.committed?.line === pending.line && this.committed.path === pending.path) return;
        const operationId = randomUUID(), started = performance.now();
        this.saving = this.position.save(pending.path, pending.line, operationId).then(() => {
            this.committed = pending;
        }).catch(error => {
            const code = (error as {code?: string} | undefined)?.code;
            log.warn('file.reading-position', {operationId, stage: 'save', result: 'failure',
                code: code && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'READING_POSITION_SAVE_FAILED',
                durationMs: performance.now() - started});
        }).finally(() => {this.saving = undefined;});
        await this.saving;
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.observer.disconnect();
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        void this.flush();
    }
}

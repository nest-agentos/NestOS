import {sha256HexSync, t} from '@nestos/common';
import type {EditorFactory, EditorOptions, IEditor} from '@nestos/ui-common-adapter';
import {FileRecoveryStore, type FileRecovery} from '../persistence/file-recovery-store';
import {recoverFileSave} from './file-save-recovery';

/** Read only this file's recovery record before making its editor interactive. */
export async function createRecoverableFileEditor(factory: EditorFactory, panel: HTMLElement, options: EditorOptions, scope: string): Promise<IEditor> {
    if (options.target?.kind !== 'file') return factory(panel, options);
    const store = new FileRecoveryStore(scope, options.target.path), original = options.initialContent ?? '';
    let draft: FileRecovery | undefined, unavailable = false;
    try { draft = await store.read(); } catch { unavailable = true; }
    let recovery: FileRecoveryBinding | undefined;
    const hostContext = options.hostContext && !options.fileResource
        ? recoverFileSave(options.hostContext, {path: options.target.path, content: original},
            text => recovery?.confirmed(text), () => recovery?.reloaded())
        : options.hostContext;
    const editor = await factory(panel, {...options, hostContext});
    if (typeof editor.on !== 'function' || typeof editor.getText !== 'function') return editor;
    const binding = recovery = new FileRecoveryBinding(editor, panel, store, scope, original, !!options.readOnly, draft, unavailable, !options.fileResource);
    if (!editor.captureRecovery) {
        editor.captureRecovery = () => binding.snapshot();
        editor.restoreRecovery = state => binding.restore(state);
        editor.suspendForRecovery = () => {editor.flushPendingSave = async () => {}; binding.release();};
    }
    const rename = editor.updateNodeId?.bind(editor);
    let path = options.target.path;
    if (rename) editor.updateNodeId = next => {
        if (path === next) return;
        rename(next); path = next; binding.move(next);
    };
    const destroy = editor.destroy.bind(editor);
    editor.destroy = async () => { await destroy(); binding.release(); };
    return editor;
}

class FileRecoveryBinding {
    private base: string;
    private tail = Promise.resolve();
    private pending = 0;
    private failed: boolean;
    private closed = false;
    private conflict = false;
    private pendingOperation?: FileRecovery['pendingOperation'];
    private readonly stops: Array<() => void>;
    private readonly guard = (event: BeforeUnloadEvent) => {
        if (this.pending || this.failed) {event.preventDefault(); event.returnValue = '';}
    };
    constructor(private readonly editor: IEditor, private readonly panel: HTMLElement, private store: FileRecoveryStore,
        private readonly scope: string, original: string, private readonly readOnly: boolean, private draft?: FileRecovery,
        unavailable = false, private readonly verifyByContent = false) {
        this.base = sha256HexSync(original); this.failed = unavailable;
        this.pendingOperation=draft?.pendingOperation;
        this.stops = [editor.on('change', () => this.capture()), editor.on('saveError', error => this.saveFailed(error)),
            editor.on('saved', () => {this.pendingOperation = undefined; this.saved();}), editor.on('contentLoaded', () => this.saved())];
        window.addEventListener('beforeunload', this.guard);
        if (unavailable) this.failure();
        if (draft && this.alreadyStored(draft, original)) {this.reloaded(); return;}
        if (draft && (draft.text !== original || draft.pendingOperation)) {
            if (draft.base === this.base && !readOnly && !draft.pendingOperation) {editor.setText(draft.text); editor.setDirty?.(true);}
            else {
                this.conflict = true; editor.setReadOnly(true);
                showConflict(panel, draft.text, async () => {await this.store.clear(); this.pendingOperation=undefined; this.conflict = false; editor.setReadOnly(readOnly);},draft.pendingOperation);
            }
        } else if (draft) this.enqueue(() => this.store.clear());
    }
    private alreadyStored(draft: FileRecovery, content: string): boolean {
        return this.verifyByContent && draft.pendingOperation?.outcome === 'unknown'
            && draft.text === content && sha256HexSync(content) === this.base;
    }
    confirmed(content: string): void {
        this.pendingOperation = undefined;
        this.base = sha256HexSync(content);
    }
    reloaded(): void {this.pendingOperation = undefined; this.saved();}
    private enqueue(write: () => Promise<void>): void {
        ++this.pending;
        this.tail = this.tail.then(write).then(() => {
            this.failed = false; this.panel.querySelector('[data-file-recovery-error]')?.remove();
        }).catch(() => this.failure()).finally(() => {--this.pending;});
    }
    private capture(): void {
        if (this.conflict) return;
        const record = this.record(), store = this.store;
        this.enqueue(() => store.write(record));
    }
    private record(): FileRecovery {return {base:this.base,text:this.editor.getText(),...(this.pendingOperation?{pendingOperation:this.pendingOperation}:{})};}
    private saveFailed(error: unknown): void {
        const receipt=error as {outcome?:string;operationId?:string}|undefined;
        if(receipt?.outcome==='unknown'||receipt?.outcome==='partial') this.pendingOperation={outcome:receipt.outcome,
            ...(typeof receipt.operationId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(receipt.operationId)?{operationId:receipt.operationId}:{})};
        this.capture();
    }
    private saved(): void {
        if (this.conflict || this.pendingOperation) return;
        if (this.editor.isDirty?.()) {this.capture(); return;}
        this.base = sha256HexSync(this.editor.getText());
        const store = this.store; this.enqueue(() => store.clear());
    }
    private failure(): void {
        this.failed = true;
        if (this.closed || this.panel.querySelector('[data-file-recovery-error]')) return;
        const notice = document.createElement('p'); notice.dataset.fileRecoveryError = ''; notice.setAttribute('role', 'alert');
        notice.textContent = t('fileRecovery.unavailable'); this.panel.append(notice);
    }
    move(path: string): void {
        const previous = this.store, next = new FileRecoveryStore(this.scope, path); this.store = next;
        const record = this.conflict && this.draft ? this.draft : this.record();
        this.enqueue(async () => {await next.write(record); await previous.clear();});
    }
    snapshot(): unknown {
        return {...(this.conflict && this.draft ? this.draft : this.record()), mode: this.editor.getMode()};
    }
    restore(snapshot: unknown): void {
        const state = snapshot as FileRecovery & {mode: 'edit' | 'render'};
        this.pendingOperation=state.pendingOperation;
        if (this.editor.getText() === state.text && (!state.pendingOperation || this.alreadyStored(state, this.editor.getText()))) {
            if (state.pendingOperation) this.reloaded();
            void this.editor.switchToMode(state.mode).catch(() => this.failure()); return;
        }
        if (state.base !== this.base || this.readOnly || state.pendingOperation) {
            this.draft = state; this.conflict = true; this.editor.setReadOnly(true);
            showConflict(this.panel, state.text, async () => {await this.store.clear(); this.pendingOperation=undefined; this.conflict = false; this.editor.setReadOnly(this.readOnly);},state.pendingOperation);
            return;
        }
        this.editor.setText(state.text); this.editor.setDirty(true); this.capture();
        void this.editor.switchToMode(state.mode).catch(() => this.failure());
    }
    release(): void {this.closed = true; this.stops.forEach(stop => stop()); window.removeEventListener('beforeunload', this.guard);}
}

function showConflict(panel: HTMLElement, text: string, discard: () => Promise<void>, pending?: FileRecovery['pendingOperation']): void {
    panel.querySelector('.file-recovery')?.remove();
    const details = document.createElement('details'); details.className = 'file-recovery'; details.open = true;
    const summary = document.createElement('summary'); summary.textContent = pending ? `${t('remote.writeUnknown')} ${pending.operationId??''}` : t('fileRecovery.conflict');
    const draft = document.createElement('textarea'); draft.value = text; draft.readOnly = true; draft.setAttribute('aria-label', t('fileRecovery.draft'));
    const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = t('fileRecovery.copy');
    copy.onclick = () => { draft.focus(); draft.select(); void navigator.clipboard?.writeText(text).catch(() => {}); };
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = t('fileRecovery.discard');
    remove.onclick = () => { void discard().then(() => details.remove()).catch(() => {remove.title = t('fileRecovery.unavailable');}); };
    details.append(summary, draft, copy, remove); panel.append(details);
}

import {createModuleLogger, randomUUID, t} from '@nestos/common';

interface Options {
    title: string;
    available(): boolean;
    editValue?(): string | undefined;
    save(title: string, operationId: string): Promise<string>;
    report(error: unknown): void;
}

const log = createModuleLogger('chat-title');

export function mountEditableChatTitle(original: HTMLElement, options: Options) {
    const editor = new EditableChatTitle(options), hidden = original.hidden;
    original.before(editor.element);
    original.hidden = true;
    return {element: editor.element, update: (title: string) => editor.update(title),
        destroy: () => {editor.destroy(); original.hidden = hidden;}};
}

class EditableChatTitle {
    readonly element = document.createElement('div');
    private readonly button = document.createElement('button');
    private readonly label = document.createElement('span');
    private readonly input = document.createElement('input');
    private visibleTitle: string;
    private beforeEdit = '';
    private beforeVisible = '';
    private pending?: {id: string; name: string};
    private editing = false;
    private busy = false;
    private closed = false;

    constructor(private readonly options: Options) {
        this.visibleTitle = options.title;
        this.element.className = 'llm-chat__rename-title';
        this.button.type = 'button';
        this.input.type = 'text';
        this.input.maxLength = 200;
        this.input.setAttribute('aria-label', t('project.sessionName'));
        this.button.onclick = () => this.edit();
        this.input.onblur = () => {void this.finish();};
        this.input.onkeydown = event => this.key(event);
        this.element.append(this.label, this.button, this.input);
        this.render();
    }

    update(title: string): void {this.visibleTitle = title; this.render();}

    private render(): void {
        const editable = this.options.available(), inputVisible = this.editing && editable;
        this.label.textContent = this.button.textContent = this.visibleTitle;
        this.button.title = t('project.renameSession');
        this.button.setAttribute('aria-label', `${t('project.renameSession')} · ${this.visibleTitle}`);
        this.label.hidden = editable;
        this.button.hidden = !editable || inputVisible;
        this.button.disabled = this.busy;
        this.input.hidden = !inputVisible;
        this.input.readOnly = this.busy;
    }

    private edit(): void {
        if (this.busy || this.closed || !this.options.available()) return;
        this.editing = true;
        this.beforeVisible = this.visibleTitle;
        this.beforeEdit = this.options.editValue?.() ?? this.visibleTitle;
        this.input.value = this.beforeEdit;
        this.render();
        this.input.focus();
        this.input.select();
    }

    private key(event: KeyboardEvent): void {
        if (event.isComposing || this.busy || (event.key !== 'Escape' && event.key !== 'Enter')) return;
        event.preventDefault(); event.stopPropagation();
        if (event.key === 'Escape') {this.editing = false; this.render(); this.button.focus(); return;}
        void this.finish().then(() => {if (!this.closed && !this.editing) this.button.focus();});
    }

    private async finish(): Promise<void> {
        if (!this.editing || this.busy || this.closed) return;
        const name = this.input.value.trim();
        if (!name || name === this.beforeEdit || !this.options.available()) {this.editing = false; this.render(); return;}
        if (this.visibleTitle !== this.beforeVisible) {
            this.editing = false; this.render();
            this.options.report(Object.assign(new Error(t('chatInput.titleChanged')), {code: 'SESSION_TITLE_CHANGED'}));
            return;
        }
        const operationId = this.pending?.name === name ? this.pending.id : randomUUID(), started = Date.now();
        this.pending = {id: operationId, name};
        this.busy = true; this.render();
        try {
            this.visibleTitle = await this.options.save(name, operationId);
            this.pending = undefined; this.editing = false;
            this.trace(operationId, started);
        } catch (error) {
            this.trace(operationId, started, error);
            if (!this.closed) this.options.report(error);
        } finally {this.busy = false; if (!this.closed) this.render();}
    }

    private trace(operationId: string, started: number, error?: unknown): void {
        const raw = (error as {code?: unknown})?.code;
        const data = {operationId, stage: 'persist', result: error ? 'failure' : 'success', durationMs: Date.now() - started,
            code: typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : error ? 'CHAT_RENAME_FAILED' : undefined};
        if (error) log.warn('chat.title.rename', data); else log.info('chat.title.rename', data);
    }

    destroy(): void {this.closed = true; this.element.remove();}
}

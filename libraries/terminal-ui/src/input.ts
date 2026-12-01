export interface InputHistory {
    listInputs(): Promise<string[]>;
    saveInput(input: string): Promise<void>;
}

export type TerminalDictationFactory = (textarea: HTMLTextAreaElement, updateText: (text: string) => void) => {
    readonly button: HTMLButtonElement;
    readonly feedback: HTMLElement;
    reset(): void;
    destroy(): void;
};

export class TerminalInput {
    readonly field = document.createElement('textarea');
    private readonly form = document.createElement('form');
    private readonly history = document.createElement('div');
    private readonly remember = document.createElement('button');
    private readonly submit = document.createElement('button');
    private readonly lookup = document.createElement('button');
    private dictation?: ReturnType<TerminalDictationFactory>;
    private recent: string[] = [];
    private sending = false;

    constructor(root: HTMLElement, private readonly t: (key: string) => string,
        private readonly send: (input: string, remember: boolean) => Promise<void>,
        private readonly load: () => Promise<string[]>, private readonly error: (error: unknown) => void,
        createDictation?: TerminalDictationFactory, rememberIcon?: string) {
        this.field.maxLength = 16384;
        this.field.rows = 1;
        this.field.setAttribute('aria-label', t('terminal.input'));
        this.field.placeholder = t('terminal.input');
        this.field.autocomplete = 'off';
        this.field.spellcheck = false;
        this.submit.textContent = t('terminal.send');
        this.submit.type = 'submit';
        this.lookup.textContent = t('terminal.history');
        this.lookup.type = 'button';
        this.remember.type = 'button';
        this.remember.className = 'terminal-widget__remember';
        this.remember.title = t('terminal.rememberInput');
        this.remember.setAttribute('aria-label', this.remember.title);
        this.remember.setAttribute('aria-pressed', 'true');
        if (rememberIcon) this.remember.innerHTML = rememberIcon;
        else this.remember.textContent = '▤';
        this.history.hidden = true;
        this.form.className = 'terminal-widget__input';
        this.history.className = 'terminal-widget__history';
        this.form.append(this.field, this.submit, this.lookup, this.remember);
        root.replaceChildren(this.form, this.history);
        if (createDictation) this.mountDictation(createDictation);
        this.bind();
    }

    private mountDictation(create: TerminalDictationFactory): void {
        const control = this.dictation = create(this.field, text => {
            this.field.value = text;
            this.field.dispatchEvent(new Event('input', {bubbles: true}));
        });
        control.button.classList.add('terminal-widget__input-mic');
        control.feedback.className = 'terminal-widget__dictation-feedback';
        const controls = document.createElement('div');
        controls.className = 'terminal-widget__submit-controls';
        this.submit.replaceWith(controls);
        controls.append(control.button, this.submit);
        this.form.after(control.feedback);
        this.setDictationVisible(false);
    }

    private bind(): void {
        this.form.onsubmit = event => { event.preventDefault(); void this.sendInput(); };
        this.lookup.onclick = () => void this.toggleHistory();
        this.remember.onclick = () => this.remember.setAttribute('aria-pressed', String(!this.remembersInput()));
        this.field.oninput = () => { this.resize(); this.renderHistory(); };
        this.field.onkeydown = event => {
            if (event.isComposing) return;
            if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (this.history.hidden) void this.sendInput();
                else this.history.querySelector('button')?.click();
            }
            if (event.key === 'ArrowDown' && !this.history.hidden) {
                event.preventDefault();
                this.history.querySelector('button')?.focus();
            }
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r') {
                event.preventDefault();
                void this.toggleHistory();
            }
            if (event.key === 'Escape') this.history.hidden = true;
        };
    }

    setActive(active: boolean): void { this.submit.disabled = !active; }

    setDictationVisible(visible: boolean): void {
        const control = this.dictation;
        if (!control || control.button.disabled === !visible) return;
        if (!visible) control.reset();
        control.button.disabled = !visible;
    }

    destroy(): void { this.dictation?.destroy(); }

    resize(): void {
        const field = this.field;
        if (globalThis.CSS?.supports('field-sizing', 'content') || !field.clientWidth) return;
        const length = field.value.length;
        field.style.height = '';
        if (length) field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
    }

    private async sendInput(): Promise<void> {
        if (this.submit.disabled || this.sending) return;
        const input = this.field.value;
        this.dictation?.reset();
        this.sending = true;
        try {
            await this.send(input, this.remembersInput());
            if (this.field.value === input) { this.field.value = ''; this.resize(); }
            this.history.hidden = true;
        } catch (error) { this.error(error); }
        finally { this.sending = false; }
    }

    private remembersInput(): boolean { return this.remember.getAttribute('aria-pressed') === 'true'; }

    private async toggleHistory(): Promise<void> {
        if (!this.history.hidden) { this.history.hidden = true; return; }
        this.field.focus();
        this.history.hidden = false;
        try { this.recent = await this.load(); this.renderHistory(); }
        catch (error) { this.history.hidden = true; this.error(error); }
    }

    private renderHistory(): void {
        if (this.history.hidden) return;
        const filter = this.field.value.toLocaleLowerCase();
        const matches = this.recent.filter(value => value.toLocaleLowerCase().includes(filter));
        this.history.replaceChildren(...matches.map(value => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = value;
            button.onclick = () => { this.field.value = value; this.history.hidden = true; this.resize(); this.field.focus(); };
            return button;
        }));
        if (!matches.length) this.history.textContent = this.t('terminal.noHistory');
    }
}

import type {Terminal} from '@xterm/xterm';

interface SearchMatch {
    line: number;
    col: number;
    length: number;
}

export class TerminalSearch {
    private readonly bar = document.createElement('div');
    private readonly input = document.createElement('input');
    private readonly count = document.createElement('span');
    private matches: SearchMatch[] = [];
    private current = -1;

    constructor(
        private readonly root: HTMLElement,
        private readonly getTerminal: () => Terminal | undefined,
        private readonly translate: (key: string) => string,
        private readonly onClose: () => void,
    ) {
        this.bar.className = 'terminal-widget__search-bar';
        this.input.type = 'search';
        this.input.className = 'terminal-widget__search-input';
        this.input.placeholder = this.translate('terminal.searchPlaceholder');
        this.input.setAttribute('aria-label', this.translate('terminal.search'));
        this.count.className = 'terminal-widget__search-count';
        const prev = this.button('↑', this.translate('terminal.searchPrev'), () => this.step(-1));
        const next = this.button('↓', this.translate('terminal.searchNext'), () => this.step(1));
        const close = this.button('×', this.translate('terminal.dismiss'), () => this.close());
        this.bar.append(this.input, this.count, prev, next, close);
        this.root.replaceChildren(this.bar);
        this.bind();
    }

    open(): void {
        this.root.hidden = false;
        this.input.focus();
        this.input.select();
        this.find();
    }

    close(): void {
        if (this.root.hidden) return;
        this.root.hidden = true;
        this.matches = [];
        this.current = -1;
        this.count.textContent = '';
        this.getTerminal()?.clearSelection?.();
        this.onClose();
    }

    toggle(): void {
        if (this.root.hidden) this.open();
        else this.close();
    }

    isOpen(): boolean {
        return !this.root.hidden;
    }

    private bind(): void {
        this.input.oninput = () => this.find();
        this.input.onkeydown = event => {
            if (event.key === 'Escape') { event.preventDefault(); this.close(); }
            else if (event.key === 'Enter') { event.preventDefault(); this.step(event.shiftKey ? -1 : 1); }
        };
    }

    private button(label: string, title: string, action: () => void): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'terminal-widget__button';
        btn.textContent = label;
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.onclick = action;
        return btn;
    }

    private find(): void {
        const query = this.input.value.trim().toLocaleLowerCase();
        this.matches = [];
        this.current = -1;
        if (!query) { this.count.textContent = ''; return; }
        const buffer = this.getTerminal()?.buffer?.active;
        if (!buffer) { this.count.textContent = '0/0'; return; }
        for (let line = 0; line < buffer.length; line++) {
            const text = buffer.getLine(line)?.translateToString(true).toLocaleLowerCase() ?? '';
            let start = 0;
            while (start <= text.length - query.length) {
                const col = text.indexOf(query, start);
                if (col < 0) break;
                this.matches.push({line, col, length: query.length});
                start = col + query.length;
            }
        }
        if (this.matches.length > 0) this.focusMatch(this.matches.length - 1);
        else this.count.textContent = '0/0';
    }

    private step(delta: number): void {
        if (!this.matches.length) return;
        const next = (this.current + delta + this.matches.length) % this.matches.length;
        this.focusMatch(next);
    }

    private focusMatch(index: number): void {
        this.current = index;
        const match = this.matches[index]!;
        this.count.textContent = `${index + 1}/${this.matches.length}`;
        const terminal = this.getTerminal();
        if (!terminal) return;
        const offset = Math.max(0, match.line - Math.floor((terminal.rows || 24) / 3));
        terminal.scrollToLine?.(offset);
        terminal.select?.(match.col, match.line, match.length);
    }
}

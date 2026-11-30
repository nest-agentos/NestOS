import type {Terminal} from '@xterm/xterm';
import {copyText} from './addons';
import type {TmuxPaneSnapshot} from './tmux-tabs';

function snapshot(buffer: Terminal['buffer']['active']): TmuxPaneSnapshot {
    const rows: string[] = [];
    let top = 0;
    for (let index = 0; index < buffer.length; index++) {
        const line = buffer.getLine(index);
        if (!line) continue;
        if (index === buffer.viewportY) top = rows.length - Number(line.isWrapped && rows.length > 0);
        const wrapped = !!buffer.getLine(index + 1)?.isWrapped;
        const text = line.translateToString(!wrapped);
        if (line.isWrapped && rows.length) rows[rows.length - 1] += text;
        else rows.push(text);
    }
    return {text: rows.join('\n'), top, truncated: false};
}

export class TerminalCopyOutput {
    private readonly dialog = document.createElement('dialog');
    private readonly output = document.createElement('pre');
    private readonly status = document.createElement('span');
    private readonly copy = document.createElement('button');
    private readonly bottom = document.createElement('button');
    private readonly close = document.createElement('button');
    private selectionListener?: AbortController;
    private origin?: HTMLElement;

    constructor(root: HTMLElement, private readonly t: (key: string) => string, private readonly newId?: () => string) {
        this.dialog.className = 'terminal-widget__copy-dialog';
        this.dialog.setAttribute('aria-label', t('terminal.copyOutput'));
        this.output.className = 'terminal-widget__copy-output'; this.output.tabIndex = 0;
        this.output.setAttribute('aria-label', t('terminal.copyOutput'));
        const toolbar = document.createElement('div'); toolbar.className = 'terminal-widget__copy-toolbar';
        this.status.setAttribute('role', 'status');
        this.copy.type = this.bottom.type = this.close.type = 'button';
        this.copy.textContent = t('terminal.copySelected'); this.close.textContent = t('action.close');
        this.bottom.textContent = t('terminal.jumpBottom');
        this.bottom.onclick = () => {this.output.scrollTop = this.output.scrollHeight;};
        this.copy.onclick = () => void this.copySelection();
        this.copy.onpointerdown = event => { if (event.isPrimary) event.preventDefault(); };
        this.close.onclick = () => this.hide(true);
        this.dialog.oncancel = event => {event.preventDefault(); this.hide(true);};
        this.dialog.onkeydown = event => {if (event.key === 'Escape') event.stopPropagation();};
        toolbar.append(this.status, this.copy, this.bottom, this.close);
        this.dialog.append(toolbar, this.output); root.append(this.dialog);
    }

    open(terminal: Terminal, origin: HTMLElement, capture?: () => Promise<TmuxPaneSnapshot>): void {
        if (this.dialog.open) return;
        this.copy.disabled = this.bottom.disabled = true;
        this.origin = origin;
        (document.activeElement as HTMLElement | null)?.blur();
        this.dialog.showModal();
        this.selectionListener = new AbortController();
        document.addEventListener('selectionchange', () => {this.copy.disabled = !this.selection();},
            {signal: this.selectionListener.signal});
        if (capture) void this.loadPane(capture, this.selectionListener.signal);
        else this.showSnapshot(snapshot(terminal.buffer.active));
    }

    private async loadPane(capture: () => Promise<TmuxPaneSnapshot>, signal: AbortSignal): Promise<void> {
        this.status.textContent = this.t('terminal.copyPaneLoading');
        try {
            const result = await capture();
            if (!signal.aborted) this.showSnapshot(result);
        } catch (error) {
            if (!signal.aborted) this.status.textContent = error instanceof Error ? error.message : this.t('terminal.copyPaneFailed');
        }
    }

    private showSnapshot({text, top, truncated}: TmuxPaneSnapshot): void {
        this.output.textContent = text;
        this.status.textContent = this.t(text.trim() ? (truncated ? 'terminal.copyPaneLimited' : 'terminal.copySelect') : 'terminal.copyEmpty');
        this.output.scrollTop = top * (parseFloat(getComputedStyle(this.output).lineHeight) || 0);
        this.bottom.disabled = !text.trim();
    }

    private selection(): string {
        const selection = document.getSelection();
        return selection && this.output.contains(selection.anchorNode) && this.output.contains(selection.focusNode)
            ? selection.toString() : '';
    }

    private async copySelection(): Promise<void> {
        const text = this.selection();
        if (!text) return;
        const selected = document.getSelection(), range = selected?.getRangeAt(0).cloneRange();
        const listener = this.selectionListener;
        const operationId = this.newId?.(), started = performance.now();
        const copied = await copyText(text, this.dialog);
        if (this.dialog.open && this.selectionListener === listener) {
            if (!copied && range) {selected?.removeAllRanges(); selected?.addRange(range);}
            this.status.textContent = this.t(copied ? 'terminal.copyDone' : 'terminal.copyFailed');
        }
        const fields = {operationId, stage: 'clipboard', result: copied ? 'success' : 'failure',
            durationMs: Math.round(performance.now() - started)};
        if (copied) console.debug('terminal.copy', fields);
        else console.warn('terminal.copy', {...fields, code: 'TERMINAL_CLIPBOARD_UNAVAILABLE'});
    }

    hide(restoreFocus = false): void {
        if (!this.dialog.open) return;
        this.selectionListener?.abort();
        if (this.selection()) document.getSelection()?.removeAllRanges();
        this.dialog.close();
        this.output.textContent = '';
        if (restoreFocus) this.origin?.focus({preventScroll: true});
        this.origin = undefined;
    }

    destroy(): void {this.hide(); this.dialog.remove();}
}

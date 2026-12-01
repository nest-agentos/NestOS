import type {TmuxPaneSnapshot} from './tmux-tabs';

export const TOUCH_HISTORY_ROWS = 600;
const LINE_HEIGHT = 1.2;

/** A read-only pane snapshot, scrolled by the browser once it is visible. */
export class TerminalPaneHistory {
    private readonly root = document.createElement('div');
    private readonly status = document.createElement('span');
    private readonly output = document.createElement('pre');
    private request?: {lines: number; snapshot?: TmuxPaneSnapshot};
    private lineHeight = 0;

    constructor(private readonly screen: HTMLElement, private readonly read: () => Promise<TmuxPaneSnapshot>,
        private readonly t: (key: string) => string, private readonly newId?: () => string) {
        const toolbar = document.createElement('div'), close = document.createElement('button');
        close.type = 'button';
        close.textContent = t('terminal.tmuxLive');
        close.onclick = () => this.hide();
        this.root.className = 'terminal-widget__pane-history';
        this.root.hidden = true;
        toolbar.className = 'terminal-widget__copy-toolbar';
        this.status.setAttribute('role', 'status');
        this.output.className = 'terminal-widget__copy-output';
        this.output.tabIndex = 0;
        this.output.setAttribute('aria-label', t('terminal.tmuxHistory'));
        toolbar.append(this.status, close);
        this.root.append(toolbar, this.output);
        screen.append(this.root);
    }

    scroll(lines: number, fontSize: number): void {
        if (this.request) {
            if (this.request.snapshot) this.output.scrollTop += lines * this.lineHeight;
            else this.request.lines = Math.max(-TOUCH_HISTORY_ROWS, Math.min(0, this.request.lines + lines));
        } else if (lines < 0) {
            const request = this.request = {lines};
            this.lineHeight = fontSize * LINE_HEIGHT;
            this.output.style.fontSize = fontSize + 'px';
            this.output.style.lineHeight = this.lineHeight + 'px';
            this.output.hidden = true;
            this.root.hidden = false;
            this.status.textContent = this.t('terminal.copyPaneLoading');
            void this.load(request);
        }
    }

    private async load(request: NonNullable<TerminalPaneHistory['request']>): Promise<void> {
        const operationId = this.newId?.(), started = performance.now();
        try {
            const snapshot = await this.read();
            if (this.request !== request) return;
            request.snapshot = snapshot;
            this.output.textContent = snapshot.text;
            this.output.hidden = false;
            this.screen.classList.add('terminal-widget__screen--history');
            this.output.scrollTop = Math.max(0, snapshot.top + request.lines) * this.lineHeight;
            this.status.textContent = this.t(snapshot.truncated ? 'terminal.tmuxHistoryLimited' : 'terminal.tmuxHistory');
            console.debug('terminal.pane-history', {operationId, stage: 'render', result: 'success',
                size: snapshot.text.length, truncated: snapshot.truncated, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (this.request !== request) return;
            this.status.textContent = error instanceof Error ? error.message : this.t('terminal.tmuxHistoryFailed');
            const code = (error as {code?: unknown})?.code;
            console.warn('terminal.pane-history', {operationId, stage: 'capture', result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TERMINAL_HISTORY_CAPTURE_FAILED',
                durationMs: Math.round(performance.now() - started)});
        }
    }

    snapshot(): TmuxPaneSnapshot | undefined {
        const snapshot = this.request?.snapshot;
        return snapshot && {...snapshot, top: Math.floor(this.output.scrollTop / this.lineHeight)};
    }

    hide(): boolean {
        if (!this.request) return false;
        this.request = undefined;
        this.root.hidden = true;
        this.screen.classList.remove('terminal-widget__screen--history');
        this.output.textContent = '';
        return true;
    }

    destroy(): void {this.hide(); this.root.remove();}
}

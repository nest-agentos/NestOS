import {TouchMomentum} from './touch-momentum';
import type {TmuxPaneHistoryPage, TmuxPaneSnapshot} from './tmux-tabs';

export const TOUCH_HISTORY_ROWS = 600;
const LINE_HEIGHT = 1.2;
const MAX_HISTORY_CHARACTERS = 4 * 1024 * 1024;
type HistoryView = {lines: number; page?: TmuxPaneHistoryPage; size: number; loading?: boolean; paused?: boolean; forward?: (lines: number) => void};

/** A read-only pane snapshot, scrolled by the browser once it is visible. */
export class TerminalPaneHistory {
    private readonly root = document.createElement('div');
    private readonly status = document.createElement('span');
    private readonly output = document.createElement('pre');
    readonly momentum = new TouchMomentum(this.output);
    private readonly older = document.createElement('button');
    private readonly latest = document.createElement('button');
    private request?: HistoryView;
    private lineHeight = 0;

    constructor(private readonly screen: HTMLElement, menuAnchor: HTMLElement,
        private readonly read: (before?: string) => Promise<TmuxPaneHistoryPage>,
        private readonly t: (key: string) => string, private readonly newId?: () => string) {
        this.menuAction(menuAnchor, this.older, t('terminal.tmuxHistoryOlder'), () => void this.loadOlder());
        this.menuAction(menuAnchor, this.latest, t('terminal.tmuxHistoryLatest'), () => {
            if (this.request && !this.request.loading) void this.load(this.request, true);
        });
        this.root.className = 'terminal-widget__pane-history';
        this.root.hidden = true;
        this.status.className = 'terminal-widget__pane-history-notice';
        this.status.setAttribute('role', 'status');
        this.output.className = 'terminal-widget__copy-output';
        this.output.tabIndex = 0;
        this.output.hidden = true;
        this.output.setAttribute('aria-label', t('terminal.tmuxHistory'));
        this.output.addEventListener('touchstart', () => this.momentum.stop(), {passive: true});
        this.output.addEventListener('wheel', () => this.momentum.stop(), {passive: true});
        this.output.addEventListener('scroll', () => {
            if (!this.request?.paused && this.output.scrollTop <= this.output.clientHeight * 2) void this.loadOlder();
        }, {passive: true});
        this.root.append(this.status, this.output);
        screen.append(this.root);
    }

    private menuAction(anchor: HTMLElement, button: HTMLButtonElement, label: string, action: () => void): void {
        button.className = 'terminal-widget__menu-item';
        button.type = 'button';
        button.textContent = label;
        button.hidden = true;
        button.onclick = () => {
            const menu = button.closest('details');
            if (menu) menu.open = false;
            action();
        };
        anchor.before(button);
    }

    get active(): boolean {return !!this.request;}

    scroll(lines: number, fontSize: number, forward?: (lines: number) => void): boolean {
        // A failed first read owns no page. A new gesture must use its own offset and callback.
        if (this.request && !this.request.loading && !this.request.page) this.hide();
        if (this.request) {
            if (this.request.page?.alternateScreen) return false;
            if (this.request.page) this.output.scrollTop += lines * this.lineHeight;
            else this.request.lines = Math.max(-TOUCH_HISTORY_ROWS, Math.min(0, this.request.lines + lines));
        } else if (lines < 0) {
            const request = this.request = {lines, size: 0, forward};
            this.lineHeight = fontSize * LINE_HEIGHT;
            this.output.style.fontSize = fontSize + 'px';
            this.output.style.lineHeight = this.lineHeight + 'px';
            this.output.hidden = true;
            this.root.hidden = false;
            this.older.hidden = true;
            this.latest.hidden = false;
            void this.load(request);
        } else return false;
        return true;
    }

    private async load(request: HistoryView, latest = false): Promise<void> {
        this.setLoading(request, true);
        this.status.textContent = '';
        const operationId = this.newId?.(), started = performance.now();
        try {
            const snapshot = await this.read();
            if (this.request !== request) return;
            this.renderPage(request, snapshot, latest);
            if (snapshot.alternateScreen && request.lines) request.forward?.(request.lines);
            console.debug('terminal.pane-history', {operationId, stage: latest ? 'refresh' : 'render', result: 'success',
                size: snapshot.text.length, truncated: snapshot.truncated, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (this.request !== request) return;
            this.status.textContent = error instanceof Error ? error.message : this.t('terminal.tmuxHistoryFailed');
            const code = (error as {code?: unknown})?.code;
            console.warn('terminal.pane-history', {operationId, stage: latest ? 'refresh' : 'capture', result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TERMINAL_HISTORY_CAPTURE_FAILED',
                durationMs: Math.round(performance.now() - started)});
        } finally {
            request.forward = undefined;
            if (this.request === request) this.setLoading(request, false);
        }
    }

    private async loadOlder(): Promise<void> {
        const request = this.request, before = request?.page?.before;
        if (!request || !before || request.loading || this.output.hidden) return;
        this.setLoading(request, true);
        this.status.textContent = '';
        const operationId = this.newId?.(), started = performance.now();
        try {
            const page = await this.read(before);
            if (this.request !== request) return;
            this.prependPage(request, page);
            console.debug('terminal.pane-history', {operationId, stage: 'prepend', result: 'success',
                size: page.text.length, truncated: page.truncated, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            if (this.request !== request) return;
            const code = (error as {code?: unknown})?.code;
            request.paused = true;
            this.older.hidden = code === 'ECONFLICT';
            this.status.textContent = this.t(code === 'ECONFLICT' ? 'terminal.tmuxHistoryChanged' : 'terminal.tmuxHistoryOlderFailed');
            console.warn('terminal.pane-history', {operationId, stage: 'read-older', result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TERMINAL_HISTORY_CAPTURE_FAILED',
                durationMs: Math.round(performance.now() - started)});
        } finally {
            if (this.request === request) this.setLoading(request, false);
        }
    }

    private setLoading(request: HistoryView, loading: boolean): void {
        request.loading = loading;
        this.root.setAttribute('aria-busy', String(loading));
        this.older.disabled = loading;
        this.latest.disabled = loading;
    }

    private renderPage(request: HistoryView, page: TmuxPaneHistoryPage, latest: boolean): void {
        request.page = page;
        request.size = page.text.length;
        request.paused = false;
        const program = !!page.alternateScreen;
        this.root.hidden = program;
        this.output.textContent = program ? '' : page.text;
        this.output.hidden = program;
        this.screen.classList.toggle('terminal-widget__screen--history', !program);
        this.output.scrollTop = latest ? this.output.scrollHeight : Math.max(0, page.top + request.lines) * this.lineHeight;
        if (program || latest) this.momentum.stop();
        else this.momentum.resume();
        this.latest.hidden = program;
        this.updateOlderControl(page);
    }

    private prependPage(request: HistoryView, page: TmuxPaneHistoryPage): void {
        request.paused = false;
        if (request.size + page.text.length > MAX_HISTORY_CHARACTERS) {
            request.page = {...page, before: undefined, truncated: true};
            this.older.hidden = true;
            this.status.textContent = this.t('terminal.tmuxHistoryLimitReached');
            return;
        }
        const top = this.output.scrollTop, priorHeight = this.output.scrollHeight;
        this.output.prepend(document.createTextNode(page.text));
        this.output.scrollTop = top + this.output.scrollHeight - priorHeight;
        request.page = page;
        request.size += page.text.length;
        this.updateOlderControl(page);
    }

    private updateOlderControl(page: TmuxPaneHistoryPage): void {
        this.older.hidden = this.output.hidden || !page.before;
        this.status.textContent = '';
    }

    snapshot(): TmuxPaneSnapshot | undefined {
        const page = this.request?.page;
        return page && !this.output.hidden ? {text: this.output.textContent ?? '', truncated: page.truncated,
            top: Math.floor(this.output.scrollTop / this.lineHeight)} : undefined;
    }

    hide(): boolean {
        if (!this.request) return false;
        this.momentum.stop();
        this.request = undefined;
        this.root.hidden = true;
        this.older.hidden = true;
        this.latest.hidden = true;
        this.screen.classList.remove('terminal-widget__screen--history');
        this.output.hidden = true;
        this.output.textContent = '';
        return true;
    }

    destroy(): void {this.hide(); this.older.remove(); this.latest.remove(); this.root.remove();}
}

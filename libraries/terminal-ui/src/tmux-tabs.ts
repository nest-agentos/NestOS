import {isTransportInterrupted} from './transport-error';

export interface TmuxWindow { id: string; index: number; name: string; active: boolean; applicationWheel?: boolean }
export interface TmuxPaneSnapshot {text: string; top: number; truncated: boolean}
export interface TmuxPaneHistoryPage extends TmuxPaneSnapshot {before?: string; alternateScreen?: 'application'}
export interface TmuxPort {
    listWindows(): Promise<TmuxWindow[]>;
    selectWindow(id: string): Promise<void>;
    scrollHistory?(lines: number): Promise<void>;
    capturePane?(historyRows?: number): Promise<TmuxPaneSnapshot>;
    readPaneHistory?(before?: string): Promise<TmuxPaneHistoryPage>;
}

export class TmuxTabs {
    private timer?: ReturnType<typeof setTimeout>;
    private visible = false;
    private busy = false;
    private readInterrupted = false;
    private wheelGeneration = 0;
    private wheelEnabled = false;
    private selected?: string;
    private pending?: string;
    private selection?: {result: Promise<boolean>; finish: (ok: boolean) => void};
    private fingerprint = '';
    private readonly strip = document.createElement('div');
    private readonly select = document.createElement('select');
    private readonly observer?: ResizeObserver;

    constructor(private readonly root: HTMLElement, private readonly service: TmuxPort, label: string,
        private readonly error: (error: unknown) => void, private readonly onSelect?: () => void,
        private readonly beforeSelect?: () => Promise<void>) {
        this.strip.className = 'terminal-widget__window-strip';
        this.select.className = 'terminal-widget__window-select';
        this.select.setAttribute('aria-label', label);
        this.select.onchange = () => {
            const target = this.select.value;
            this.select.value = this.selected ?? '';
            if (target) this.pick(target);
        };
        if (typeof ResizeObserver !== 'undefined') this.observer = new ResizeObserver(this.syncOverflow);
    }

    setVisible(visible: boolean): void {
        if (this.visible === visible) return;
        this.visible = visible;
        this.invalidateWheel();
        clearTimeout(this.timer);
        if (!visible) { this.pending = undefined; this.observer?.disconnect(); }
        if (visible) { this.observer?.observe(this.root); this.syncOverflow(); void this.refresh(); }
    }

    switchWindow(step: -1 | 1): void {
        const current = Array.from(this.select.options).findIndex(option => option.value === (this.pending ?? this.selected));
        const next = this.select.options.item(current + step);
        if (current !== -1 && next) this.requestSelection(next.value);
    }

    get applicationWheel(): boolean {return this.visible && !this.selection && this.wheelEnabled;}

    invalidateWheel(): void {this.wheelEnabled = false; this.wheelGeneration++;}

    waitForSelection(): Promise<boolean> | undefined {return this.selection?.result;}

    private requestSelection(id: string): void {
        if (!this.visible) return;
        this.invalidateWheel();
        if (!this.selection) {
            let finish!: (ok: boolean) => void;
            const result = new Promise<boolean>(resolve => {finish = resolve;});
            this.selection = {result, finish};
        }
        void this.refresh(id);
    }

    private async refresh(target?: string): Promise<void> {
        if (!this.visible) return;
        if (this.busy) { if (target !== undefined) this.pending = target; return; }
        clearTimeout(this.timer);
        this.busy = true;
        let selected = target === undefined || target === this.selected;
        try {
            if (target !== undefined && target !== this.selected) {
                await this.beforeSelect?.();
                if (this.visible) {await this.service.selectWindow(target); selected = true;}
            }
            if (this.visible) await this.refreshWindows();
        } catch (error) { if (this.visible) this.error(error); }
        finally {
            this.busy = false;
            const pending = this.pending;
            this.pending = undefined;
            if (this.visible && pending !== undefined) void this.refresh(pending);
            else {
                this.selection?.finish(this.visible && selected); this.selection = undefined;
                if (this.visible) this.timer = setTimeout(() => void this.refresh(), 15000);
            }
        }
    }

    private async refreshWindows(): Promise<void> {
        const started = performance.now();
        try {
            const generation = this.wheelGeneration;
            const windows = await this.service.listWindows();
            if (generation === this.wheelGeneration) this.wheelEnabled = !!windows.find(window => window.active)?.applicationWheel;
            this.render(windows);
            this.readInterrupted = false;
        } catch (error) {
            this.invalidateWheel();
            if (!isTransportInterrupted(error)) throw error;
            if (this.readInterrupted || !this.visible) return;
            this.readInterrupted = true;
            const {code, clientRequestId, requestId} = error as {code?: string; clientRequestId?: string; requestId?: string};
            console.warn('terminal.tmux.windows', {stage: 'list', result: 'retrying', code, clientRequestId, requestId,
                durationMs: Math.round(performance.now() - started)});
        }
    }

    private render(windows: TmuxWindow[]): void {
        if (!this.visible) return;
        const fingerprint = JSON.stringify(windows);
        if (this.fingerprint === fingerprint) return;
        this.fingerprint = fingerprint;
        this.selected = windows.find(window => window.active)?.id;
        if (windows.length <= 1) {
            this.select.replaceChildren();
            this.root.replaceChildren();
            return;
        }
        const existing = new Map(Array.from(this.strip.querySelectorAll('button'), button => [button.dataset.id, button]));
        const next = windows.map(window => this.windowButton(window, existing.get(window.id)));
        next.forEach((button, index) => {
            if (this.strip.children[index] !== button) this.strip.insertBefore(button, this.strip.children[index] ?? null);
        });
        while (this.strip.children.length > next.length) this.strip.lastElementChild?.remove();
        this.select.replaceChildren(...windows.map(window => new Option(window.index + ' ' + window.name, window.id)));
        this.select.value = this.selected ?? '';
        if (!this.root.contains(this.strip)) this.root.replaceChildren(this.strip, this.select);
        this.syncOverflow();
    }

    private readonly syncOverflow = () => {
        if (!this.visible || !this.root.contains(this.strip)) return;
        const width = this.root.clientWidth;
        const overflow = width > 0 && this.strip.offsetWidth > width;
        if (this.root.dataset.overflow !== String(overflow)) this.root.dataset.overflow = String(overflow);
    };

    private pick(id: string): void {
        this.requestSelection(id);
        this.onSelect?.();
    }

    private windowButton(window: TmuxWindow, button = document.createElement('button')): HTMLButtonElement {
        button.type = 'button';
        button.dataset.id = window.id;
        button.textContent = window.index + ' ' + window.name;
        button.setAttribute('aria-pressed', String(window.active));
        button.onclick = () => this.pick(window.id);
        return button;
    }
}

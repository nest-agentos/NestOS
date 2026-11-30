export interface TmuxWindow { id: string; index: number; name: string; active: boolean }
export interface TmuxPort {
    listWindows(): Promise<TmuxWindow[]>;
    selectWindow(id: string): Promise<void>;
}

export class TmuxTabs {
    private timer?: ReturnType<typeof setTimeout>;
    private visible = false;
    private busy = false;
    private selected?: string;
    private pending?: string;
    private fingerprint = '';

    constructor(private readonly root: HTMLElement, private readonly service: TmuxPort,
        private readonly error: (error: unknown) => void, private readonly onSelect?: () => void) {}

    setVisible(visible: boolean): void {
        if (this.visible === visible) return;
        this.visible = visible;
        clearTimeout(this.timer);
        if (!visible) this.pending = undefined;
        if (visible) void this.refresh();
    }

    private async refresh(target?: string): Promise<void> {
        if (!this.visible) return;
        if (this.busy) { if (target !== undefined) this.pending = target; return; }
        clearTimeout(this.timer);
        this.busy = true;
        try {
            if (target !== undefined && target !== this.selected) await this.service.selectWindow(target);
            if (this.visible) this.render(await this.service.listWindows());
        } catch (error) { if (this.visible) this.error(error); }
        finally {
            this.busy = false;
            const pending = this.pending;
            this.pending = undefined;
            if (this.visible) this.timer = setTimeout(() => void this.refresh(pending), pending === undefined ? 3000 : 0);
        }
    }

    private render(windows: TmuxWindow[]): void {
        if (!this.visible) return;
        const fingerprint = JSON.stringify(windows);
        if (this.fingerprint === fingerprint) return;
        this.fingerprint = fingerprint;
        this.selected = windows.find(window => window.active)?.id;
        if (windows.length <= 1) {
            this.root.replaceChildren();
            return;
        }
        const existing = new Map(Array.from(this.root.querySelectorAll('button'), button => [button.dataset.id, button]));
        const next = windows.map(window => this.windowButton(window, existing.get(window.id)));
        next.forEach((button, index) => {
            if (this.root.children[index] !== button) this.root.insertBefore(button, this.root.children[index] ?? null);
        });
        while (this.root.children.length > next.length) this.root.lastElementChild?.remove();
        const activeBtn = next.find(button => button.getAttribute('aria-pressed') === 'true');
        activeBtn?.scrollIntoView?.({block: 'nearest', inline: 'nearest'});
    }

    private windowButton(window: TmuxWindow, button = document.createElement('button')): HTMLButtonElement {
        button.type = 'button';
        button.dataset.id = window.id;
        button.textContent = window.index + ' ' + window.name;
        button.setAttribute('aria-pressed', String(window.active));
        button.onclick = () => { void this.refresh(window.id); this.onSelect?.(); };
        return button;
    }
}

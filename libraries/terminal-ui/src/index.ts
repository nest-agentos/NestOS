import {CommandPanel, type CommandStore} from './commands';
import type {Terminal} from '@xterm/xterm';
import type {FitAddon} from '@xterm/addon-fit';
import {TerminalInput, type InputHistory} from './input';
import {TmuxTabs, type TmuxPort} from './tmux-tabs';
import {TerminalSearch} from './search';
import {attachSmartCopyPasteKeys, bindContextCopyPaste, readClipboardText, readStoredNumber, registerWebLinks, writeStoredValue} from './addons';

export interface TerminalSession {
    readonly tmux?: TmuxPort;
    readonly inputHistory?: InputHistory;
    readOutput(cursor: number): Promise<{output:string;cursor:number;truncated:boolean;exited:boolean;exitCode:number|null}>;
    sendInput(data:string): Promise<void>;
    resizeTerminal(cols:number, rows:number): Promise<void>;
    dispose(): Promise<void>;
}
export interface TerminalPort { openTerminal(): Promise<TerminalSession> }
export interface TerminalToolbarHost {
    readonly statusSlot: HTMLElement;
    readonly actionsSlot: HTMLElement;
}
export interface TerminalWidgetOptions {
    readonly toolbarHost?: TerminalToolbarHost;
    readonly sessionLabel?: string;
    readonly onSessionClick?: () => void;
}
export type {CommandStore, SavedCommand} from './commands';
const arrows: Record<string, string> = {up: 'A', down: 'B', right: 'C', left: 'D'};
const arrowLabels = {up: '↑', down: '↓', left: '←', right: '→'};
const FONT_SIZE_KEY = 'nestos.terminal.fontSize';
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 20;
const DEFAULT_FONT_SIZE = 13;

function escapeHTML(value:string):string {
    return value.replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]!));
}

/** The editor owns only its terminal lease; it never replays input after failure. */
export class TerminalWidget {
    private terminal?: Terminal;
    private fit?: FitAddon;
    private session?: TerminalSession;
    private observer?: ResizeObserver;
    private timer?: ReturnType<typeof setTimeout>;
    private inputTimer?: ReturnType<typeof setTimeout>;
    private pendingInput = '';
    private inputTail = Promise.resolve();
    private cursor = 0;
    private closed = false;
    private active = false;
    private opening = false;
    private visible = true;
    private reading?: TerminalSession;
    private tmuxTabs?: TmuxTabs;
    private input?: TerminalInput;
    private search?: TerminalSearch;
    private recent: string[] = [];
    private panel?: CommandPanel;
    private ctrl = false;
    private alt = false;
    private keysOpen = false;
    private composerOpen = false;
    private fullscreen = false;
    private fontSize = readStoredNumber(FONT_SIZE_KEY, DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE);
    private releaseContextMenu?: () => void;
    private releaseViewport?: () => void;
    private toolbarEl?: HTMLElement;
    private statusEl?: HTMLElement;
    private windowsEl?: HTMLElement;
    private actionsEl?: HTMLElement;

    constructor(
        private readonly container: HTMLElement,
        private readonly service: TerminalPort | undefined,
        private readonly translate: (key: string) => string,
        private readonly storage?: CommandStore,
        private readonly newId?: () => string,
        private readonly options?: TerminalWidgetOptions,
    ) {}

    async render(): Promise<void> {
        const hasCommands = Boolean(this.storage && this.newId);
        const showFullscreen = !this.options?.toolbarHost;
        const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
        this.keysOpen = coarse;
        this.composerOpen = coarse;
        const interactive = Boolean(this.options?.onSessionClick);
        const statusMarkup = interactive
            ? `<button class="terminal-widget__status terminal-widget__status--interactive" type="button" role="status" aria-live="polite" data-state="closed"></button>`
            : `<span class="terminal-widget__status" role="status" aria-live="polite" data-state="closed"></span>`;
        this.container.innerHTML = `<div class="terminal-widget">
            <div class="terminal-widget__toolbar">
                ${statusMarkup}
                <div class="terminal-widget__windows" role="group" aria-label="tmux"></div>
                <div class="terminal-widget__actions">
                    <div class="terminal-widget__quick-keys" role="group" aria-label="${escapeHTML(this.translate('terminal.keys'))}">
                        ${this.renderQuickKeys()}
                    </div>
                    ${hasCommands ? `<button class="terminal-widget__button" type="button" data-terminal="commands" aria-expanded="false">${escapeHTML(this.translate('terminal.commands'))}</button>` : ''}
                    <button class="terminal-widget__button" type="button" data-terminal="search" aria-expanded="false" title="${escapeHTML(this.translate('terminal.search'))}">${escapeHTML(this.translate('terminal.search'))}</button>
                    ${showFullscreen ? `<button class="terminal-widget__button" type="button" data-terminal="fullscreen" aria-pressed="false" title="${escapeHTML(this.translate('terminal.fullscreen'))}">${escapeHTML(this.translate('terminal.fullscreen'))}</button>` : ''}
                    <button class="terminal-widget__button terminal-widget__button--primary" type="button" data-terminal="open">${escapeHTML(this.translate('terminal.open'))}</button>
                    <details class="terminal-widget__more">
                        <summary class="terminal-widget__button" aria-label="${escapeHTML(this.translate('terminal.more'))}">⋯</summary>
                        <div class="terminal-widget__menu">
                            <div class="terminal-widget__zoom">
                                <button class="terminal-widget__button" type="button" data-terminal="zoom-out" aria-label="${escapeHTML(this.translate('terminal.zoomOut'))}">A-</button>
                                <span class="terminal-widget__font-size">${this.fontSize}px</span>
                                <button class="terminal-widget__button" type="button" data-terminal="zoom-in" aria-label="${escapeHTML(this.translate('terminal.zoomIn'))}">A+</button>
                            </div>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="paste" disabled>${escapeHTML(this.translate('terminal.paste'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="toggle-keys" aria-expanded="${coarse}">${escapeHTML(this.translate('terminal.keysShort'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="toggle-composer" aria-expanded="${coarse}">${escapeHTML(this.translate('terminal.composer'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="clear">${escapeHTML(this.translate('terminal.clear'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="close" disabled hidden>${escapeHTML(this.translate('terminal.close'))}</button>
                        </div>
                    </details>
                </div>
            </div>
            <div class="terminal-widget__search" hidden></div>
            <div class="terminal-widget__commands" hidden></div>
            <div class="terminal-widget__screen"></div>
            ${this.renderKeys()}
            <div class="terminal-widget__composer" data-collapsed="${!coarse}"></div></div>`;
        this.toolbarEl = this.container.querySelector<HTMLElement>('.terminal-widget__toolbar')!;
        this.statusEl = this.container.querySelector<HTMLElement>('.terminal-widget__status')!;
        this.windowsEl = this.container.querySelector<HTMLElement>('.terminal-widget__windows')!;
        this.actionsEl = this.container.querySelector<HTMLElement>('.terminal-widget__actions')!;
        if (interactive) this.statusEl.onclick = () => this.options?.onSessionClick?.();
        this.actionsEl.onclick = event => { event.stopPropagation(); this.handleClick(event); };
        this.syncToolbarMount();
        if (hasCommands) this.panel = new CommandPanel(this.container.querySelector('.terminal-widget__commands')!, this.storage!, this.translate, this.newId!, (value, execute) => this.insertCommand(value, execute), error => this.showError(error));
        this.input = new TerminalInput(this.container.querySelector('.terminal-widget__composer')!, this.translate,
            (value, remember) => this.submitInput(value, remember), () => this.recallInputs(), error => this.showError(error));
        this.search = new TerminalSearch(this.container.querySelector('.terminal-widget__search')!, () => this.terminal, this.translate, () => {
            this.actionsEl?.querySelector('[data-terminal="search"]')?.setAttribute('aria-expanded', 'false');
            this.resize();
            this.terminal?.focus();
        });
        const screen = this.container.querySelector<HTMLElement>('.terminal-widget__screen')!;
        this.releaseContextMenu = bindContextCopyPaste(screen, () => this.terminal, () => void this.pasteFromClipboard());
        screen.addEventListener('wheel', this.handleWheel, {passive: false});
        this.container.addEventListener('keydown', this.handleKeydown);
        document.addEventListener('visibilitychange', this.updateVisibility);
        this.bindVisualViewport();
        this.container.onclick = event => this.handleClick(event);
        if (this.service) await this.open();
        else { this.status(this.translate('terminal.unavailable'), 'error'); this.buttons(false); }
    }

    private syncToolbarMount(): void {
        if (!this.toolbarEl || !this.statusEl || !this.windowsEl || !this.actionsEl) return;
        const host = this.options?.toolbarHost;
        if (host && this.visible && !this.fullscreen && !this.closed) {
            host.statusSlot.replaceChildren(this.statusEl, this.windowsEl);
            host.actionsSlot.replaceChildren(this.actionsEl);
            this.toolbarEl.hidden = true;
            return;
        }
        if (this.statusEl.parentElement !== this.toolbarEl) this.toolbarEl.append(this.statusEl);
        if (this.windowsEl.parentElement !== this.toolbarEl) this.toolbarEl.append(this.windowsEl);
        if (this.actionsEl.parentElement !== this.toolbarEl) this.toolbarEl.append(this.actionsEl);
        this.toolbarEl.hidden = Boolean(host && !this.fullscreen);
    }

    private bindVisualViewport(): void {
        const viewport = typeof window !== 'undefined' ? window.visualViewport : null;
        if (!viewport) return;
        const update = () => {
            const inset = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
            this.container.querySelector<HTMLElement>('.terminal-widget')?.style.setProperty('--terminal-kb-inset', `${inset}px`);
            this.resize();
        };
        viewport.addEventListener('resize', update);
        this.releaseViewport = () => viewport.removeEventListener('resize', update);
    }

    private readonly handleWheel = (event: WheelEvent): void => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        this.adjustFontSize(event.deltaY < 0 ? 1 : -1);
    };

    private readonly handleKeydown = (event: KeyboardEvent): void => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
            event.preventDefault();
            this.toggleSearch(true);
        } else if (event.key === 'Escape' && event.shiftKey && this.fullscreen) {
            event.preventDefault();
            this.toggleFullscreen();
        }
    };

    private handleClick(event: MouseEvent): void {
        const target = event.target as HTMLElement;
        const details = this.actionsEl?.querySelector<HTMLDetailsElement>('.terminal-widget__more');
        if (details?.open && !target.closest('.terminal-widget__more')) details.open = false;
        const action = target.closest<HTMLElement>('[data-terminal]')?.dataset.terminal;
        if (!action) return;
        if (details?.open && action !== 'zoom-in' && action !== 'zoom-out') details.open = false;
        if (action === 'commands') void this.toggleCommands();
        else if (action === 'open') void this.open();
        else if (action === 'clear') this.terminal?.clear();
        else if (action === 'interrupt') this.enqueueInput('\x03');
        else if (action === 'close') void this.closeSession().catch(error => this.fail(error));
        else if (action === 'search') this.toggleSearch();
        else if (action === 'fullscreen') this.toggleFullscreen();
        else if (action === 'zoom-in') this.adjustFontSize(1);
        else if (action === 'zoom-out') this.adjustFontSize(-1);
        else if (action === 'paste') void this.pasteFromClipboard();
        else if (action === 'toggle-keys') this.toggleDrawer('keys');
        else if (action === 'toggle-composer') this.toggleDrawer('composer');
        else if (action === 'ctrl' || action === 'alt') {
            this[action] = !this[action]; this.updateModifiers(); this.terminal?.focus();
        } else if (action === 'escape' || action === 'tab') this.sendKey(action === 'escape' ? '\x1b' : '\t');
        else if (Object.hasOwn(arrows, action)) this.sendArrow(arrows[action]!);
    }

    private toggleSearch(forceOpen = false): void {
        if (!this.search) return;
        if (forceOpen) this.search.open();
        else this.search.toggle();
        this.actionsEl?.querySelector('[data-terminal="search"]')?.setAttribute('aria-expanded', String(this.search.isOpen()));
        this.resize();
    }

    private toggleFullscreen(): void {
        this.fullscreen = !this.fullscreen;
        this.container.querySelector('.terminal-widget')?.classList.toggle('terminal-widget--fullscreen', this.fullscreen);
        const btn = this.actionsEl?.querySelector<HTMLElement>('[data-terminal="fullscreen"]');
        if (btn) {
            btn.setAttribute('aria-pressed', String(this.fullscreen));
            btn.textContent = this.translate(this.fullscreen ? 'terminal.exitFullscreen' : 'terminal.fullscreen');
        }
        this.syncToolbarMount();
        this.resize();
        this.terminal?.focus();
    }

    private adjustFontSize(delta: number): void {
        const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, this.fontSize + delta));
        if (next === this.fontSize) return;
        this.fontSize = next;
        writeStoredValue(FONT_SIZE_KEY, String(next));
        const label = this.actionsEl?.querySelector('.terminal-widget__font-size');
        if (label) label.textContent = `${next}px`;
        if (this.terminal?.options) this.terminal.options.fontSize = next;
        this.resize();
    }

    private async toggleCommands(): Promise<void> {
        const panelEl = this.container.querySelector<HTMLElement>('.terminal-widget__commands');
        const btn = this.actionsEl?.querySelector<HTMLElement>('[data-terminal="commands"]');
        if (!panelEl || !this.panel) return;
        if (!panelEl.hidden) {
            panelEl.hidden = true;
            btn?.setAttribute('aria-expanded', 'false');
            this.resize();
            return;
        }
        await this.panel.show('commands');
        btn?.setAttribute('aria-expanded', String(!panelEl.hidden));
        this.resize();
    }

    private toggleDrawer(kind: 'keys' | 'composer'): void {
        if (kind === 'keys') {
            this.keysOpen = !this.keysOpen;
            this.container.querySelector<HTMLElement>('.terminal-widget__keys')?.setAttribute('data-collapsed', String(!this.keysOpen));
            this.actionsEl?.querySelector<HTMLElement>('[data-terminal="toggle-keys"]')?.setAttribute('aria-expanded', String(this.keysOpen));
        } else {
            this.composerOpen = !this.composerOpen;
            this.container.querySelector<HTMLElement>('.terminal-widget__composer')?.setAttribute('data-collapsed', String(!this.composerOpen));
            this.actionsEl?.querySelector<HTMLElement>('[data-terminal="toggle-composer"]')?.setAttribute('aria-expanded', String(this.composerOpen));
            if (this.composerOpen) this.input?.field.focus();
            else this.terminal?.focus();
        }
        this.resize();
    }

    setVisible(visible: boolean): void {
        this.visible = visible;
        this.syncToolbarMount();
        this.updateVisibility();
    }
    private readonly updateVisibility = (): void => {
        const visible = this.isVisible();
        this.tmuxTabs?.setVisible(visible && this.active);
        clearTimeout(this.timer);
        if (visible) { this.resize(); void this.poll(); }
    };
    private isVisible(): boolean {
        return this.visible && !document.hidden && !this.closed && !this.container.closest('[hidden]');
    }
    private async pasteFromClipboard(): Promise<void> {
        if (!this.active || !this.terminal) return;
        const text = await readClipboardText();
        if (text === null) {
            if (!this.composerOpen) this.toggleDrawer('composer');
            else this.input?.field.focus();
            return;
        }
        if (!text) return;
        this.resetModifiers();
        this.terminal.paste(text);
        this.terminal.focus();
    }

    private renderQuickKeys(): string {
        const keyBtn = (key: string, label: string, pressed = false) =>
            `<button class="terminal-widget__button terminal-widget__quick-key" type="button" data-terminal="${key}" disabled aria-label="${escapeHTML(this.translate('terminal.key.' + key))}" title="${escapeHTML(this.translate('terminal.key.' + key))}" ${pressed ? 'aria-pressed="false"' : ''}>${label}</button>`;
        return `${keyBtn('up', '↑')}${keyBtn('down', '↓')}${keyBtn('left', '←')}${keyBtn('right', '→')}` +
            `${keyBtn('tab', 'Tab')}${keyBtn('escape', 'Esc')}${keyBtn('ctrl', 'Ctrl', true)}` +
            `<button class="terminal-widget__button terminal-widget__quick-key" type="button" data-terminal="interrupt" disabled title="${escapeHTML(this.translate('terminal.interrupt'))}">Ctrl+C</button>`;
    }

    private renderKeys(): string {
        const button = (key: string, label: string, pressed = false) =>
            `<button class="terminal-widget__button" type="button" data-terminal="${key}" disabled aria-label="${escapeHTML(this.translate('terminal.key.' + key))}" ${pressed ? 'aria-pressed="false"' : ''}>${label}</button>`;
        const paste = `<button class="terminal-widget__button" type="button" data-terminal="paste" disabled>${escapeHTML(this.translate('terminal.paste'))}</button>`;
        return `<div class="terminal-widget__keys" role="group" aria-label="${escapeHTML(this.translate('terminal.keys'))}" data-collapsed="${!this.keysOpen}">
            ${paste}${button('ctrl', 'Ctrl', true)}${button('alt', 'Alt', true)}${button('escape', 'Esc')}${button('tab', 'Tab')}
            ${Object.entries(arrowLabels).map(([key, label]) => button(key, label)).join('')}</div>`;
    }
    private updateModifiers(): void {
        const roots = this.actionsEl && !this.container.contains(this.actionsEl) ? [this.container, this.actionsEl] : [this.container];
        for (const key of ['ctrl', 'alt'] as const) {
            for (const root of roots) {
                for (const button of root.querySelectorAll(`[data-terminal="${key}"]`)) {
                    button.setAttribute('aria-pressed', String(this[key]));
                }
            }
        }
    }
    private resetModifiers(): void {
        this.ctrl = this.alt = false;
        this.updateModifiers();
    }
    private sendKey(data: string): void {
        this.enqueueInput(this.keyInput(data)); this.terminal?.focus();
    }
    private keyInput(data: string): string {
        const {ctrl, alt} = this;
        this.resetModifiers();
        if (data.length !== 1) return data;
        const code = data.toUpperCase().charCodeAt(0);
        const control = ctrl && (data === ' ' || data === '?' || (data.charCodeAt(0) < 128 && code >= 64 && code <= 95));
        const key = control ? String.fromCharCode(data === '?' ? 127 : code & 31) : data;
        return alt ? '\x1b' + key : key;
    }
    private sendArrow(key: string): void {
        const modifier = 1 + Number(this.alt) * 2 + Number(this.ctrl) * 4;
        this.resetModifiers();
        const prefix = modifier > 1 ? `\x1b[1;${modifier}` : this.terminal?.modes?.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
        this.sendKey(prefix + key);
    }
    private async open(): Promise<void> {
        if (!this.service || this.closed || this.opening || this.active) return;
        this.opening = true; this.buttons(false); this.status(this.translate('terminal.connecting'), 'connecting');
        try {
            await this.closeSession();
            const [{Terminal}, {FitAddon}] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
            if (this.closed) return;
            const session = await this.service.openTerminal();
            if (this.closed) { await session.dispose(); return; }
            this.session = session; this.cursor = 0;
            this.terminal?.dispose();
            this.terminal = new Terminal({
                cursorBlink: true, scrollback: 3000, fontSize: this.fontSize, lineHeight: 1.2, allowProposedApi: false,
                theme: {background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff', selectionBackground: '#264f78'},
            });
            this.fit = new FitAddon(); this.terminal.loadAddon(this.fit);
            this.terminal.open(this.container.querySelector<HTMLElement>('.terminal-widget__screen')!);
            registerWebLinks(this.terminal);
            attachSmartCopyPasteKeys(this.terminal, () => void this.pasteFromClipboard());
            this.active = true;
            this.terminal.onData(data => this.enqueueInput(this.ctrl || this.alt ? this.keyInput(data) : data));
            this.observer = new ResizeObserver(this.updateVisibility);
            this.observer.observe(this.container.querySelector('.terminal-widget__screen')!);
            if (session.tmux && this.windowsEl) this.tmuxTabs = new TmuxTabs(this.windowsEl, session.tmux, error => this.showError(error), () => this.terminal?.focus());
            this.status(this.translate('terminal.connected'), 'connected');
            this.buttons(true); this.updateVisibility();
            if (this.isVisible()) {
                this.terminal.focus();
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => { if (!this.closed && this.isVisible()) { this.resize(); this.terminal?.focus(); } });
                }
            }
        } catch (error) { this.fail(error); }
        finally { this.opening = false; this.buttons(this.active); }
    }
    private resize(): void {
        if (!this.isVisible() || !this.active || !this.session || !this.terminal) return;
        const size = this.fit?.proposeDimensions();
        if (!size || size.cols < 2 || size.rows < 2) return;
        const cols = Math.min(500, size.cols), rows = Math.min(500, size.rows);
        if (cols === this.terminal.cols && rows === this.terminal.rows) return;
        this.terminal.resize(cols, rows);
        const session = this.session;
        void session.resizeTerminal(cols, rows).catch(error => { if (this.session === session && this.active) this.fail(error); });
    }
    private async submitInput(value: string, remember: boolean): Promise<void> {
        if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) throw new Error(this.translate('terminal.inputInvalid'));
        const session = this.session;
        if (!session || !this.active) throw new Error(this.translate('terminal.inputDisconnected'));
        const bracketed = this.terminal?.modes.bracketedPasteMode;
        if (!bracketed && /[\n\t]/.test(value)) throw new Error(this.translate('terminal.multilineUnavailable'));
        const data = bracketed ? '\x1b[200~' + value + '\x1b[201~\r' : value + '\r';
        if (new TextEncoder().encode(data).length > 16384) throw new Error(this.translate('terminal.inputInvalid'));
        clearTimeout(this.inputTimer);
        this.flushInput();
        const sending = this.inputTail.then(() => {
            if (this.session !== session || !this.active) throw new Error(this.translate('terminal.inputDisconnected'));
            return session.sendInput(data);
        });
        this.inputTail = sending.catch(error => { if (this.session === session) this.fail(error); });
        await sending;
        if (!remember) return;
        this.recent = [value, ...this.recent.filter(input => input !== value)].slice(0, 30);
        try { await session.inputHistory?.saveInput(value); }
        catch (error) { if (this.session === session) this.showError(error); }
    }
    private async recallInputs(): Promise<string[]> {
        const results = await Promise.allSettled([this.session?.inputHistory?.listInputs(), this.storage?.listHistory()]);
        for (const result of results) {
            if (result.status === 'rejected') this.showError(result.reason);
        }
        const saved = results.flatMap(result => result.status === 'fulfilled' ? result.value ?? [] : []);
        return this.recent = [...new Set([...this.recent, ...saved])].slice(0, 30);
    }
    private enqueueInput(data: string): void {
        if (!this.active) return;
        this.pendingInput += data;
        if (this.pendingInput.length > 65536) { this.pendingInput = ''; this.fail(new Error(this.translate('terminal.inputLimit'))); return; }
        if (!this.inputTimer) this.inputTimer = setTimeout(() => this.flushInput(), 20);
    }
    private flushInput(): void {
        this.inputTimer = undefined;
        const data = this.pendingInput, session = this.session; this.pendingInput = '';
        if (!data || !session || !this.active) return;
        this.inputTail = this.inputTail.then(async () => {
            let start = 0;
            while (start < data.length && this.active && this.session === session) {
                let end = Math.min(start + 2048, data.length);
                if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--;
                await session.sendInput(data.slice(start, end)); start = end;
            }
        }).catch(error => this.fail(error));
    }
    private async poll(): Promise<void> {
        const session = this.session;
        if (!this.active || !session || this.reading === session || !this.isVisible()) return;
        this.reading = session;
        try {
            const page = await session.readOutput(this.cursor);
            if (this.session !== session || !this.active || this.closed) return;
            this.cursor = page.cursor;
            if (page.truncated) { this.terminal?.reset(); this.status(this.translate('terminal.truncated'), 'error'); }
            if (page.output && this.terminal) await new Promise<void>(resolve => this.terminal!.write(page.output, resolve));
            if (this.session !== session || !this.active || this.closed) return;
            if (page.exited) {
                this.active = false; this.tmuxTabs?.setVisible(false); this.buttons(false);
                this.status(`${this.translate('terminal.exited')}: ${page.exitCode ?? '—'}`, 'closed'); return;
            }
            if (this.isVisible()) this.timer = setTimeout(() => void this.poll(), page.output.length >= 32768 ? 0 : 150);
        } catch (error) { if (this.session === session && !this.closed) this.fail(error); }
        finally { if (this.reading === session) this.reading = undefined; }
    }
    private insertCommand(command: string, execute: boolean): void {
        if (!this.active || !this.terminal) { this.showError(new Error(this.translate('terminal.commandNeedsSession'))); return; }
        if (/[\x00-\x08\x0b-\x1f\x7f]/.test(command)) { this.showError(new Error(this.translate('terminal.commandInvalidCharacters'))); return; }
        if (!this.terminal.modes.bracketedPasteMode) { this.showError(new Error(this.translate('terminal.pasteUnavailable'))); return; }
        this.resetModifiers();
        this.terminal.paste(command); if (execute) this.enqueueInput('\r'); this.terminal.focus();
    }
    private showError(error: unknown): void { this.status(`${this.translate('terminal.failed')}: ${error instanceof Error ? error.message : String(error)}`, 'error'); }
    private fail(error: unknown): void {
        if (this.closed) return;
        this.active = false; this.buttons(false);
        this.tmuxTabs?.setVisible(false);
        this.status(`${this.translate('terminal.failed')}: ${error instanceof Error ? error.message : String(error)}`, 'error');
    }
    private status(message: string, state: 'connected' | 'connecting' | 'error' | 'closed' = 'closed'): void {
        const status = this.statusEl;
        if (!status) return;
        const label = state === 'connected' && this.options?.sessionLabel ? `${this.options.sessionLabel} ▾` : message;
        status.textContent = label;
        status.title = message;
        status.dataset.state = state;
    }
    private buttons(active: boolean): void {
        this.input?.setActive(active);
        if (!active) this.resetModifiers();
        const roots = this.actionsEl && !this.container.contains(this.actionsEl) ? [this.container, this.actionsEl] : [this.container];
        for (const root of roots) {
            for (const button of root.querySelectorAll<HTMLButtonElement>('[data-terminal]')) {
                const action = button.dataset.terminal;
                if (action === 'open') button.hidden = active;
                if (action === 'close') button.hidden = !active;
                button.disabled = action === 'open' ? !this.service || active || this.opening :
                    action === 'clear' || action === 'toggle-keys' || action === 'toggle-composer' ||
                    action === 'search' || action === 'fullscreen' || action === 'zoom-in' || action === 'zoom-out' ? false :
                    action === 'commands' || action === 'history' ? !this.panel :
                    action === 'close' ? !this.session : !active;
            }
        }
    }
    private async closeSession(): Promise<void> {
        this.active = false; clearTimeout(this.timer); clearTimeout(this.inputTimer);
        this.tmuxTabs?.setVisible(false); this.tmuxTabs = undefined;
        this.windowsEl?.replaceChildren();
        this.resetModifiers();
        this.pendingInput = ''; this.inputTimer = undefined; this.observer?.disconnect();
        const session = this.session; this.session = undefined;
        await this.inputTail;
        await session?.dispose();
        if (!this.closed) { this.status(this.translate('terminal.closed'), 'closed'); this.buttons(false); }
    }
    async destroy(): Promise<void> {
        this.closed = true; this.container.onclick = null;
        if (this.actionsEl) this.actionsEl.onclick = null;
        if (this.statusEl) this.statusEl.onclick = null;
        this.syncToolbarMount();
        this.container.removeEventListener('keydown', this.handleKeydown);
        this.container.querySelector<HTMLElement>('.terminal-widget__screen')?.removeEventListener('wheel', this.handleWheel);
        this.releaseContextMenu?.();
        this.releaseViewport?.();
        document.removeEventListener('visibilitychange', this.updateVisibility);
        try { await this.closeSession(); }
        finally { this.terminal?.dispose(); }
    }
}

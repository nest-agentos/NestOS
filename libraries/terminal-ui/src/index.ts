import {CommandPanel, type CommandStore, type SavedCommandCatalog} from './commands';
import type {Terminal} from '@xterm/xterm';
import type {FitAddon} from '@xterm/addon-fit';
import {TerminalInput, type InputHistory, type TerminalDictationFactory} from './input';
import {TmuxTabs, type TmuxPaneHistoryPage, type TmuxPaneSnapshot, type TmuxPort} from './tmux-tabs';
import {TmuxHistory} from './tmux-history';
import {TerminalSearch} from './search';
import {TerminalCopyOutput} from './copy-output';
import {InputBatch} from './input-batch';
import {ScrollDiagnostics, type ScrollDiagnostic} from './scroll-diagnostics';
import {TerminalPaneHistory, TOUCH_HISTORY_ROWS} from './pane-history';
import {isTransportInterrupted} from './transport-error';
import {bindTextInputFallback, attachSmartCopyPasteKeys, bindContextCopyPaste, bindTerminalFocus, bindTmuxTouchScroll, forwardTerminalWheel, tracksWheel, readClipboardText, readStoredNumber, registerWebLinks, writeStoredValue} from './addons';

type OutputHint = {cursor: number; ended: boolean; chunk?: string};

/** xterm emits mouse, focus, device and color reports through the same channel as keystrokes. */
function isTerminalReport(data: string): boolean {
    return /^\x1b\[(?:<|M)/.test(data)
        || /^\x1b\[(?:[IO]|[?>][0-9;]+c)$/.test(data)
        || /^\x1b\](?:1[012]|4;\d+);rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}\x1b\\$/i.test(data);
}

export interface TerminalSession {
    readonly tmux?: TmuxPort;
    readonly inputHistory?: InputHistory;
    onOutput?(listener: (cursor: number, ended: boolean, startOffset?: number, chunk?: string) => void): Promise<() => void>;
    readOutput(cursor: number): Promise<{output:string;cursor:number;truncated:boolean;hasMore?:boolean;exited:boolean;exitCode:number|null}>;
    sendInput(data:string): Promise<void>;
    resizeTerminal(cols:number, rows:number): Promise<void>;
    dispose(): Promise<void>;
}
export interface TerminalPort { openTerminal(): Promise<TerminalSession> }
export interface TerminalToolbarHost {
    readonly statusSlot: HTMLElement;
    readonly actionsSlot: HTMLElement;
    readonly menuSlot?: HTMLElement;
    readonly dockControls?: (bar: HTMLElement) => () => void;
    readonly hostResizesViewport?: boolean;
    readonly keypadIcon?: string;
    readonly keyboardIcon?: string;
    readonly copyIcon?: string;
    readonly searchIcon?: string;
    readonly reconnectIcon?: string;
    readonly infoIcon?: string;
    readonly rememberInputIcon?: string;
}
export type {ScrollDiagnostic} from './scroll-diagnostics';
export interface TerminalWidgetOptions {
    readonly reportScroll?: (diagnostic: ScrollDiagnostic) => void | Promise<void>;
    readonly toolbarHost?: TerminalToolbarHost;
    readonly sessionLabel?: string;
    readonly onSessionClick?: () => void;
    readonly createDictation?: TerminalDictationFactory;
}
export type {CommandStore, SavedCommand} from './commands';
export type {TerminalDictationFactory} from './input';
const arrows: Record<string, string> = {up: 'A', down: 'B', right: 'C', left: 'D'};
const keyboardKey = ['keyboard', ''] as const;
const shortcutKeys = [
    ['escape', 'Esc'], ['left', '←'], ['up', '↑'], ['down', '↓'], ['right', '→'], ['enter', '↵'],
    ['copy', ''], ['paste', ''], ['tab', 'Tab'], ['ctrl', 'Ctrl'], ['alt', 'Alt'], ['backspace', '⌫'],
    ['jump-bottom', '⤓'], ['interrupt', '^C'],
    ['slash', '/'], ['dash', '-'], ['pipe', '|'], ['tilde', '~'], ['underscore', '_'], ['colon', ':'], ['equals', '='],
] as const;
type KeyButton = typeof keyboardKey | typeof shortcutKeys[number];
const keyCodes: Record<string, string> = {backspace: '\x7f', enter: '\r', escape: '\x1b', tab: '\t',
    slash: '/', dash: '-', pipe: '|', tilde: '~', underscore: '_', colon: ':', equals: '='};
const FONT_SIZE_KEY = 'nestos.terminal.fontSize';
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 20;
const DEFAULT_FONT_SIZE = 13;
const INPUT_CHUNK_UNITS = Math.floor(16384 / 3);
const AUTO_RECONNECT_COOLDOWN_MS = 15_000;
type OpenMode = 'initial' | 'manual' | 'automatic';

function escapeHTML(value:string):string {
    return value.replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]!));
}

function isExpiredView(error: unknown): boolean {
    const failure = error as {code?: string; viewReason?: string} | undefined;
    return failure?.code === 'ECAPABILITY' && typeof failure.viewReason === 'string';
}

/** The editor owns only its terminal lease; it never replays input after failure. */
export class TerminalWidget {
    private terminal?: Terminal;
    private fit?: FitAddon;
    private session?: TerminalSession;
    private observer?: ResizeObserver;
    private timer?: ReturnType<typeof setTimeout>;
    private resizeTimer?: ReturnType<typeof setTimeout>;
    private pendingInput?: InputBatch;
    private scrollDiagnostics?: ScrollDiagnostics;
    private inputTail = Promise.resolve();
    private cursor = 0;
    private closed = false;
    private active = false;
    private opening = false;
    private lastAutoReconnect = -Infinity;
    private closing?: Promise<void>;
    private visible = true;
    private reading?: TerminalSession;
    private outputWatch?: {stop?: () => void};
    private outputWatchFailed?: TerminalSession;
    private outputHint?: OutputHint;
    private outputRecovery?: {attempts: number; started: number; operationId?: string};
    private resizePending = false;
    private initialResize = true;
    private firstOutput?: {operationId?: string; started: number};
    private tmuxTabs?: TmuxTabs;
    private tmuxHistory?: TmuxHistory;
    private paneHistory?: TerminalPaneHistory;
    private input?: TerminalInput;
    private search?: TerminalSearch;
    private copyOutput?: TerminalCopyOutput;
    private capturePane?: () => Promise<TmuxPaneSnapshot>;
    private recent: string[] = [];
    private panel?: CommandPanel;
    private ctrl = false;
    private alt = false;
    private keysOpen = false;
    private releaseDock?: () => void;
    private composerOpen = false;
    private fullscreen = false;
    private fontSize = readStoredNumber(FONT_SIZE_KEY, DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE);
    private releaseContextMenu?: () => void;
    private releaseTouchScroll?: ReturnType<typeof bindTmuxTouchScroll>;
    private releaseScreenFocus?: () => void;
    private releaseViewport?: () => void;
    private toolbarEl?: HTMLElement;
    private statusEl?: HTMLButtonElement;
    private windowsEl?: HTMLElement;
    private actionsEl?: HTMLElement;
    private menuEl?: HTMLDetailsElement;
    private menuControls?: HTMLElement;

    constructor(
        private readonly container: HTMLElement,
        private readonly service: TerminalPort | undefined,
        private readonly translate: (key: string) => string,
        private readonly storage?: SavedCommandCatalog & Partial<Pick<CommandStore, 'listHistory'>>,
        private readonly newId?: () => string,
        private readonly options?: TerminalWidgetOptions,
    ) {}

    async render(): Promise<void> {
        const hasCommands = Boolean(this.storage && this.newId);
        const showFullscreen = !this.options?.toolbarHost;
        const search = escapeHTML(this.translate('terminal.search'));
        const keys = escapeHTML(this.translate('terminal.keysShort'));
        const reconnect = escapeHTML(this.translate('terminal.reconnect'));
        this.container.innerHTML = `<div class="terminal-widget">
            <div class="terminal-widget__toolbar">
                <button class="terminal-widget__status" type="button" aria-live="polite" data-state="closed"></button>
                <div class="terminal-widget__windows" role="group" aria-label="tmux"></div>
                <div class="terminal-widget__actions">
                    <button class="terminal-widget__button terminal-widget__keyboard-toggle" type="button" data-terminal="toggle-keys" aria-expanded="${this.keysOpen}" aria-label="${keys}" title="${keys}">${this.options?.toolbarHost?.keypadIcon ?? keys}</button>
                    <details class="terminal-widget__more">
                        <summary class="terminal-widget__button" aria-label="${escapeHTML(this.translate('terminal.more'))}">⋯</summary>
                        <div class="terminal-widget__menu">
                          <div class="terminal-widget__menu-controls">
                            <button class="terminal-widget__menu-item terminal-widget__icon-item" type="button" data-terminal="search" aria-expanded="false">${this.options?.toolbarHost?.searchIcon ?? ''}${search}</button>
                            <button class="terminal-widget__menu-item terminal-widget__icon-item terminal-widget__reconnect" type="button" data-terminal="open" data-connected="false">${this.options?.toolbarHost?.reconnectIcon ?? '↻'}${reconnect}</button>
                            ${this.renderConnectionInfo()}
                            <button class="terminal-widget__menu-item" type="button" data-terminal="tmux-history" hidden>${escapeHTML(this.translate('terminal.tmuxHistory'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="tmux-live" hidden>${escapeHTML(this.translate('terminal.tmuxLive'))}</button>
                            ${showFullscreen ? `<button class="terminal-widget__menu-item" type="button" data-terminal="fullscreen" aria-pressed="false">${escapeHTML(this.translate('terminal.fullscreen'))}</button>` : ''}
                            <div class="terminal-widget__zoom">
                                <button class="terminal-widget__button" type="button" data-terminal="zoom-out" aria-label="${escapeHTML(this.translate('terminal.zoomOut'))}">A-</button>
                                <span class="terminal-widget__font-size">${this.fontSize}px</span>
                                <button class="terminal-widget__button" type="button" data-terminal="zoom-in" aria-label="${escapeHTML(this.translate('terminal.zoomIn'))}">A+</button>
                            </div>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="paste" disabled>${escapeHTML(this.translate('terminal.paste'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="toggle-composer" aria-expanded="${this.composerOpen}">${escapeHTML(this.translate('terminal.composer'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="clear">${escapeHTML(this.translate('terminal.clear'))}</button>
                            <button class="terminal-widget__menu-item" type="button" data-terminal="close" disabled hidden>${escapeHTML(this.translate('terminal.close'))}</button>
                          </div>
                        </div>
                    </details>
                </div>
            </div>
            <div class="terminal-widget__status-message" hidden aria-hidden="true"></div>
            <div class="terminal-widget__search" hidden></div>
            <div class="terminal-widget__screen"></div>
            ${this.renderKeys()}
            <div class="terminal-widget__composer" data-collapsed="${!this.composerOpen}"></div></div>`;
        this.toolbarEl = this.container.querySelector<HTMLElement>('.terminal-widget__toolbar')!;
        this.statusEl = this.container.querySelector<HTMLButtonElement>('.terminal-widget__status')!;
        this.windowsEl = this.container.querySelector<HTMLElement>('.terminal-widget__windows')!;
        this.actionsEl = this.container.querySelector<HTMLElement>('.terminal-widget__actions')!;
        this.menuEl = this.actionsEl.querySelector<HTMLDetailsElement>('.terminal-widget__more')!;
        this.menuControls = this.menuEl.querySelector<HTMLElement>('.terminal-widget__menu-controls')!;
        this.statusEl.onclick = () => {
            if (this.statusEl?.dataset.state === 'expired') void this.open('manual');
            else this.options?.onSessionClick?.();
        };
        this.actionsEl.onclick = event => { event.stopPropagation(); this.handleClick(event); };
        this.menuControls.onclick = this.actionsEl.onclick;
        this.syncToolbarMount();
        if (hasCommands) this.panel = new CommandPanel(this.menuControls, this.container, this.storage!, this.translate,
            this.newId!, value => void this.runSavedCommand(value));
        this.input = new TerminalInput(this.container.querySelector('.terminal-widget__composer')!, this.translate,
            (value, remember) => this.submitInput(value, remember), () => this.recallInputs(), error => this.showError(error),
            this.options?.createDictation, this.options?.toolbarHost?.rememberInputIcon);
        this.search = new TerminalSearch(this.container.querySelector('.terminal-widget__search')!, () => this.terminal, this.translate, () => {
            this.menuControls?.querySelector('[data-terminal="search"]')?.setAttribute('aria-expanded', 'false');
            this.resize();
            this.focusForDesktop();
        });
        this.copyOutput = new TerminalCopyOutput(this.container, this.translate, this.newId);
        this.bindKeyboardButton();
        const screen = this.container.querySelector<HTMLElement>('.terminal-widget__screen')!;
        this.releaseScreenFocus = bindTerminalFocus(screen, () => this.active ? this.terminal : undefined);
        this.releaseContextMenu = bindContextCopyPaste(screen, () => this.terminal, () => void this.pasteFromClipboard());
        screen.addEventListener('wheel', this.handleWheel, {capture: true, passive: false});
        this.container.addEventListener('keydown', this.handleKeydown);
        document.addEventListener('visibilitychange', this.updateVisibility);
        this.bindVisualViewport();
        this.container.onclick = event => this.handleClick(event);
        if (this.service) await this.open();
        else { this.status(this.translate('terminal.unavailable'), 'error'); this.buttons(false); }
    }

    private bindKeyboardButton(): void {
        const keys = this.container.querySelector<HTMLElement>('.terminal-widget__keys')!;
        const preserveFocus = (event: PointerEvent) => {
            if (this.focusedInput() && (event.target as Element).closest('button[data-terminal]')) event.preventDefault();
        };
        keys.onpointerdown = preserveFocus;
        this.actionsEl!.onpointerdown = preserveFocus;
        this.container.addEventListener('focusin', this.updateKeyboardButton);
        this.container.addEventListener('focusout', this.handleInputBlur);
    }

    private focusedInput(): HTMLTextAreaElement | undefined {
        return [this.terminal?.textarea, this.input?.field].find(input => input === document.activeElement);
    }

    private readonly updateKeyboardButton = (): void => {
        const button = this.container.querySelector<HTMLButtonElement>('[data-terminal="keyboard"]');
        if (!button) return;
        const focused = !!this.focusedInput();
        const label = this.translate(focused ? 'terminal.hideKeyboard' : 'terminal.showKeyboard');
        if (!this.options?.toolbarHost?.keyboardIcon) button.textContent = label;
        button.setAttribute('aria-label', label);
        button.title = label;
        button.dataset.keyboardOpen = String(focused);
    };

    private readonly handleInputBlur = (): void => {queueMicrotask(this.updateKeyboardButton);};

    private toggleKeyboard(): void {
        const input = this.focusedInput();
        if (input) input.blur();
        else if (this.composerOpen) this.input?.field.focus();
        else if (this.active) this.terminal?.focus();
        this.updateKeyboardButton();
    }

    private focusForDesktop(): void {
        if (this.active && this.isVisible() && !window.matchMedia?.('(pointer: coarse)').matches) this.terminal?.focus();
    }

    private renderConnectionInfo(): string {
        const label = escapeHTML(this.translate('terminal.connectionInfo'));
        return `<details class="terminal-widget__info">
            <summary class="terminal-widget__menu-item">${this.options?.toolbarHost?.infoIcon ?? 'ⓘ'}${label}</summary>
            <div class="terminal-widget__info-content" aria-live="polite">
                <div class="terminal-widget__info-state"></div><div class="terminal-widget__info-error" hidden></div>
            </div>
        </details>`;
    }

    private syncKeyBar(): void {
        const bar = this.container.querySelector<HTMLElement>('.terminal-widget__keys');
        if (!bar) return;
        bar.dataset.collapsed = String(!this.keysOpen);
        if (this.keysOpen && this.visible && !this.closed && !this.fullscreen) {
            this.releaseDock ??= this.options?.toolbarHost?.dockControls?.(bar);
        } else {
            this.releaseDock?.();
            this.releaseDock = undefined;
        }
    }

    private syncToolbarMount(): void {
        this.syncKeyBar();
        if (!this.toolbarEl || !this.statusEl || !this.windowsEl || !this.actionsEl || !this.menuEl || !this.menuControls) return;
        const host = this.options?.toolbarHost;
        if (host && this.visible && !this.fullscreen && !this.closed) {
            host.statusSlot.replaceChildren(this.statusEl, this.windowsEl);
            host.actionsSlot.replaceChildren(this.actionsEl);
            if (host.menuSlot) {
                host.menuSlot.replaceChildren(this.menuControls);
                this.menuEl.hidden = true;
            }
            this.toolbarEl.hidden = true;
            return;
        }
        if (this.statusEl.parentElement !== this.toolbarEl) this.toolbarEl.append(this.statusEl);
        if (this.windowsEl.parentElement !== this.toolbarEl) this.toolbarEl.append(this.windowsEl);
        if (this.actionsEl.parentElement !== this.toolbarEl) this.toolbarEl.append(this.actionsEl);
        this.menuEl.querySelector('.terminal-widget__menu')?.append(this.menuControls);
        this.menuEl.hidden = false;
        this.toolbarEl.hidden = Boolean(host && !this.fullscreen);
    }

    private controlRoots(): HTMLElement[] {
        return [this.container, this.actionsEl, this.menuControls].filter((root, index, all): root is HTMLElement =>
            !!root && !all.slice(0, index).some(parent => parent?.contains(root)));
    }

    private bindVisualViewport(): void {
        const viewport = typeof window !== 'undefined' ? window.visualViewport : null;
        if (!viewport) return;
        const update = () => {
            const inset = this.options?.toolbarHost?.hostResizesViewport ? 0
                : Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
            this.container.querySelector<HTMLElement>('.terminal-widget')?.style.setProperty('--terminal-kb-inset', `${inset}px`);
            this.resize();
        };
        viewport.addEventListener('resize', update);
        this.releaseViewport = () => viewport.removeEventListener('resize', update);
    }

    private readonly handleWheel = (event: WheelEvent): void => {
        if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            this.adjustFontSize(event.deltaY < 0 ? 1 : -1);
            return;
        }
        const terminal = this.terminal, element = terminal?.element;
        if (!event.isTrusted || !event.deltaY || event.shiftKey || !this.active || !this.paneHistory
            || !terminal || !element?.contains(event.target as Node)) return;
        const scale = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? this.fontSize * 1.2
            : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 1 / terminal.rows : 1;
        const lines = Math.sign(event.deltaY) * Math.max(1, Math.round(Math.min(64, Math.abs(event.deltaY) / scale)));
        if (!this.scrollPaneHistory(lines, pending => forwardTerminalWheel(element, event, pending))) return;
        event.preventDefault();
        event.stopPropagation();
    };

    private readonly handleKeydown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && !event.shiftKey && this.paneHistory?.hide()) {event.preventDefault(); return;}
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
        const details = this.menuControls?.closest('details');
        if (details?.open && !target.closest('.terminal-widget__more')) details.open = false;
        const button = target.closest<HTMLElement>('[data-terminal]');
        const action = button?.dataset.terminal;
        if (!action) return;
        if (details?.open && action !== 'zoom-in' && action !== 'zoom-out') details.open = false;
        if (action === 'open') void this.open('manual');
        else if (action === 'clear') this.terminal?.clear();
        else if (action === 'interrupt') {
            this.resetModifiers(); this.enqueueInput('\x03'); this.focusForDesktop();
        }
        else if (action === 'close') void this.closeSession().catch(error => this.fail(error));
        else if (action === 'search') this.toggleSearch();
        else if (action === 'tmux-history') this.scrollPaneHistory(-Math.max(1, Math.min(64, (this.terminal?.rows ?? 20) - 1)));
        else if (action === 'tmux-live') this.returnToLive();
        else if (action === 'fullscreen') this.toggleFullscreen();
        else if (action === 'zoom-in') this.adjustFontSize(1);
        else if (action === 'zoom-out') this.adjustFontSize(-1);
        else if (action === 'paste') void this.pasteFromClipboard();
        else if (action === 'keyboard') this.toggleKeyboard();
        else if (action === 'copy' && this.terminal && button) this.copyOutput?.open(this.terminal, button, this.capturePane);
        else if (action === 'jump-bottom') {this.returnToLive(); this.terminal?.scrollToBottom?.();}
        else if (action === 'toggle-keys') this.toggleDrawer('keys');
        else if (action === 'toggle-composer') this.toggleDrawer('composer');
        else if (action === 'ctrl' || action === 'alt') {
            this[action] = !this[action]; this.updateModifiers(); this.focusForDesktop();
        } else if (Object.hasOwn(keyCodes, action)) this.sendBarKey(keyCodes[action]!);
        else if (Object.hasOwn(arrows, action)) this.sendArrow(arrows[action]!);
    }

    private scrollPaneHistory(lines: number, forward?: (lines: number) => void): boolean {
        if (forward && !this.paneHistory?.active && this.tmuxTabs?.applicationWheel
            && this.terminal && tracksWheel(this.terminal)) return false;
        if (this.paneHistory) return this.paneHistory.scroll(lines, this.fontSize, forward);
        this.tmuxHistory?.scroll(lines);
        return !!this.tmuxHistory;
    }

    private returnToLive(): void {
        if (!this.paneHistory?.hide()) this.tmuxHistory?.scroll(0);
    }

    private toggleSearch(forceOpen = false): void {
        if (!this.search) return;
        if (forceOpen) this.search.open();
        else this.search.toggle();
        this.menuControls?.querySelector('[data-terminal="search"]')?.setAttribute('aria-expanded', String(this.search.isOpen()));
        this.resize();
    }

    private toggleFullscreen(): void {
        this.fullscreen = !this.fullscreen;
        this.container.querySelector('.terminal-widget')?.classList.toggle('terminal-widget--fullscreen', this.fullscreen);
        const btn = this.menuControls?.querySelector<HTMLElement>('[data-terminal="fullscreen"]');
        if (btn) {
            btn.setAttribute('aria-pressed', String(this.fullscreen));
            btn.textContent = this.translate(this.fullscreen ? 'terminal.exitFullscreen' : 'terminal.fullscreen');
        }
        this.syncToolbarMount();
        this.resize();
        this.focusForDesktop();
    }

    private adjustFontSize(delta: number): void {
        const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, this.fontSize + delta));
        if (next === this.fontSize) return;
        this.fontSize = next;
        writeStoredValue(FONT_SIZE_KEY, String(next));
        const label = this.menuControls?.querySelector('.terminal-widget__font-size');
        if (label) label.textContent = `${next}px`;
        if (this.terminal?.options) this.terminal.options.fontSize = next;
        this.resize();
    }

    private toggleDrawer(kind: 'keys' | 'composer'): void {
        if (kind === 'keys') {
            this.keysOpen = !this.keysOpen;
            if (!this.keysOpen) this.resetModifiers();
            this.syncKeyBar();
            const track = this.container.querySelector<HTMLElement>('.terminal-widget__key-track');
            if (this.keysOpen && track) track.scrollLeft = 0;
            for (const root of this.controlRoots()) {
                root.querySelectorAll('[data-terminal="toggle-keys"]').forEach(button => button.setAttribute('aria-expanded', String(this.keysOpen)));
            }
        } else {
            this.composerOpen = !this.composerOpen;
            this.input?.setDictationVisible(this.composerOpen && this.isVisible());
            this.container.querySelector<HTMLElement>('.terminal-widget__composer')?.setAttribute('data-collapsed', String(!this.composerOpen));
            this.menuControls?.querySelector('[data-terminal="toggle-composer"]')?.setAttribute('aria-expanded', String(this.composerOpen));
            if (this.composerOpen) { this.input?.resize(); this.input?.field.focus(); }
            else this.focusForDesktop();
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
        this.input?.setDictationVisible(visible && this.composerOpen);
        this.tmuxTabs?.setVisible(visible && this.active);
        if (visible) { this.resize(); this.watchOutput(); }
        else {
            this.clearTouchWheel();
            this.stopOutputWatch(); this.copyOutput?.hide(); this.paneHistory?.hide();
            this.panel?.hide(); void this.tmuxHistory?.clearPending();
        }
    };
    private watchOutput(): void {
        const session = this.session;
        if (!this.active || !session || this.outputWatch) return;
        if (!session.onOutput || this.outputWatchFailed === session) {
            if (!this.timer) void this.poll();
            return;
        }
        const watch: {stop?: () => void} = {};
        this.outputWatch = watch;
        const started = performance.now(), operationId = this.newId?.();
        void session.onOutput((cursor, ended, startOffset, chunk) => {
            if (this.outputWatch !== watch || !watch.stop) return;
            if (!ended && chunk !== undefined && startOffset === this.cursor && this.reading !== session && this.isVisible()) {
                this.finishOutputRecovery();
                this.cursor = cursor;
                if (chunk && this.terminal) this.terminal.write(chunk);
                if (chunk) { this.scrollDiagnostics?.output(); this.reportFirstOutput(); }
                this.schedulePoll(10000);
                return;
            }
            this.wakeOutput({cursor, ended, chunk: this.pendingChunk(cursor, startOffset, chunk)});
        }).then(stop => {
            if (this.outputWatch !== watch) { stop(); return; }
            watch.stop = stop;
            this.wakeOutput();
        }).catch(error => {
            if (this.outputWatch !== watch) return;
            if (isExpiredView(error)) { this.fail(error); return; }
            this.outputWatch = undefined;
            this.outputWatchFailed = session;
            console.warn('terminal.output.watch', {operationId, stage: 'subscribe', result: 'failure',
                code: 'TERMINAL_OUTPUT_SUBSCRIPTION_FAILED', durationMs: Math.round(performance.now() - started)});
            this.wakeOutput();
        });
    }
    private stopOutputWatch(): void {
        const watch = this.outputWatch;
        this.outputWatch = undefined;
        this.outputHint = undefined;
        clearTimeout(this.timer);
        this.timer = undefined;
        if (this.resizeTimer && this.active) this.resizePending = true;
        clearTimeout(this.resizeTimer);
        this.resizeTimer = undefined;
        watch?.stop?.();
    }
    private pendingChunk(cursor: number, start?: number, chunk?: string): string | undefined {
        if (start === undefined || !chunk || start + chunk.length !== cursor) return;
        const previous = this.outputHint;
        const prefix = previous?.cursor === start ? previous.chunk ?? '' : '';
        return (prefix + chunk).slice(-32768);
    }
    private wakeOutput(hint: OutputHint = {cursor: this.cursor, ended: true}): void {
        if (hint.cursor <= this.cursor && !hint.ended) return;
        this.outputHint = hint;
        clearTimeout(this.timer);
        this.timer = undefined;
        void this.poll();
    }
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
        this.focusForDesktop();
    }

    private renderKeys(): string {
        const button = ([key, glyph]: KeyButton) => {
            const translation = key === 'copy' ? 'terminal.copyOutput' : key === 'keyboard' ? 'terminal.showKeyboard'
                : key === 'jump-bottom' ? 'terminal.jumpBottom'
                : key === 'paste' || key === 'interrupt' ? 'terminal.' + key : 'terminal.key.' + key;
            const label = escapeHTML(keyCodes[key] === glyph ? glyph : this.translate(translation));
            const pressed = key === 'alt' || key === 'ctrl' ? 'aria-pressed="false"' : '';
            const icon = key === 'keyboard' ? this.options?.toolbarHost?.keyboardIcon : key === 'copy' ? this.options?.toolbarHost?.copyIcon : undefined;
            return `<button class="terminal-widget__button" type="button" data-terminal="${key}" disabled aria-label="${label}" title="${label}" ${pressed}>${icon || glyph || label}</button>`;
        };
        return `<div class="terminal-widget__keys" role="group" aria-label="${escapeHTML(this.translate('terminal.keys'))}" data-collapsed="${!this.keysOpen}">
            ${button(keyboardKey)}<div class="terminal-widget__key-track">
                ${shortcutKeys.map(button).join('')}
            </div></div>`;
    }
    private updateModifiers(): void {
        for (const key of ['ctrl', 'alt'] as const) {
            for (const root of this.controlRoots()) {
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
    private sendBarKey(data: string): void {
        const field = this.input?.field;
        if (field && this.composerOpen && this.focusedInput() === field && /^[ -~]$/.test(data)) {
            if (field.value.length >= field.maxLength && field.selectionStart === field.selectionEnd) return;
            this.resetModifiers();
            field.setRangeText(data, field.selectionStart, field.selectionEnd, 'end');
            field.dispatchEvent(new Event('input', {bubbles: true}));
            return;
        }
        this.sendKey(data);
    }
    private sendKey(data: string): void {
        this.enqueueInput(this.keyInput(data)); this.focusForDesktop();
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
    private async open(mode: OpenMode = 'initial'): Promise<void> {
        if (!this.service || this.closed || this.opening || (mode === 'initial' && this.active)) return;
        this.opening = true; this.active = false; this.buttons(false);
        this.status(this.translate('terminal.connecting'), 'connecting');
        const operation = mode === 'initial' ? 'terminal.open' : 'terminal.reconnect';
        const operationId = this.newId?.(), started = performance.now();
        let stage = 'release';
        try {
            await this.closeSession();
            stage = 'load';
            const [{Terminal}, {FitAddon}] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
            void this.preloadRenderer();
            const loaded = performance.now();
            if (this.closed) return;
            stage = 'connect';
            const session = await this.service.openTerminal();
            const connected = performance.now();
            if (this.closed) { await session.dispose(); return; }
            this.firstOutput = {operationId, started};
            stage = 'mount'; this.mountSession(session, Terminal, FitAddon);
            console.debug(operation, {operationId, stage, mode, result: 'success', durationMs: Math.round(performance.now() - started),
                loadAndReleaseMs: Math.round(loaded - started), connectMs: Math.round(connected - loaded)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            console.warn(operation, {operationId, stage, mode, result: 'failure', durationMs: Math.round(performance.now() - started),
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TERMINAL_' + stage.toUpperCase() + '_FAILED'});
            if (mode === 'automatic' && !this.closed)
                this.status(this.translate('terminal.connectionInactive'), 'expired', isExpiredView(error) ? undefined : this.errorMessage(error));
            else this.fail(error);
        }
        finally { this.opening = false; this.buttons(this.active); }
    }
    private mountSession(session: TerminalSession, TerminalConstructor: typeof Terminal, FitConstructor: typeof FitAddon): void {
        this.session = session; this.cursor = 0; this.initialResize = true;
        this.terminal?.dispose();
        const terminal = this.terminal = new TerminalConstructor({
            cursorBlink: true, scrollback: 3000, fontSize: this.fontSize, lineHeight: 1.2, allowProposedApi: false,
            theme: {background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff', selectionBackground: '#264f78'},
        });
        const screen = this.container.querySelector<HTMLElement>('.terminal-widget__screen')!;
        this.fit = new FitConstructor(); terminal.loadAddon(this.fit); terminal.open(screen);
        terminal.textarea?.setAttribute('autocomplete', 'off');
        terminal.textarea?.setAttribute('data-recovery-ignore', '');
        this.attachGpuRenderer(terminal);
        registerWebLinks(terminal);
        bindTextInputFallback(terminal);
        attachSmartCopyPasteKeys(terminal, () => void this.pasteFromClipboard());
        this.active = true;
        terminal.onData(data => {
            if (isTerminalReport(data)) this.enqueueInput(data, true);
            else this.enqueueInput(this.ctrl || this.alt ? this.keyInput(data) : data);
        });
        this.observer = new ResizeObserver(this.scheduleVisibilityUpdate); this.observer.observe(screen);
        this.mountTmux(session, screen);
        if (session.tmux && terminal.element) this.bindLiveTouch(terminal.element, terminal);
        this.status(this.translate('terminal.connected'), 'connected');
        this.buttons(true); this.updateVisibility();
        const focused = document.activeElement;
        if (focused === document.body || focused?.closest('[data-terminal="open"]')) this.focusForDesktop();
    }
    private rendererModule?: Promise<typeof import('@xterm/addon-webgl') | undefined>;
    private preloadRenderer(): NonNullable<TerminalWidget['rendererModule']> {
        // Load lazily; failure falls back to the DOM renderer.
        return this.rendererModule ??= import('@xterm/addon-webgl').catch(() => undefined);
    }
    private attachGpuRenderer(terminal: Terminal): void {
        void this.preloadRenderer().then(mod => {
            if (!mod || this.terminal !== terminal || this.closed) return;
            try {
                const webgl = new mod.WebglAddon();
                webgl.onContextLoss(() => webgl.dispose());
                terminal.loadAddon(webgl);
            } catch { /* keep the DOM renderer */ }
        });
    }
    private visibilityFrame?: number;
    private readonly scheduleVisibilityUpdate = (): void => {
        if (this.visibilityFrame !== undefined) return;
        this.visibilityFrame = requestAnimationFrame(() => { this.visibilityFrame = undefined; this.updateVisibility(); });
    };
    private clearTouchWheel(): void {
        this.releaseTouchScroll?.cancel();
        this.pendingInput?.discardTail();
        this.scrollDiagnostics?.reset();
    }
    private bindLiveTouch(element: HTMLElement, terminal: Terminal): void {
        const diagnostics = this.scrollDiagnostics = new ScrollDiagnostics(this.newId, this.options?.reportScroll);
        terminal.onRender?.(diagnostics.rendered);
        this.releaseTouchScroll = bindTmuxTouchScroll(element, () => this.active ? this.terminal : undefined,
            step => this.tmuxTabs?.switchWindow(step), (lines, forward) => this.scrollPaneHistory(lines, forward),
            this.paneHistory?.momentum, diagnostics);
    }
    private mountTmux(session: TerminalSession, screen: HTMLElement): void {
        screen.classList.toggle('terminal-widget__screen--tmux', !!session.tmux);
        const tmux = session.tmux;
        const historyMenuAnchor = this.menuControls?.querySelector<HTMLElement>('[data-terminal="tmux-live"]');
        this.capturePane = this.paneCopySource(session);
        if (historyMenuAnchor && (tmux?.readPaneHistory || tmux?.capturePane)) this.paneHistory = new TerminalPaneHistory(screen, historyMenuAnchor,
            before => this.readPaneHistory(session, before), this.translate, this.newId);
        if (tmux?.scrollHistory) this.tmuxHistory = new TmuxHistory(lines => tmux.scrollHistory!(lines), error => this.showError(error));
        if (session.tmux && this.windowsEl) this.tmuxTabs = new TmuxTabs(this.windowsEl, session.tmux,
            this.translate('terminal.tmuxWindows'), error => this.showError(error), () => this.focusForDesktop(),
            async () => {this.clearTouchWheel(); this.paneHistory?.hide(); await this.tmuxHistory?.clearPending();});
    }
    private paneCopySource(session: TerminalSession): TerminalWidget['capturePane'] {
        const tmux = session.tmux;
        if (!tmux) return;
        return async () => {
            if (!tmux.capturePane) throw new Error(this.translate('terminal.copyPaneUnavailable'));
            const snapshot = this.paneHistory?.snapshot();
            if (snapshot) return snapshot;
            await this.waitForTmuxSession(session);
            return tmux.capturePane();
        };
    }
    private async readPaneHistory(session: TerminalSession, before?: string): Promise<TmuxPaneHistoryPage> {
        const finish = this.scrollDiagnostics?.history();
        try {
            await this.waitForTmuxSession(session);
            const tmux = session.tmux!;
            if (!tmux.readPaneHistory) return await tmux.capturePane!(TOUCH_HISTORY_ROWS);
            return await (before === undefined ? tmux.readPaneHistory() : tmux.readPaneHistory(before));
        } finally { finish?.(); }
    }
    private async waitForTmuxSession(session: TerminalSession): Promise<void> {
        const selected = await this.tmuxTabs?.waitForSelection();
        if (selected === false) throw new Error(this.translate('terminal.copyPaneFailed'));
        await this.tmuxHistory?.settle();
        if (this.session !== session || !this.active) throw new Error(this.translate('terminal.inputDisconnected'));
    }
    private resize(): void {
        if (!this.isVisible() || !this.active || !this.session || !this.terminal) return;
        const size = this.fit?.proposeDimensions();
        if (!size || size.cols < 2 || size.rows < 2) return;
        const cols = Math.min(500, size.cols), rows = Math.min(500, size.rows);
        const retry = cols === this.terminal.cols && rows === this.terminal.rows;
        if (retry && (!this.resizePending || this.outputRecovery)) return;
        this.resizePending = false;
        this.terminal.resize(cols, rows);
        const session = this.session;
        clearTimeout(this.resizeTimer);
        const sendResize = () => {
            this.resizeTimer = undefined;
            if (this.session !== session || !this.active || cols !== this.terminal?.cols || rows !== this.terminal.rows) return;
            void session.resizeTerminal(cols, rows).catch(error => {
                if (this.session !== session || !this.active || cols !== this.terminal?.cols || rows !== this.terminal.rows) return;
                if (isTransportInterrupted(error) && !retry) { this.resizePending = true; this.retryOutput(error, 'resize'); }
                else this.fail(error);
            });
        };
        if (retry || this.initialResize) sendResize();
        else this.resizeTimer = setTimeout(sendResize, 80);
        this.initialResize = false;
    }
    private async submitInput(value: string, remember: boolean): Promise<void> {
        if (/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) throw this.inputError('terminal.inputInvalid', 'TERMINAL_INPUT_INVALID');
        const session = this.session;
        if (!session || !this.active) throw this.inputError('terminal.inputDisconnected', 'TERMINAL_INPUT_DISCONNECTED');
        const bracketed = value.length > 0 && !!this.terminal?.modes.bracketedPasteMode;
        if (!bracketed && /[\n\t]/.test(value)) throw this.inputError('terminal.multilineUnavailable', 'TERMINAL_MULTILINE_UNAVAILABLE');
        const data = bracketed ? '\x1b[200~' + value + '\x1b[201~' : value;
        if (new TextEncoder().encode(data).length + 1 > 16384) throw this.inputError('terminal.inputInvalid', 'TERMINAL_INPUT_INVALID');
        this.releaseTouchScroll?.flush();
        this.tmuxTabs?.invalidateWheel();
        this.paneHistory?.hide();
        this.pendingInput = undefined; // Keep explicit submissions between raw input batches.
        const sending = this.inputTail.then(() => this.writeSubmission(session, data, bracketed));
        this.inputTail = sending.catch(error => { if (this.session === session && this.active) this.fail(error); });
        await sending;
        if (!remember || !value.trim()) return;
        this.recent = [value, ...this.recent.filter(input => input !== value)].slice(0, 30);
        try { await session.inputHistory?.saveInput(value); }
        catch (error) { if (this.session === session) this.showError(error); }
    }
    private async writeSubmission(session: TerminalSession, data: string, bracketed: boolean): Promise<void> {
        const operationId = this.newId?.(), started = performance.now();
        let stage = bracketed ? 'paste' : 'write';
        try {
            await this.writeToCurrentSession(session, bracketed ? data : data + '\r');
            if (bracketed) {
                stage = 'enter';
                await this.writeToCurrentSession(session, '\r');
            }
            console.debug('terminal.input.submit', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            console.warn('terminal.input.submit', {operationId, stage, result: 'failure', durationMs: Math.round(performance.now() - started),
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TERMINAL_INPUT_SEND_FAILED'});
            throw error;
        }
    }
    private writeToCurrentSession(session: TerminalSession, data: string): Promise<void> {
        if (this.session !== session || !this.active) throw this.inputError('terminal.inputDisconnected', 'TERMINAL_INPUT_DISCONNECTED');
        return session.sendInput(data);
    }
    private inputError(key: string, code: string): Error {
        return Object.assign(new Error(this.translate(key)), {code});
    }
    private async recallInputs(): Promise<string[]> {
        const results = await Promise.allSettled([this.session?.inputHistory?.listInputs(), this.storage?.listHistory?.()]);
        for (const result of results) {
            if (result.status === 'rejected') this.showError(result.reason);
        }
        const saved = results.flatMap(result => result.status === 'fulfilled' ? result.value ?? [] : []);
        return this.recent = [...new Set([...this.recent, ...saved])].slice(0, 30);
    }
    private enqueueInput(data: string, report = false): void {
        const session = this.session;
        if (!this.active || !session || !data) return;
        if (!report) { this.releaseTouchScroll?.flush(); this.tmuxTabs?.invalidateWheel(); this.paneHistory?.hide(); }
        if ((this.pendingInput?.data.length ?? 0) + data.length > 65536) {
            this.fail(new Error(this.translate('terminal.inputLimit')));
            return;
        }
        const batch = this.pendingInput ?? new InputBatch();
        const wheel = report && /^\x1b\[(?:<6[45];|M[\x60\x61])/.test(data) ? this.scrollDiagnostics?.wheel : undefined;
        const dropped = batch.append(data, wheel);
        if (wheel) this.scrollDiagnostics?.record(wheel.gesture, dropped);
        if (this.pendingInput) return;
        this.pendingInput = batch;
        this.inputTail = this.inputTail.then(() => this.flushInput(session, batch))
            .catch(error => { if (this.session === session && this.active) this.fail(error); });
    }
    private async flushInput(session: TerminalSession, batch: InputBatch): Promise<void> {
        if (this.pendingInput === batch) this.pendingInput = undefined;
        if (!this.active || this.session !== session || !batch.data) return;
        const finish = this.scrollDiagnostics?.begin(batch);
        try {
            await this.writeBatch(session, batch.data);
            finish?.();
        } catch (error) {
            finish?.(true);
            throw error;
        }
    }
    private async writeBatch(session: TerminalSession, data: string): Promise<void> {
        let start = 0;
        while (start < data.length && this.active && this.session === session) {
            // At most three UTF-8 bytes per UTF-16 unit, with surrogate pairs kept together.
            let end = Math.min(start + INPUT_CHUNK_UNITS, data.length);
            if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]!)) end--;
            await session.sendInput(data.slice(start, end));
            start = end;
        }
    }
    private async poll(): Promise<void> {
        const session = this.session;
        if (!this.active || !session || this.reading === session || !this.isVisible()) return;
        this.reading = session;
        this.outputHint = undefined;
        try {
            const page = await session.readOutput(this.cursor);
            if (this.session !== session || !this.active || this.closed) return;
            this.finishOutputRecovery();
            this.cursor = page.cursor;
            if (page.output || page.truncated) this.scrollDiagnostics?.output(page.truncated);
            if (page.truncated) {
                this.terminal?.reset();
                this.updateConnectionInfo(this.translate('terminal.truncated'), true);
            }
            if (page.output && this.terminal) await new Promise<void>(resolve => this.terminal!.write(page.output, resolve));
            if (this.session !== session || !this.active || this.closed) return;
            if (page.output) this.reportFirstOutput();
            if (page.exited) {
                this.stopOutputWatch();
                this.active = false; this.tmuxTabs?.setVisible(false); this.buttons(false);
                this.status(`${this.translate('terminal.exited')}: ${page.exitCode ?? '—'}`, 'closed'); return;
            }
            if (this.isVisible()) {
                if (this.resizePending) this.resize();
                this.scheduleOutputRead(page.hasMore ?? page.output.length >= 32768);
            }
        } catch (error) {
            if (this.session !== session || !this.active || this.closed) return;
            if (isTransportInterrupted(error)) this.retryOutput(error, 'read');
            else this.fail(error);
        }
        finally { if (this.reading === session) this.reading = undefined; }
    }
    private applyPendingChunk(hint: OutputHint): void {
        // The RPC response may already include a prefix of these notifications.
        const missing = hint.cursor - this.cursor;
        if (!hint.chunk || hint.ended || !this.terminal || missing <= 0 || missing > hint.chunk.length) return;
        this.scrollDiagnostics?.output();
        this.terminal.write(hint.chunk.slice(-missing));
        this.cursor = hint.cursor;
        this.reportFirstOutput();
    }
    private scheduleOutputRead(more: boolean): void {
        const hint = this.outputHint;
        this.outputHint = undefined;
        if (!more && hint) this.applyPendingChunk(hint);
        const hasMore = more || !!hint && (hint.cursor > this.cursor || hint.ended);
        const delay = hasMore ? 0 : this.outputWatch?.stop ? 10000 : 150;
        this.schedulePoll(delay);
    }
    private schedulePoll(delay: number): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.timer = undefined; void this.poll(); }, delay);
    }
    private retryOutput(error: unknown, stage: 'read' | 'resize'): void {
        const recovery = this.outputRecovery ??= {attempts: 0, started: performance.now(), operationId: this.newId?.()};
        const elapsed = () => Math.round(performance.now() - recovery.started);
        const failure = error as {code?: string; clientRequestId?: string; requestId?: string};
        const fields = {operationId: recovery.operationId, stage, code: failure.code,
            clientRequestId: failure.clientRequestId, requestId: failure.requestId};
        const attempt = recovery.attempts++;
        if (!attempt) {
            this.status(this.translate('terminal.transportReconnecting'), 'connecting');
            console.warn('terminal.output.recovery', {...fields, result: 'retrying', durationMs: elapsed()});
        }
        if (attempt >= 5) {
            console.warn('terminal.output.recovery', {...fields, result: 'failure', durationMs: elapsed()});
            this.fail(error); return;
        }
        if (this.isVisible()) this.schedulePoll(250 * 2 ** attempt);
    }
    private finishOutputRecovery(): void {
        const recovery = this.outputRecovery;
        if (!recovery) return;
        this.outputRecovery = undefined;
        this.status(this.translate('terminal.connected'), 'connected');
        console.debug('terminal.output.recovery', {operationId: recovery.operationId, stage: 'read',
            result: 'success', attempts: recovery.attempts, durationMs: Math.round(performance.now() - recovery.started)});
    }
    private reportFirstOutput(): void {
        if (!this.firstOutput) return;
        const {operationId, started} = this.firstOutput;
        this.firstOutput = undefined;
        console.debug('terminal.output.first', {operationId, stage: 'render', result: 'success', durationMs: Math.round(performance.now() - started)});
    }
    private async runSavedCommand(command: string): Promise<void> {
        const session = this.session, operationId = this.newId?.(), started = performance.now();
        const fields = {operationId, stage: 'submit'};
        try {
            this.resetModifiers();
            await this.submitInput(command, false);
            if (this.session === session && this.isVisible()) this.focusForDesktop();
            console.debug('terminal.saved-command', {...fields, result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            console.warn('terminal.saved-command', {...fields, result: 'failure', durationMs: Math.round(performance.now() - started),
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TERMINAL_COMMAND_SEND_FAILED'});
            if (!this.closed && this.session === session) this.showError(error);
        }
    }
    private showError(error: unknown, disconnect = false): void {
        if (this.closed) return;
        const expired = isExpiredView(error);
        const reconnect = expired && this.canAutoReconnect(error);
        if (disconnect || expired) {
            this.active = false; this.buttons(false);
            this.stopOutputWatch();
            this.paneHistory?.hide();
            this.tmuxTabs?.setVisible(false);
        }
        if (reconnect) {
            this.lastAutoReconnect = performance.now();
            void this.open('automatic');
        } else if (expired || isTransportInterrupted(error) && !this.active) {
            this.status(this.translate('terminal.connectionInactive'), 'expired', expired ? undefined : this.errorMessage(error));
        } else this.status(`${this.translate('terminal.failed')}: ${this.errorMessage(error)}`, 'error');
    }
    private canAutoReconnect(error: unknown): boolean {
        return this.active && !this.opening && !!this.session?.tmux && this.isVisible()
            && (error as {viewReason?: string}).viewReason !== 'VIEW_PROTOCOL_MISMATCH'
            && performance.now() - this.lastAutoReconnect >= AUTO_RECONNECT_COOLDOWN_MS;
    }
    private errorMessage(error: unknown): string {
        if (isTransportInterrupted(error)) return this.translate((error as {outcome?: string}).outcome === 'unknown'
            ? 'terminal.inputUnconfirmed' : 'terminal.transportInterrupted');
        return error instanceof Error ? error.message : String(error);
    }
    private fail(error: unknown): void { this.showError(error, true); }
    private status(message: string, state: 'connected' | 'connecting' | 'error' | 'closed' | 'expired' = 'closed', detail?: string): void {
        const status = this.statusEl;
        if (!status) return;
        const session = this.options?.sessionLabel;
        const reconnect = state === 'expired';
        const label = state === 'connected' && session ? `${session} ▾` : reconnect && session ? session : message;
        status.textContent = label;
        status.title = reconnect ? this.translate('terminal.reconnect') + (detail ? ` · ${detail}` : '') : message;
        if (reconnect) status.setAttribute('aria-label', `${label} · ${status.title}`);
        else status.removeAttribute('aria-label');
        status.disabled = !reconnect && !this.options?.onSessionClick;
        status.classList.toggle('terminal-widget__status--interactive', !status.disabled);
        status.dataset.state = state;
        this.updateConnectionInfo(detail ?? message, state === 'error' || !!detail);
        const notice = this.container.querySelector<HTMLElement>('.terminal-widget__status-message');
        if (notice) {
            notice.hidden = state !== 'error';
            notice.textContent = state === 'error' ? message : '';
        }
    }
    private updateConnectionInfo(message: string, failed: boolean): void {
        const state = this.menuControls?.querySelector<HTMLElement>('.terminal-widget__info-state');
        const error = this.menuControls?.querySelector<HTMLElement>('.terminal-widget__info-error');
        if (state) state.textContent = failed
            ? this.translate(this.active ? 'terminal.connectionActive' : 'terminal.connectionInactive') : message;
        if (error) { error.hidden = !failed; error.textContent = failed ? message : ''; }
    }
    private buttons(active: boolean): void {
        this.input?.setActive(active);
        this.panel?.setActive(active);
        if (!active) this.container.querySelector('.terminal-widget__screen')?.classList.remove('terminal-widget__screen--tmux');
        if (!active) this.resetModifiers();
        for (const root of this.controlRoots()) {
            for (const button of root.querySelectorAll<HTMLButtonElement>('[data-terminal]')) {
                const action = button.dataset.terminal;
                if (action === 'open') button.dataset.connected = String(active);
                if (action === 'close') button.hidden = !active;
                if (action === 'tmux-history' || action === 'tmux-live') button.hidden = !active || !(this.tmuxHistory || this.paneHistory);
                button.disabled = action === 'open' ? !this.service || this.opening || this.closed :
                    action === 'clear' || action === 'toggle-keys' || action === 'toggle-composer' ||
                    action === 'search' || action === 'fullscreen' || action === 'zoom-in' || action === 'zoom-out' ? false :
                    action === 'copy' || action === 'jump-bottom' ? !this.terminal :
                    action === 'close' ? !this.session : !active;
            }
        }
    }
    private closeSession(): Promise<void> {
        return this.closing ??= this.releaseSession().finally(() => { this.closing = undefined; });
    }
    private async releaseSession(): Promise<void> {
        this.active = false; this.stopOutputWatch();
        this.firstOutput = undefined; this.outputWatchFailed = undefined;
        this.outputRecovery = undefined; this.resizePending = false;
        this.copyOutput?.hide();
        this.clearTouchWheel(); this.scrollDiagnostics = undefined;
        this.releaseTouchScroll?.(); this.releaseTouchScroll = undefined;
        this.paneHistory?.destroy(); this.paneHistory = undefined;
        this.tmuxHistory?.destroy(); this.tmuxHistory = undefined;
        this.tmuxTabs?.setVisible(false); this.tmuxTabs = undefined;
        this.windowsEl?.replaceChildren();
        this.resetModifiers();
        this.pendingInput = undefined; this.observer?.disconnect(); if (this.visibilityFrame !== undefined) cancelAnimationFrame(this.visibilityFrame); this.visibilityFrame = undefined;
        const session = this.session;
        await this.inputTail;
        await session?.dispose();
        this.session = undefined;
        if (!this.closed && !this.opening) { this.status(this.translate('terminal.closed'), 'closed'); this.buttons(false); }
    }
    async destroy(): Promise<void> {
        this.closed = true; this.container.onclick = null;
        this.input?.destroy();
        if (this.actionsEl) { this.actionsEl.onclick = null; this.actionsEl.onpointerdown = null; }
        if (this.menuControls) this.menuControls.onclick = null;
        if (this.statusEl) this.statusEl.onclick = null;
        this.syncToolbarMount();
        this.container.removeEventListener('keydown', this.handleKeydown);
        this.container.removeEventListener('focusin', this.updateKeyboardButton);
        this.container.removeEventListener('focusout', this.handleInputBlur);
        this.container.querySelector<HTMLElement>('.terminal-widget__screen')?.removeEventListener('wheel', this.handleWheel, true);
        this.releaseContextMenu?.();
        this.releaseScreenFocus?.();
        this.releaseViewport?.();
        this.copyOutput?.destroy();
        this.panel?.destroy();
        document.removeEventListener('visibilitychange', this.updateVisibility);
        try { await this.closeSession(); }
        finally { this.terminal?.dispose(); }
    }
}

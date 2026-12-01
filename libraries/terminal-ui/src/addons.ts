import type {Terminal} from '@xterm/xterm';

const URL_PATTERN = /https?:\/\/[^\s<>'"()[\]{}]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

export function registerWebLinks(terminal: Terminal): void {
    if (typeof terminal.registerLinkProvider !== 'function') return;
    terminal.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
            const line = terminal.buffer?.active?.getLine(bufferLineNumber - 1);
            if (!line) { callback(undefined); return; }
            const text = line.translateToString(true);
            const links = [];
            URL_PATTERN.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = URL_PATTERN.exec(text)) !== null) {
                const raw = match[0].replace(TRAILING_PUNCTUATION, '');
                if (!raw) continue;
                const startX = match.index + 1;
                links.push({
                    range: {start: {x: startX, y: bufferLineNumber}, end: {x: startX + raw.length - 1, y: bufferLineNumber}},
                    text: raw,
                    activate: (_event: MouseEvent, uri: string) => {
                        window.open(uri, '_blank', 'noopener,noreferrer');
                    },
                });
            }
            callback(links.length ? links : undefined);
        },
    });
}

export async function copyText(text: string, root = document.body): Promise<boolean> {
    if (!text) return false;
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* fallback below */ }
    const helper = document.createElement('textarea');
    try {
        helper.value = text;
        helper.setAttribute('readonly', '');
        helper.inputMode = 'none';
        helper.style.position = 'fixed';
        helper.style.inset = '0 auto auto 0';
        helper.style.width = helper.style.height = '1px';
        helper.style.fontSize = '16px';
        helper.style.opacity = '0';
        root.append(helper);
        helper.select();
        return typeof document.execCommand === 'function' && document.execCommand('copy');
    } catch { return false; }
    finally { helper.remove(); }
}

export async function readClipboardText(): Promise<string | null> {
    try {
        if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
    } catch { /* permission denied or insecure context */ }
    return null;
}

export function attachSmartCopyPasteKeys(terminal: Terminal, onPaste: () => void): void {
    if (typeof terminal.attachCustomKeyEventHandler !== 'function') return;
    terminal.attachCustomKeyEventHandler(event => {
        if (event.type !== 'keydown' || !(event.ctrlKey || event.metaKey)) return true;
        const key = event.key.toLowerCase();
        if (key === 'c' && (event.shiftKey || terminal.hasSelection?.())) {
            const selection = terminal.getSelection?.() ?? '';
            if (selection) {
                void copyText(selection);
                terminal.clearSelection?.();
            }
            return false;
        }
        if (key === 'v' && event.shiftKey) {
            onPaste();
            return false;
        }
        return true;
    });
}

export function bindContextCopyPaste(
    screen: HTMLElement,
    getTerminal: () => Terminal | undefined,
    onPaste: () => void,
): () => void {
    const copySelection = () => {
        const terminal = getTerminal();
        const selection = terminal?.hasSelection?.() ? terminal.getSelection?.() : '';
        if (selection) void copyText(selection);
    };
    const onContextMenu = (event: MouseEvent) => {
        const terminal = getTerminal();
        if (!terminal) return;
        const selection = terminal.hasSelection?.() ? terminal.getSelection?.() : '';
        event.preventDefault();
        if (selection) {
            void copyText(selection);
            terminal.clearSelection?.();
        } else {
            onPaste();
        }
    };
    screen.addEventListener('mouseup', copySelection);
    screen.addEventListener('touchend', copySelection);
    screen.addEventListener('contextmenu', onContextMenu);
    return () => {
        screen.removeEventListener('mouseup', copySelection);
        screen.removeEventListener('touchend', copySelection);
        screen.removeEventListener('contextmenu', onContextMenu);
    };
}

export function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
    try {
        const raw = Number(globalThis.localStorage?.getItem(key));
        if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw);
    } catch { /* ignore storage restrictions */ }
    return fallback;
}

export function writeStoredValue(key: string, value: string): void {
    try { globalThis.localStorage?.setItem(key, value); }
    catch { /* ignore storage restrictions */ }
}

const TOUCH_SCROLL_MULTIPLIER = 2;
const TOUCH_WHEEL_LIMIT = 8;

/** Route one-finger tmux gestures to pane history or window selection. */
export function bindTmuxTouchScroll(screen: HTMLElement, current: () => Terminal | undefined,
    switchWindow: (step: -1 | 1) => void, scroll?: (lines: number, forward: (lines: number) => void) => boolean): () => void {
    const abort = new AbortController(), signal = abort.signal;
    let gesture: {x: number; y: number; axis?: 'x' | 'y'; switched?: boolean; rowHeight?: number} | undefined;
    screen.addEventListener('touchstart', event => {
        const touch = event.touches.length === 1 ? event.touches[0] : undefined;
        const live = current()?.element;
        gesture = touch && live?.contains(event.target as Node) ? {x: touch.clientX, y: touch.clientY} : undefined;
    }, {capture: true, passive: true, signal});
    screen.addEventListener('touchmove', event => {
        const touch = event.touches.length === 1 ? event.touches[0] : undefined;
        const terminal = current();
        if (!touch || !terminal?.element || !gesture) { gesture = undefined; return; }
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        const x = gesture.x - touch.clientX, y = gesture.y - touch.clientY;
        if (!gesture.axis && Math.max(Math.abs(x), Math.abs(y)) >= 12) gesture.axis = Math.abs(x) > Math.abs(y) ? 'x' : 'y';
        if (gesture.axis === 'x' && !gesture.switched && Math.abs(x) >= 48) {
            gesture.switched = true;
            switchWindow(x > 0 ? 1 : -1);
        }
        if (gesture.axis === 'y') {
            gesture.rowHeight ??= terminal.element.clientHeight / terminal.rows || 24;
            const lines = Math.trunc(y / gesture.rowHeight);
            if (!lines) return;
            const element = terminal.element;
            const forward = (pending: number) => {
                if (!signal.aborted && current()?.element === element)
                    forwardTerminalWheel(element, touch, pending, TOUCH_WHEEL_LIMIT);
            };
            const handled = scroll?.(lines * TOUCH_SCROLL_MULTIPLIER, forward);
            const consumed = handled ? lines : Math.sign(lines) * Math.min(TOUCH_WHEEL_LIMIT / TOUCH_SCROLL_MULTIPLIER, Math.abs(lines));
            if (!handled) forward(consumed * TOUCH_SCROLL_MULTIPLIER);
            gesture.y -= consumed * gesture.rowHeight;
        }
    }, {capture: true, passive: false, signal});
    return () => abort.abort();
}

export function bindTerminalFocus(screen: HTMLElement, current: () => Terminal | undefined): () => void {
    const focus = (event: MouseEvent) => {
        const terminal = current();
        const target = event.target;
        if (event.button === 0 && !event.defaultPrevented && target instanceof Element
            && terminal?.element?.contains(target) && !terminal.hasSelection()) terminal.focus();
    };
    screen.addEventListener('click', focus);
    return () => screen.removeEventListener('click', focus);
}

export function forwardTerminalWheel(terminal: HTMLElement, point: {clientX: number; clientY: number}, lines: number, limit = 4): void {
    const rect = terminal.getBoundingClientRect(), direction = Math.sign(lines);
    const clientX = Math.max(rect.left, Math.min(rect.right - 1, point.clientX));
    const clientY = Math.max(rect.top, Math.min(rect.bottom - 1, point.clientY));
    for (let line = 0; line < Math.min(limit, Math.abs(lines)); line++) terminal.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: direction, clientX, clientY,
    }));
}

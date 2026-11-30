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

export async function copyText(text: string): Promise<boolean> {
    if (!text) return false;
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* fallback below */ }
    try {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.append(helper);
        helper.select();
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        helper.remove();
        return ok;
    } catch { return false; }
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

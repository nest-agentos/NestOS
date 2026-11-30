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

export function bindContextCopyPaste(screen: HTMLElement, getTerminal: () => Terminal | undefined): () => void {
    const onContextMenu = (event: MouseEvent) => {
        const terminal = getTerminal();
        if (!terminal) return;
        const selection = terminal.hasSelection?.() ? terminal.getSelection?.() : '';
        if (selection) {
            event.preventDefault();
            void navigator.clipboard?.writeText(selection).catch(() => {});
            terminal.clearSelection?.();
        }
    };
    screen.addEventListener('contextmenu', onContextMenu);
    return () => screen.removeEventListener('contextmenu', onContextMenu);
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

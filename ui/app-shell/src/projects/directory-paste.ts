import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {Toast} from '@nestos/ui-common';
import {confirmProjectPaste} from './project-paste';

const log = createModuleLogger('directory-paste');
interface Destination {
    label: string;
    blocked?: string;
    upload(selection: Promise<File[]>): void;
}

function editable(target: EventTarget | null): boolean {
    return target instanceof Element && !!target.closest('input, textarea, select, [contenteditable], [role="textbox"]');
}

function warn(code: string, message: string, started: number): void {
    log.warn('project.paste', {operationId: randomUUID(), stage: 'receive', result: 'failure', code,
        durationMs: Math.round(performance.now() - started)});
    Toast.warning(message);
}

function receive(event: ClipboardEvent, destination: Destination, started: number): void {
    if (destination.blocked) return warn('PASTE_UNAVAILABLE', destination.blocked, started);
    const data = event.clipboardData;
    const items = Array.from(data?.items ?? []).filter(item => item.kind === 'file');
    if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory))
        return warn('PASTE_DIRECTORY', t('project.pasteFolder'), started);
    const files = Array.from(data?.files ?? []);
    if (!files.length) {
        for (const item of items) {
            const file = item.getAsFile();
            if (file) files.push(file);
        }
    }
    if (!files.length) return warn('PASTE_NO_FILES', t('project.pasteNoFiles'), started);
    event.preventDefault();
    destination.upload(confirmProjectPaste(files, destination.label));
}

// Replacing a focused row can move focus to body until the next user interaction.
function trackDirectory(root: HTMLElement, signal: AbortSignal, restore: () => void): void {
    let active: AbortController | undefined;
    const release = () => { active?.abort(); active = undefined; };
    const remember = () => {
        if (active) return;
        active = new AbortController();
        const options = {capture: true, signal: active.signal};
        const leave = (event: Event) => {if (!root.contains(event.target as Node)) release();};
        document.addEventListener('pointerdown', leave, options);
        document.addEventListener('focusin', leave, options);
        document.addEventListener('keydown', event => {
            if (event.target === document.body && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') restore();
        }, options);
    };
    root.addEventListener('focusin', remember, {signal});
    root.addEventListener('pointerdown', remember, {capture: true, signal});
    signal.addEventListener('abort', release, {once: true});
}

export function bindDirectoryPaste(root: HTMLElement, destination: () => Destination | undefined): () => void {
    const controller = new AbortController(), signal = controller.signal;
    root.tabIndex = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = 0;
    const current = () => root.isConnected && !root.closest('[hidden], [inert]') && destination();
    const awaitPaste = () => {
        clearTimeout(timer);
        started = performance.now();
        timer = setTimeout(() => {
            if (current()) warn('PASTE_NO_EVENT', t('project.pasteNoEvent'), started);
        }, 1200);
    };
    trackDirectory(root, signal, () => {
        if (!current()) return;
        root.focus({preventScroll: true});
        awaitPaste();
    });
    root.addEventListener('keydown', event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v' && !editable(event.target) && current()) awaitPaste();
    }, {capture: true, signal});
    root.addEventListener('paste', event => {
        clearTimeout(timer);
        if (editable(event.target) || event.defaultPrevented) return;
        const target = current();
        if (target) receive(event, target, started || performance.now());
        started = 0;
    }, {capture: true, signal});
    return () => {clearTimeout(timer); controller.abort();};
}

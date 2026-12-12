import {TouchWheel} from './touch-wheel';
import type {ScrollDiagnostics} from './scroll-diagnostics';
import {TOUCH_WHEEL_LIMIT} from './input-batch';
import {reducedMotion, type TouchMomentum} from './touch-momentum';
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

const WIDE_PUNCTUATION = /^[\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF5E、。〈〉《》「」『』【】〔〕“”‘’…—￥·]+$/u;

/** IMEs can commit punctuation after xterm's keyCode 229 textarea check has run. */
export function bindTextInputFallback(terminal: Terminal): void {
    const field = terminal.textarea;
    if (!field) return;
    let pending = false, composing = false;
    const reset = () => { pending = false; };
    field.addEventListener('keydown', event => {
        pending = !event.defaultPrevented && !event.isComposing && event.keyCode !== 229
            && (event.key.length === 1 || event.key === 'Unidentified' || event.key === 'Process');
    });
    field.addEventListener('keypress', reset);
    field.addEventListener('keyup', reset);
    field.addEventListener('compositionstart', () => { composing = true; reset(); });
    field.addEventListener('compositionend', () => { composing = false; reset(); });
    field.addEventListener('blur', () => { composing = false; reset(); });
    field.addEventListener('beforeinput', event => {
        if (composing || event.isComposing || event.defaultPrevented || !event.cancelable) return;
        if (event.inputType !== 'insertText' || !event.data || !WIDE_PUNCTUATION.test(event.data)) return;
        event.preventDefault();
        reset();
        terminal.input(event.data, true);
    });
    field.addEventListener('input', event => {
        const input = event as InputEvent;
        const missed = pending && input.composed && !input.isComposing && input.inputType === 'insertText';
        reset();
        if (missed && input.data) terminal.input(input.data, true);
    });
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

type TouchGesture = {id: number; x: number; y: number; origin: number; started: number; last: number; lastY: number;
    direction?: number; axis?: 'x' | 'y'; switched?: boolean; rowHeight?: number; cancelled?: boolean; ended?: boolean; wheel?: TouchWheel};
type TouchScroll = (lines: number, forward: (lines: number) => void) => boolean;
type TouchBinding = {screen: HTMLElement; current: () => Terminal | undefined; switchWindow: (step: -1 | 1) => void;
    scroll?: TouchScroll; momentum?: TouchMomentum; diagnostics?: ScrollDiagnostics; signal: AbortSignal};

/** Keep the non-passive listener off the browser's native history scroller. */
export function bindTmuxTouchScroll(screen: HTMLElement, current: () => Terminal | undefined,
    switchWindow: (step: -1 | 1) => void, scroll?: TouchScroll, momentum?: TouchMomentum, diagnostics?: ScrollDiagnostics) {
    const abort = new AbortController(), signal = abort.signal;
    const binding = {screen, current, switchWindow, scroll, momentum, diagnostics, signal};
    let sequence = 0;
    let end: (() => void) | undefined;
    let gesture: TouchGesture | undefined;
    screen.addEventListener('touchstart', event => {
        end?.();
        const touch = event.touches.length === 1 ? event.touches[0] : undefined;
        const target = event.target as Node;
        const live = current()?.element;
        if (!touch || !live?.contains(target)) return;
        momentum?.start();
        diagnostics?.touch('starts', event.timeStamp);
        gesture = {id: ++sequence, x: touch.clientX, y: touch.clientY, origin: touch.clientY,
            lastY: touch.clientY, started: event.timeStamp, last: event.timeStamp};
        end = followTouch(binding, gesture, target);
    }, {capture: true, passive: true, signal});
    const cancel = () => { end?.(); momentum?.stop(); };
    return Object.assign(() => { cancel(); abort.abort(); }, {cancel, flush: () => gesture?.wheel?.flush()});
}

// Browsers keep dispatching touch events to the original text span after xterm replaces it.
function followTouch(binding: TouchBinding, gesture: TouchGesture, target: Node): () => void {
    const {screen, diagnostics, momentum, current} = binding;
    const abort = new AbortController(), signal = abort.signal;
    const finish = (event?: TouchEvent) => {
        if (signal.aborted) return;
        abort.abort();
        if (event?.type === 'touchend') {
            gesture.ended = true;
            gesture.wheel?.flush();
            if (gesture.axis === 'y') finishDrag(gesture, event.timeStamp, current(), momentum);
        } else {
            gesture.cancelled = true;
            gesture.wheel?.cancel();
            momentum?.stop();
            if (event) diagnostics?.touch('cancelled', event.timeStamp);
        }
    };
    const move = (event: TouchEvent) => moveTouch(binding, gesture, event);
    screen.addEventListener('pointermove', event => {
        if (event.pointerType !== 'touch' || gesture.axis === 'x') return;
        const y = Math.abs(event.clientY - gesture.origin);
        if (y >= 20 && y > Math.abs(event.clientX - gesture.x)) diagnostics?.count('pointerMoves');
    }, {capture: true, passive: true, signal});
    listenTouch(screen, target, signal, 'touchmove', move);
    listenTouch(screen, target, signal, 'touchend', finish);
    listenTouch(screen, target, signal, 'touchcancel', finish);
    return finish;
}

function listenTouch(screen: HTMLElement, target: Node, signal: AbortSignal, type: 'touchmove' | 'touchend' | 'touchcancel',
    handle: (event: TouchEvent) => void): void {
    const options = {capture: true, passive: type !== 'touchmove', signal};
    screen.addEventListener(type, handle, options);
    if (screen === target) return;
    target.addEventListener(type, event => {
        if (!screen.contains(target)) handle(event as TouchEvent);
    }, options);
}

function moveTouch(binding: TouchBinding, gesture: TouchGesture, event: TouchEvent): void {
    const touch = event.touches.length === 1 ? event.touches[0] : undefined;
    const terminal = binding.current();
    if (!touch || !terminal?.element || gesture.cancelled) return;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
    const diagnostics = binding.diagnostics;
    diagnostics?.touch('moves', event.timeStamp, !binding.screen.contains(event.target as Node));
    const resolved = gesture.axis;
    resolveGesture(gesture, touch, event.timeStamp, binding.switchWindow);
    if (gesture.axis !== 'y') return;
    if (!resolved) {
        diagnostics?.count('vertical');
        const rect = terminal.element.getBoundingClientRect();
        if (rect.height && gesture.origin >= rect.top + 0.8 * rect.height) diagnostics?.count('bottom');
    }
    dragPane(gesture, terminal, touch, binding);
}

function resolveGesture(gesture: TouchGesture, touch: Touch, time: number, switchWindow: (step: -1 | 1) => void): void {
    const delta = gesture.lastY - touch.clientY;
    if (Math.abs(delta) >= 3) gesture.direction = Math.sign(delta);
    gesture.last = time;
    gesture.lastY = touch.clientY;
    const x = gesture.x - touch.clientX, y = gesture.y - touch.clientY;
    if (!gesture.axis && Math.max(Math.abs(x), Math.abs(y)) >= 12) gesture.axis = Math.abs(x) > Math.abs(y) ? 'x' : 'y';
    if (gesture.axis === 'x' && !gesture.switched && Math.abs(x) >= 48) {
        gesture.switched = true;
        switchWindow(x > 0 ? 1 : -1);
    }
}

function finishDrag(gesture: TouchGesture, now: number, terminal?: Terminal, momentum?: TouchMomentum): void {
    const distance = gesture.origin - gesture.lastY;
    const elapsed = now - gesture.started;
    const long = Math.abs(distance) >= Math.max(64, (terminal?.element?.clientHeight ?? 0) * 0.15);
    const fast = elapsed <= 300 && now - gesture.last <= 90 && Math.abs(distance) >= elapsed * 0.65;
    momentum?.release(long && fast && gesture.direction === Math.sign(distance) && !reducedMotion() ? gesture.direction : 0);
}

export function tracksWheel(terminal: Terminal): boolean {
    const tracking = terminal.modes?.mouseTrackingMode;
    return tracking === 'vt200' || tracking === 'drag' || tracking === 'any';
}

function dragPane(gesture: TouchGesture, terminal: Terminal, touch: Touch, binding: TouchBinding): void {
    const {scroll, momentum, diagnostics} = binding;
    gesture.rowHeight ??= terminal.element!.clientHeight / terminal.rows || 24;
    const rows = (gesture.y - touch.clientY) / gesture.rowHeight;
    const precision = tracksWheel(terminal) ? TOUCH_SCROLL_MULTIPLIER : 1;
    const lines = momentum?.visible ? rows : Math.trunc(rows * precision) / precision;
    if (!lines) return;
    const forward = (pending: number) => forwardDrag(gesture, terminal, pending, binding);
    gesture.y -= lines * gesture.rowHeight;
    const steps = lines * TOUCH_SCROLL_MULTIPLIER;
    if (momentum?.visible || scroll?.(steps, forward)) {
        diagnostics?.count('local');
        momentum?.move(steps * gesture.rowHeight);
        return;
    }
    forward(steps);
}

function forwardDrag(gesture: TouchGesture, terminal: Terminal, pending: number, binding: TouchBinding): void {
    if (!terminal.element || binding.signal.aborted || gesture.cancelled) return;
    const element = terminal.element;
    const anchor = {clientX: gesture.x, clientY: gesture.origin};
    if (!tracksWheel(terminal)) {
        binding.diagnostics?.count('untracked');
        forwardTerminalWheel(element, anchor, pending, TOUCH_WHEEL_LIMIT);
        return;
    }
    gesture.wheel ??= new TouchWheel(terminal.rows, element.clientHeight, steps => {
        if (binding.current() !== terminal || !tracksWheel(terminal) || gesture.cancelled) return;
        const emit = () => forwardTerminalWheel(element, anchor, steps, Math.abs(steps));
        if (binding.diagnostics) binding.diagnostics.dispatch(gesture.id, steps, emit);
        else emit();
    });
    gesture.wheel.move(pending, Math.abs(gesture.origin - gesture.lastY), gesture.last - gesture.started);
    if (gesture.ended) gesture.wheel.flush();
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

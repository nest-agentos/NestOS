// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {TerminalSettingsEditor} from '../../app-settings/src/editors/TerminalSettingsEditor';
import {t} from '@nestos/common';
import {WorkbenchTabs} from '../src/workbench/tabs';
import {bindTmuxTouchScroll} from '../../../libraries/terminal-ui/src/addons';
import {TerminalInput} from '../../../libraries/terminal-ui/src/input';
import {InputBatch} from '../../../libraries/terminal-ui/src/input-batch';
import {ScrollDiagnostics} from '../../../libraries/terminal-ui/src/scroll-diagnostics';
import {TouchWheel} from '../../../libraries/terminal-ui/src/touch-wheel';
import {TouchMomentum} from '../../../libraries/terminal-ui/src/touch-momentum';
import {TmuxHistory} from '../../../libraries/terminal-ui/src/tmux-history';

const state = vi.hoisted(() => ({data: undefined as undefined | ((data: string) => void), write: vi.fn(), dispose: vi.fn(), focus: vi.fn(),
    paste: vi.fn(), selection: '', scrollToLine: vi.fn(), select: vi.fn(), clearSelection: vi.fn(), lines: ['hello world', 'error: disk full', 'hello again'],
    modes: {applicationCursorKeysMode: false, bracketedPasteMode: false}, options: {fontSize: 13}}));
vi.mock('../../../libraries/terminal-ui/node_modules/@xterm/xterm/lib/xterm.js', () => ({Terminal: class {
    cols = 80; rows = 24;
    modes = state.modes;
    options = state.options;
    buffer = {active: {
        get length() { return state.lines.length; },
        getLine: (index: number) => state.lines[index] === undefined ? undefined : {translateToString: () => state.lines[index]!},
    }};
    element?: HTMLElement;
    loadAddon() {}
    open(screen: HTMLElement) {this.element = screen.appendChild(document.createElement('div'));}
    focus = state.focus; clear() {} reset() {}
    hasSelection() { return Boolean(state.selection); }
    getSelection() { return state.selection; }
    paste = state.paste;
    scrollToLine = state.scrollToLine; select = state.select; clearSelection = state.clearSelection;
    onData(callback: (data: string) => void) {state.data = callback;}
    resize() {} write(data: string, done?: () => void) {state.write(data); done?.();} dispose = state.dispose;
}}));
vi.mock('../../../libraries/terminal-ui/node_modules/@xterm/addon-fit/lib/addon-fit.js', () => ({FitAddon: class {proposeDimensions() {return {cols: 80, rows: 24};}}}));
const editors: TerminalSettingsEditor[] = [];
afterEach(async () => {await Promise.all(editors.splice(0).map(editor => editor.destroy())); document.body.replaceChildren(); state.modes.bracketedPasteMode = false; try { globalThis.localStorage?.clear?.(); } catch {} vi.unstubAllGlobals(); vi.clearAllMocks();});
function fixture(service?: Partial<NonNullable<ConstructorParameters<typeof TerminalSettingsEditor>[1]>>,
    options = {} as ConstructorParameters<typeof TerminalSettingsEditor>[2], remote?: Partial<NonNullable<ConstructorParameters<typeof TerminalSettingsEditor>[3]>>) {
    vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}});
    const container = document.createElement('div'); document.body.append(container);
    const editor = new TerminalSettingsEditor(container, service as ConstructorParameters<typeof TerminalSettingsEditor>[1],
        options, remote as ConstructorParameters<typeof TerminalSettingsEditor>[3]); editors.push(editor);
    return {editor, container};
}
it('explains unavailable server capability without offering an executable terminal', async () => {
    const {editor, container} = fixture(); await editor.render();
    expect(container.textContent).toContain(t('terminal.unavailable'));
    expect(container.querySelector<HTMLButtonElement>('[data-terminal=open]')!.disabled).toBe(true);
});
function delayedDictation() {
    const root = document.createElement('div'), error = vi.fn();
    const control = {button: document.createElement('button'), feedback: document.createElement('p'), reset: vi.fn(), destroy: vi.fn()};
    let resolve!: (value: typeof control) => void;
    const pending = new Promise<typeof control>(done => {resolve = done;});
    const create = vi.fn(() => pending);
    const input = new TerminalInput(root, key => key, async () => {}, async () => [], error, create);
    return {root, control, input, create, error, finish: async () => {resolve(control); await pending;}};
}
it('shares a pending dictation load and keeps a late microphone disabled while collapsed', async () => {
    const {input, control, create, finish} = delayedDictation();
    expect(create).not.toHaveBeenCalled();
    for (const visible of [true, false, true, false]) input.setDictationVisible(visible);
    await finish();
    expect(control.button.disabled).toBe(true);
    input.setDictationVisible(true);
    expect(control.button.disabled).toBe(false);
    expect(create).toHaveBeenCalledOnce();
    input.destroy();
});
it('disposes a late microphone after terminal destruction', async () => {
    const {input, control, finish} = delayedDictation();
    input.setDictationVisible(true);
    input.destroy();
    await finish();
    expect(control.destroy).toHaveBeenCalledOnce();
    expect(control.button.parentNode).toBeNull();
});
it('keeps the draft and retries a failed dictation load on reopen', async () => {
    const {input, create, error, finish, control, root} = delayedDictation();
    create.mockRejectedValueOnce(new Error('offline'));
    input.field.value = 'draft';
    input.setDictationVisible(true);
    await vi.waitFor(() => expect(root.querySelector('[role=status]')?.textContent).toBe('offline'));
    expect(error).not.toHaveBeenCalled();
    input.setDictationVisible(false);
    expect(root.querySelector('[role=status]')).toBeNull();
    input.setDictationVisible(true);
    await finish();
    expect(root.contains(control.button)).toBe(true);
    expect(input.field.value).toBe('draft');
    input.destroy();
});
it('dictates into the terminal draft and stops listening when the input bar closes', async () => {
    let recognition!: Recognition;
    class Recognition extends EventTarget {
        start = vi.fn();
        stop = vi.fn();
        abort = vi.fn();
        constructor() {super(); recognition = this;}
        final(transcript: string): void {
            this.dispatchEvent(Object.assign(new Event('result'), {resultIndex: 0, results: [{0: {transcript}, isFinal: true}]}));
        }
    }
    vi.stubGlobal('SpeechRecognition', Recognition);
    const session = {readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const toggle = container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!;
    const form = container.querySelector<HTMLFormElement>('.terminal-widget__input')!;
    const draft = form.querySelector('textarea')!;
    const findMic = () => form.querySelector<HTMLButtonElement>('[data-chat-action=dictation]');
    expect(findMic()).toBeNull();
    toggle.click();
    const mic = await vi.waitFor(() => {expect(findMic()).not.toBeNull(); return findMic()!;});
    expect(mic.querySelector('svg')).not.toBeNull();
    expect(mic.disabled).toBe(false);
    draft.value = 'echo';
    mic.click();
    recognition.final('hello');
    expect(draft.value).toBe('echo hello');
    expect(session.sendInput).not.toHaveBeenCalled();
    toggle.click();
    expect(recognition.abort).toHaveBeenCalledOnce();
    recognition.final('late');
    expect(draft.value).toBe('echo hello');
    toggle.click();
    form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledExactlyOnceWith('echo hello\r'));
});
it('sends Enter separately after a paste-enabled program receives the input bar text', async () => {
    let acknowledgePaste!: () => void;
    const sendInput = vi.fn<(data: string) => Promise<void>>().mockResolvedValue(undefined)
        .mockImplementationOnce(() => new Promise(resolve => {acknowledgePaste = resolve;}));
    const session = {sendInput, readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    state.modes.bracketedPasteMode = true;
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!.click();
    const form = container.querySelector<HTMLFormElement>('.terminal-widget__input')!;
    const draft = form.querySelector('textarea')!;
    draft.value = 'echo packed';
    form.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    await vi.waitFor(() => expect(sendInput).toHaveBeenCalledExactlyOnceWith('\x1b[200~echo packed\x1b[201~'));
    expect(draft.value).toBe('echo packed');
    acknowledgePaste();
    await vi.waitFor(() => expect(draft.value).toBe(''));
    expect(sendInput.mock.calls).toEqual([['\x1b[200~echo packed\x1b[201~'], ['\r']]);
});
it('sends a bare Enter from an empty composer and exposes an icon-only history toggle', async () => {
    const sendInput = vi.fn(async (_text: string) => {}), saveInput = vi.fn(async (_text: string) => {});
    const session = {sendInput, inputHistory: {saveInput, listInputs: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    state.modes.bracketedPasteMode = true;
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!.click();
    const form = container.querySelector<HTMLFormElement>('.terminal-widget__input')!;
    const send = form.querySelector<HTMLButtonElement>('button[type=submit]')!, draft = form.querySelector('textarea')!;
    const remember = form.querySelector<HTMLButtonElement>('.terminal-widget__remember')!;
    expect(remember.querySelector('svg')).not.toBeNull();
    expect(remember.textContent).toBe('');
    expect(remember.getAttribute('aria-label')).toBe(t('terminal.rememberInput'));
    expect(remember.getAttribute('aria-pressed')).toBe('true');
    send.click();
    await vi.waitFor(() => expect(sendInput).toHaveBeenCalledExactlyOnceWith('\r'));
    expect(saveInput).not.toHaveBeenCalled();
    remember.click();
    expect(remember.getAttribute('aria-pressed')).toBe('false');
    draft.value = 'echo disabled'; send.click();
    await vi.waitFor(() => expect(draft.value).toBe(''));
    expect(saveInput).not.toHaveBeenCalled();
    remember.click();
    draft.value = 'echo enabled'; send.click();
    await vi.waitFor(() => expect(saveInput).toHaveBeenCalledExactlyOnceWith('echo enabled'));
});
it('captures tmux touch scrolling and switches once per horizontal gesture', () => {
    const screen = document.createElement('div'), element = document.createElement('div');
    screen.append(element);
    const wheel = vi.fn(), switchWindow = vi.fn();
    element.addEventListener('wheel', wheel);
    const release = bindTmuxTouchScroll(screen, () => ({element} as never), switchWindow);
    const touch = (type: string, clientX: number, clientY: number) => {
        const event = new Event(type, {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'touches', {value: [{clientX, clientY}]});
        element.dispatchEvent(event);
        return event;
    };
    try {
        touch('touchstart', 100, 200);
        expect(touch('touchmove', 110, 145).defaultPrevented).toBe(true);
        expect(wheel.mock.calls.map(([event]) => event.deltaY)).toEqual([1, 1, 1, 1]);
        touch('touchstart', 150, 150);
        expect(touch('touchmove', 95, 155).defaultPrevented).toBe(true);
        touch('touchmove', 40, 130);
        touch('touchstart', 40, 130);
        touch('touchmove', 100, 135);
        expect(switchWindow.mock.calls).toEqual([[1], [-1]]);
        expect(wheel).toHaveBeenCalledTimes(4);
        touch('touchstart', 100, 100);
        touch('touchend', 100, 100);
        expect(wheel).toHaveBeenCalledTimes(4);
        touch('touchstart', 100, 100);
        touch('touchmove', 100, 350);
        expect(wheel.mock.calls.slice(4).map(([event]) => event.deltaY)).toEqual(Array(8).fill(-1));
    } finally { release(); }
});
it('uses the visible row height and preserves fast tmux swipe distance', () => {
    const screen = document.createElement('div');
    Object.defineProperty(screen, 'clientHeight', {value: 384});
    const scroll = vi.fn(() => true);
    const release = bindTmuxTouchScroll(screen, () => ({element: screen, rows: 24} as never), vi.fn(), scroll);
    try {
        for (const [type, clientY] of [['touchstart', 100], ['touchmove', 181], ['touchmove', 196]] as const) {
            const event = new Event(type, {bubbles: true, cancelable: true});
            Object.defineProperty(event, 'touches', {value: [{clientX: 100, clientY}]});
            screen.dispatchEvent(event);
        }
        expect(scroll.mock.calls.map(([lines]) => lines)).toEqual([-10, -2]);
    } finally { release(); }
});
function swipeProgram(duration: number, mode: string, pause = 0) {
    const element = document.createElement('div'), wheel = vi.fn();
    Object.defineProperty(element, 'clientHeight', {value: 640});
    element.addEventListener('wheel', wheel);
    const terminal = {element, rows: 40, modes: {mouseTrackingMode: mode}};
    const release = bindTmuxTouchScroll(element, () => terminal as never, vi.fn(), () => false);
    for (const [type, y, time] of [['touchstart', 100, 0], ['touchmove', 260, duration], ['touchend', 260, duration + pause]] as const) {
        const event = new Event(type, {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'timeStamp', {value: time});
        Object.defineProperty(event, 'touches', {value: type === 'touchend' ? [] : [{clientX: 100, clientY: y}]});
        element.dispatchEvent(event);
    }
    release();
    return wheel.mock.calls.map(([event]) => event.deltaY);
}
it('never sends an extra burst of wheel events when a swipe ends', () => {
    expect(swipeProgram(150, 'any')).toEqual(Array(32).fill(-1));
    expect(swipeProgram(500, 'any')).toHaveLength(8);
    expect(swipeProgram(150, 'any', 130)).toHaveLength(32);
    expect(swipeProgram(150, 'none')).toHaveLength(8);
    vi.stubGlobal('matchMedia', () => ({matches: true}));
    expect(swipeProgram(150, 'drag')).toHaveLength(8);
});
it('continues a touch on a detached xterm span, using the start position and only one page burst', () => {
    const element = document.createElement('div'), span = element.appendChild(document.createElement('span'));
    Object.defineProperty(element, 'clientHeight', {value: 640});
    element.getBoundingClientRect = () => ({top: 0, left: 0, right: 400, bottom: 640, height: 640} as DOMRect);
    const terminal = {element, rows: 40, modes: {mouseTrackingMode: 'any'}};
    const wheel = vi.fn(), release = bindTmuxTouchScroll(element, () => terminal as never, vi.fn(), () => false);
    element.addEventListener('wheel', wheel);
    const touch = (type: string, y: number, timeStamp: number) => {
        const event = new Event(type, {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'timeStamp', {value: timeStamp});
        Object.defineProperty(event, 'touches', {value: [{clientX: 100, clientY: y}]});
        span.dispatchEvent(event);
    };
    try {
        touch('touchstart', 360, 0);
        touch('touchmove', 384, 24);
        element.replaceChildren();
        touch('touchmove', 440, 80);
        expect(wheel).not.toHaveBeenCalled();
        touch('touchmove', 530, 155);
        expect(wheel).toHaveBeenCalledTimes(32);
        touch('touchmove', 585, 180); touch('touchend', 585, 190);
        touch('touchmove', 330, 200);
        expect(wheel.mock.calls.map(([e]) => e.clientY)).toEqual(Array(32).fill(360));
    } finally { release(); }
});
it('cancels a pending flick, flushes after a pause and lets a reversed drag take effect immediately', async () => {
    vi.useFakeTimers();
    const emit = vi.fn();
    try {
        const cancelled = new TouchWheel(40, 640, emit);
        cancelled.move(-2, 18, 20);
        cancelled.cancel();
        await vi.advanceTimersByTimeAsync(100);
        expect(emit).not.toHaveBeenCalled();
        const slow = new TouchWheel(40, 640, emit);
        slow.move(-2, 18, 20);
        await vi.advanceTimersByTimeAsync(85);
        slow.move(-4, 50, 140);
        const fast = new TouchWheel(40, 640, emit);
        fast.move(3, 25, 35); fast.move(20, 185, 210);
        fast.move(4, 220, 230); fast.move(-2, 200, 260); fast.flush();
        expect(emit.mock.calls).toEqual([[-2], [-4], [32], [-2]]);
    } finally { vi.useRealTimers(); }
});
it('retains at most one unsent page during consecutive long flicks', () => {
    const batch = new InputBatch();
    for (let gesture = 1; gesture <= 12; gesture++) {
        for (let i = 0; i < 35; i++) batch.append(String.fromCharCode(64 + gesture), {gesture, direction: -1, limit: 35});
    }
    expect(batch.data).toBe('L'.repeat(35));
    expect(batch.steps).toBe(35);
    batch.append('key');
    batch.append('d', {gesture: 13, direction: 1});
    expect(batch.data).toBe('L'.repeat(35) + 'keyd');
});
it('bounds unsent touch events and replaces only the trailing direction across keyboard input', () => {
    const batch = new InputBatch(), up = {gesture: 1, direction: -1}, down = {gesture: 2, direction: 1};
    batch.append('key');
    for (let i = 0; i < 24; i++) batch.append('u', up);
    expect(batch.data).toBe('key' + 'u'.repeat(8));
    batch.append('\r');
    batch.append('u', up);
    expect(batch.append('d', down)).toBe(1);
    batch.append('d', down);
    expect(batch.data).toBe('key' + 'u'.repeat(8) + '\rdd');
    expect(batch.discardTail()).toBe(2);
    expect(batch.data).toBe('key' + 'u'.repeat(8) + '\r');
});
it('reports a bounded slow wheel summary with separate queue, RPC and render timings', async () => {
    vi.useFakeTimers({toFake: ['performance', 'setTimeout', 'clearTimeout']});
    const report = vi.fn(), diag = new ScrollDiagnostics(() => 'test-id', report);
    const batch = new InputBatch();
    try {
        for (let id = 1; id <= 12; id++) diag.dispatch(id, -8, () => {
            for (let i = 0; i < 8; i++) diag.record(id, batch.append('private', diag.wheel));
        });
        await vi.advanceTimersByTimeAsync(450);
        const done = diag.begin(batch)!;
        await vi.advanceTimersByTimeAsync(45);
        diag.rendered();
        await vi.advanceTimersByTimeAsync(15);
        done();
        await vi.advanceTimersByTimeAsync(810);
        expect(report).toHaveBeenCalledExactlyOnceWith({operation: 'terminal.scroll', operationId: 'test-id',
            result: 'failure', stage: 'queue', code: 'TERMINAL_SCROLL_QUEUE_SLOW', durationMs: 450,
            scroll: expect.objectContaining({gestures: 12, steps: 96, dropped: 88, batches: 1, maxBatch: 8,
                forwarded: 96, received: 1, pending: 0, frames: 1, queueMs: 450, rpcMs: 60, frameMs: 45})});
        diag.record(13, 0);
        diag.begin(batch)!(true);
        expect(report).toHaveBeenCalledOnce();
    } finally {diag.reset(); vi.useRealTimers();}
});
it.each(['touch', 'wheel', 'queue', 'rpc', 'history', 'output'])('identifies a stalled %s even without a send receipt', async stage => {
    vi.useFakeTimers({toFake: ['performance', 'setTimeout', 'clearTimeout']});
    const report = vi.fn(), diag = new ScrollDiagnostics(() => 'test-id', report);
    const batch = new InputBatch();
    try {
        diag.touch('starts', 0);
        diag.count('pointerMoves');
        if (stage !== 'touch') {
            diag.touch('moves', 0, true);
            diag.count('vertical');
        }
        if (stage === 'queue' || stage === 'rpc') {
            diag.dispatch(1, 1, () => diag.record(1, batch.append('private', diag.wheel)));
            if (stage === 'rpc') diag.begin(batch);
        } else if (stage === 'history') diag.history();
        else if (stage === 'wheel') diag.dispatch(1, 3, () => {});
        else if (stage === 'output') diag.output(true);
        await vi.advanceTimersByTimeAsync(810);
        expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({stage, scroll: expect.objectContaining({
            starts: 1, pointerMoves: 1, detached: Number(stage !== 'touch'), received: 0,
            pending: Number(['queue', 'rpc', 'history'].includes(stage)),
        })}));
        expect(JSON.stringify(report.mock.calls)).not.toContain('private');
    } finally { diag.reset(); vi.useRealTimers(); }
});
it('keeps the latest direction during delayed sends and preserves interleaved keystrokes', async () => {
    let finish!: () => void;
    const sendInput = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => {finish = resolve;}));
    const session = {tmux: {listWindows: vi.fn(async () => [])}, sendInput,
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        resizeTerminal: vi.fn(), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const live = container.querySelector<HTMLElement>('.terminal-widget__screen > div')!;
    const modes = state.modes as {mouseTrackingMode?: string};
    modes.mouseTrackingMode = 'drag';
    const up = '\x1b[<64;1;1M', down = '\x1b[<65;1;1M';
    live.addEventListener('wheel', e => state.data?.(e.deltaY < 0 ? up : down));
    const touch = (type: string, clientY: number) => live.dispatchEvent(Object.assign(new Event(type, {bubbles: true}),
        {touches: [{clientX: 100, clientY}]}));
    const swipe = (y: number) => {touch('touchstart', 220); touch('touchmove', y); touch('touchend', y);};
    try {
        swipe(100);
        await vi.waitFor(() => expect(sendInput).toHaveBeenCalledExactlyOnceWith(down.repeat(8)));
        state.data?.('x');
        for (let i = 0; i < 12; i++) swipe(100);
        swipe(340);
        state.data?.('\r');
        finish();
        await vi.waitFor(() => expect(sendInput.mock.calls).toEqual([[down.repeat(8)], ['x' + up.repeat(8) + '\r']]));
    } finally {delete modes.mouseTrackingMode; finish?.();}
});
it('keeps fast wheel summaries local and cancels pending diagnostics on hide', async () => {
    vi.useFakeTimers({toFake: ['performance', 'setTimeout', 'clearTimeout']});
    const report = vi.fn(), diag = new ScrollDiagnostics(() => 'test-id', report);
    const batch = new InputBatch();
    try {
        diag.record(1, batch.append('wheel', {gesture: 1, direction: 1}));
        diag.begin(batch)!();
        await vi.advanceTimersByTimeAsync(850);
        diag.record(2, 0);
        const done = diag.begin(batch)!;
        diag.reset();
        done(true);
        await vi.advanceTimersByTimeAsync(850);
        expect(report).not.toHaveBeenCalled();
    } finally {diag.reset(); vi.useRealTimers();}
});
it('combines moves per frame and continues a long flick smoothly for most of a viewport', () => {
    const output = document.createElement('pre'), momentum = new TouchMomentum(output);
    Object.defineProperty(output, 'clientHeight', {value: 1000});
    output.scrollTop = 2000;
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    momentum.start();
    momentum.move(-4); momentum.move(-6);
    expect(frames).toHaveLength(1);
    expect(output.scrollTop).toBe(2000);
    frames.shift()!(performance.now());
    expect(output.scrollTop).toBe(1990);
    momentum.release(-1);
    let now = performance.now();
    for (let i = 0; frames.length && i < 100; i++) {
        const prior = output.scrollTop;
        frames.shift()!(now += 16);
        expect(prior - output.scrollTop).toBeGreaterThan(0);
        expect(prior - output.scrollTop).toBeLessThan(100);
    }
    expect(output.scrollTop).toBeCloseTo(1190, -1);
    expect(frames).toHaveLength(0);
});
it('sends the first tmux scroll immediately and coalesces movement during a slow request', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    let finish!: () => void;
    const error = vi.fn();
    const send = vi.fn<(lines: number) => Promise<void>>().mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}))
        .mockRejectedValueOnce(new Error('Cannot scroll the tmux pane history')).mockResolvedValue(undefined);
    const history = new TmuxHistory(send, error);
    try {
        history.scroll(-2);
        expect(send.mock.calls).toEqual([[-2]]);
        history.scroll(-3);
        history.scroll(-5);
        await vi.advanceTimersByTimeAsync(150);
        expect(send).toHaveBeenCalledTimes(1);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(send.mock.calls).toEqual([[-2], [-8]]);
        expect(error).toHaveBeenCalledOnce();
        history.scroll(-4);
        history.scroll(0);
        await vi.advanceTimersByTimeAsync(100);
        expect(send.mock.calls).toEqual([[-2], [-8], [0]]);
    } finally {history.destroy(); vi.useRealTimers();}
});
it('coalesces rapid tmux scrolls even when the host acknowledges them immediately', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    const send = vi.fn(async (_lines: number) => {});
    const history = new TmuxHistory(send, vi.fn());
    try {
        history.scroll(-1);
        await vi.advanceTimersByTimeAsync(25);
        history.scroll(-2);
        await vi.advanceTimersByTimeAsync(60);
        history.scroll(-3);
        expect(send.mock.calls).toEqual([[-1]]);
        await vi.advanceTimersByTimeAsync(25);
        expect(send.mock.calls).toEqual([[-1], [-5]]);
    } finally {history.destroy(); vi.useRealTimers();}
});
it('loads one bounded tmux snapshot and lets the browser scroll it even without a server response to later gestures', async () => {
    let finish!: (snapshot: {text: string; top: number; truncated: boolean}) => void;
    const capturePane = vi.fn(() => new Promise(resolve => {finish = resolve;}));
    const scrollHistory = vi.fn(async () => {});
    const session = {tmux: {capturePane, scrollHistory, listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const screen = container.querySelector('.terminal-widget__screen--tmux')!;
    const live = screen.firstElementChild!;
    const touch = (node: Element, type: string, clientY: number) => {
        const event = new Event(type, {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'touches', {value: [{clientX: 100, clientY}]});
        node.dispatchEvent(event);
        return event.defaultPrevented;
    };
    touch(live, 'touchstart', 100);
    expect(touch(live, 'touchmove', 150)).toBe(true);
    touch(live, 'touchmove', 200);
    await vi.waitFor(() => expect(capturePane).toHaveBeenCalledExactlyOnceWith(600));
    finish({text: 'pane history', top: 100, truncated: true});
    const viewer = screen.querySelector<HTMLElement>('.terminal-widget__pane-history')!;
    const output = viewer.querySelector('pre')!;
    await vi.waitFor(() => expect(output.textContent).toBe('pane history'));
    touch(output, 'touchstart', 100);
    expect(touch(output, 'touchmove', 160)).toBe(false);
    expect(viewer.querySelector('button')).toBeNull();
    container.querySelector<HTMLButtonElement>('[data-terminal=tmux-live]')!.click();
    expect(viewer.hidden).toBe(true);
    expect(output.textContent).toBe('');
    expect(capturePane).toHaveBeenCalledTimes(1);
    expect(scrollHistory).not.toHaveBeenCalled();
});
it('starts a fresh scroll after an initial history failure without replaying the failed gesture', async () => {
    const readPaneHistory = vi.fn().mockRejectedValueOnce(new Error('Offline'))
        .mockResolvedValue({text: '', top: 0, truncated: false, alternateScreen: 'application'});
    const session = {tmux: {readPaneHistory, listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(), resizeTerminal: vi.fn(), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const live = container.querySelector<HTMLElement>('.terminal-widget__screen > div')!;
    const wheel = vi.fn();
    live.addEventListener('wheel', wheel);
    const touch = (type: string, clientY: number) => live.dispatchEvent(Object.assign(new Event(type, {bubbles: true}),
        {touches: [{clientX: 100, clientY}]}));
    touch('touchstart', 100); touch('touchmove', 200); touch('touchend', 200);
    await vi.waitFor(() => expect(container.querySelector('.terminal-widget__pane-history-notice')?.textContent).toBe('Offline'));
    expect(wheel).not.toHaveBeenCalled();
    touch('touchstart', 100); touch('touchmove', 130); touch('touchend', 130);
    await vi.waitFor(() => expect(wheel).toHaveBeenCalledTimes(2));
    expect(readPaneHistory).toHaveBeenCalledTimes(2);
});
it('continues a flick after the first tmux snapshot arrives and stops on a new touch', async () => {
    let finish!: (value: unknown) => void;
    const readPaneHistory = vi.fn(() => new Promise(resolve => {finish = resolve;}));
    const session = {tmux: {readPaneHistory, listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(), resizeTerminal: vi.fn(), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const live = container.querySelector<HTMLElement>('.terminal-widget__screen > div')!;
    const output = container.querySelector<HTMLElement>('.terminal-widget__pane-history pre')!;
    const touch = (type: string, clientY: number) => live.dispatchEvent(Object.assign(new Event(type, {bubbles: true}),
        {touches: [{clientX: 100, clientY}]}));
    touch('touchstart', 100); touch('touchmove', 160); touch('touchend', 160);
    await vi.waitFor(() => expect(readPaneHistory).toHaveBeenCalledOnce());
    const frame = vi.fn(), cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', frame.mockReturnValue(42));
    vi.stubGlobal('cancelAnimationFrame', cancel);
    finish({text: 'history', top: 200, truncated: false});
    await vi.waitFor(() => expect(frame).toHaveBeenCalledOnce());
    const start = output.scrollTop;
    frame.mock.calls[0]![0](performance.now() + 16);
    expect(output.scrollTop).toBeLessThan(start);
    output.dispatchEvent(new Event('touchstart'));
    expect(cancel).toHaveBeenCalledWith(42);
    expect(session.sendInput).not.toHaveBeenCalled();
    expect(readPaneHistory).toHaveBeenCalledOnce();
});
it('loads older tmux output once near the top and preserves the current reading position', async () => {
    let finish!: (page: {text: string; top: number; truncated: boolean}) => void;
    const readPaneHistory = vi.fn()
        .mockResolvedValueOnce({text: 'row 3\nrow 4\n', top: 2, truncated: true, before: 'older'})
        .mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    const session = {tmux: {readPaneHistory, listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    container.querySelector<HTMLButtonElement>('[data-terminal=tmux-history]')!.click();
    const output = container.querySelector<HTMLElement>('.terminal-widget__pane-history > pre')!;
    await vi.waitFor(() => expect(output.textContent).toBe('row 3\nrow 4\n'));
    expect(readPaneHistory.mock.calls).toEqual([[]]);
    Object.defineProperty(output, 'scrollHeight', {get: () => output.textContent!.split('\n').length * 20});
    Object.defineProperty(output, 'clientHeight', {value: 20});
    output.scrollTop = 100;
    output.dispatchEvent(new Event('scroll'));
    expect(readPaneHistory).toHaveBeenCalledTimes(1);
    output.scrollTop = 5;
    output.dispatchEvent(new Event('scroll'));
    output.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(readPaneHistory.mock.calls).toEqual([[], ['older']]));
    expect(output.parentElement?.querySelector('[role=status]')?.textContent).toBe('');
    expect(output.parentElement?.querySelector('button')).toBeNull();
    output.scrollTop = 10;
    finish({text: 'row 1\nrow 2\n', top: 0, truncated: false});
    await vi.waitFor(() => expect(output.textContent).toBe('row 1\nrow 2\nrow 3\nrow 4\n'));
    expect(output.scrollTop).toBe(50);
    expect(readPaneHistory).toHaveBeenCalledTimes(2);
});
it('forwards the first drag directly when the active pane and xterm both track the mouse', async () => {
    const readPaneHistory = vi.fn(async () => ({text: '', top: 0, truncated: false}));
    const listWindows = vi.fn(async () => [{id: '@1', index: 1, name: 'app', active: true, applicationWheel: true}]);
    const session = {tmux: {readPaneHistory, listWindows},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    await vi.waitFor(() => expect(listWindows).toHaveBeenCalled());
    const live = container.querySelector<HTMLElement>('.terminal-widget__screen > div')!;
    const wheel = vi.fn();
    live.addEventListener('wheel', wheel);
    const touch = (type: string, clientY: number) => {
        const event = new Event(type, {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'touches', {value: [{clientX: 50, clientY}]});
        live.dispatchEvent(event);
    };
    const modes = state.modes as {mouseTrackingMode?: string};
    modes.mouseTrackingMode = 'vt200';
    try {
        const reports = ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b]10;rgb:eeee/dddd/cccc\x1b\\', '\x1b[I', '\x1b[O'];
        reports.forEach(report => state.data?.(report));
        await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledWith(reports.join('')));
        touch('touchstart', 100); touch('touchmove', 155); touch('touchend', 155);
        expect(wheel).toHaveBeenCalled();
        expect(readPaneHistory).not.toHaveBeenCalled();
        state.data?.('x');
        touch('touchstart', 100); touch('touchmove', 155);
        await vi.waitFor(() => expect(readPaneHistory).toHaveBeenCalledOnce());
    } finally {delete modes.mouseTrackingMode;}
});
it('leaves full-screen history and vertical touch gestures with the running application', async () => {
    const readPaneHistory = vi.fn(async () => ({text: '', top: 0, truncated: false, alternateScreen: 'application'}));
    const session = {tmux: {readPaneHistory, listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const live = container.querySelector<HTMLElement>('.terminal-widget__screen > div')!;
    const wheel = vi.fn();
    live.addEventListener('wheel', wheel);
    const touch = (type: string, clientY: number) => {
        const event = new Event(type, {bubbles: true, cancelable: true});
        Object.defineProperty(event, 'touches', {value: [{clientX: 50, clientY}]});
        live.dispatchEvent(event);
    };
    touch('touchstart', 100); touch('touchmove', 155);
    const viewer = container.querySelector<HTMLElement>('.terminal-widget__pane-history')!;
    await vi.waitFor(() => expect(viewer.hidden).toBe(true));
    expect(viewer.querySelector('[role=status]')?.textContent).toBe('');
    expect(wheel).toHaveBeenCalledTimes(4);
    touch('touchmove', 200);
    expect(wheel).toHaveBeenCalledTimes(8);
    expect(readPaneHistory).toHaveBeenCalledOnce();
    expect(viewer.querySelector('pre')?.hidden).toBe(true);
    expect(container.querySelector('.terminal-widget__screen--history')).toBeNull();
    state.data?.('x');
    await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledWith('x'));
    expect(viewer.hidden).toBe(true);
});
it('fetches a fresh latest page on demand and preserves the displayed history on failure', async () => {
    const readPaneHistory = vi.fn()
        .mockResolvedValueOnce({text: 'old latest\n', top: 3, truncated: true, before: 'old-cursor'})
        .mockRejectedValueOnce(new Error('Capture unavailable'))
        .mockResolvedValueOnce({text: 'new latest\n', top: 4, truncated: true, before: 'new-cursor'})
        .mockResolvedValueOnce({text: 'new earlier\n', top: 0, truncated: false});
    const session = {tmux: {readPaneHistory, listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    container.querySelector<HTMLButtonElement>('[data-terminal=tmux-history]')!.click();
    const viewer = container.querySelector('.terminal-widget__pane-history')!;
    const output = viewer.querySelector('pre')!;
    const menu = container.querySelector('.terminal-widget__menu-controls')!;
    const menuButtons = [...menu.querySelectorAll('button')];
    const older = menuButtons.find(button => button.textContent === t('terminal.tmuxHistoryOlder'))!;
    const latest = menuButtons.find(button => button.textContent === t('terminal.tmuxHistoryLatest'))!;
    await vi.waitFor(() => expect(output.textContent).toBe('old latest\n'));
    latest.click(); latest.click();
    await vi.waitFor(() => expect(viewer.querySelector('[role=status]')?.textContent).toBe('Capture unavailable'));
    expect(readPaneHistory.mock.calls).toEqual([[], []]);
    expect(output.textContent).toBe('old latest\n');
    latest.click();
    await vi.waitFor(() => expect(output.textContent).toBe('new latest\n'));
    older.click();
    await vi.waitFor(() => expect(output.textContent).toBe('new earlier\nnew latest\n'));
    expect(readPaneHistory.mock.calls).toEqual([[], [], [], ['new-cursor']]);
});
it('switches native tmux windows and fills input history without sending it', async () => {
    let active = '@1';
    const windows = {selectWindow: vi.fn(async id => { active = id; }),
        scrollHistory: vi.fn(async (_lines: number) => {}),
        listWindows: vi.fn(async () => ['@1', '@2'].map((id, index) => ({id, index, name: 'shell-' + index, active: active === id})))};
    const inputHistory = {listInputs: vi.fn(async () => ['echo saved']), saveInput: vi.fn(async () => {})};
    const session = {id: 'tmux', tmux: windows, inputHistory,
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const listLocalSessions = vi.fn(async () => ['main']), attachLocalSession = vi.fn(async () => session);
    const listConnections = vi.fn(async () => []);
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session), listLocalSessions, attachLocalSession}, undefined, {listConnections});
    await editor.render();
    expect(listLocalSessions).not.toHaveBeenCalled();
    expect(listConnections).not.toHaveBeenCalled();
    const mode = container.querySelector<HTMLSelectElement>('.settings-terminal__mode')!;
    mode.value = '1'; mode.dispatchEvent(new Event('change'));
    const panel = container.querySelector<HTMLElement>('[role=tabpanel]:not([hidden])')!;
    await vi.waitFor(() => expect(panel.querySelector('select')?.value).toBe('main'));
    [...panel.querySelectorAll('button')].find(button => button.textContent === t('terminal.ssh.connect'))!.click();
    await vi.waitFor(() => expect(container.querySelector('.settings-terminal__status-slot [data-id="@2"]')).toBeTruthy());
    expect(container.querySelector('.settings-terminal__status-slot .terminal-widget__status')?.textContent).toBe('main ▾');
    container.querySelector<HTMLButtonElement>('.settings-terminal__status-slot [data-id="@2"]')!.click();
    await vi.waitFor(() => expect(container.querySelector('.settings-terminal__status-slot [data-id="@2"]')?.getAttribute('aria-pressed')).toBe('true'));
    expect(windows.selectWindow).toHaveBeenCalledWith('@2');
    container.querySelector<HTMLButtonElement>('[data-terminal=tmux-history]')!.click();
    await vi.waitFor(() => expect(windows.scrollHistory).toHaveBeenCalledWith(-23));
    container.querySelector<HTMLButtonElement>('[data-terminal=tmux-live]')!.click();
    await vi.waitFor(() => expect(windows.scrollHistory).toHaveBeenLastCalledWith(0));
    const input = panel.querySelector('textarea')!;
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'r', ctrlKey: true}));
    await vi.waitFor(() => expect(panel.querySelector('.terminal-widget__history button')?.textContent).toBe('echo saved'));
    panel.querySelector<HTMLButtonElement>('.terminal-widget__history button')!.click();
    expect(input.value).toBe('echo saved');
    expect(session.sendInput).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter'}));
    await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledWith('echo saved\r'));
    expect(inputHistory.saveInput).toHaveBeenCalledWith('echo saved');
    mode.value = '2'; mode.dispatchEvent(new Event('change'));
    expect(panel.hidden).toBe(true);
    expect(session.dispose).not.toHaveBeenCalled();
});
it('waits for tmux window selection before copying the pane and jumps to its latest output', async () => {
    let active = '@1', select!: () => void;
    const tmux = {
        listWindows: vi.fn(async () => ['@1', '@2'].map((id, index) => ({id, index, name: id, active: id === active}))),
        selectWindow: vi.fn(async (id: string) => {await new Promise<void>(done => {select = done;}); active = id;}),
        capturePane: vi.fn(async () => ({text: active + ' history', top: 0, truncated: false})),
        scrollHistory: vi.fn(async (_lines: number) => {}),
    };
    const session = {tmux, readOutput: vi.fn(async () => ({output: 'browser cache', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const dialog = container.querySelector<HTMLDialogElement>('.terminal-widget__copy-dialog')!;
    dialog.showModal = () => {dialog.open = true;};
    dialog.close = () => {dialog.open = false;};
    await vi.waitFor(() => expect(container.querySelector('[data-id="@2"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-id="@2"]')!.click();
    container.querySelector<HTMLButtonElement>('[data-terminal=copy]')!.click();
    await vi.waitFor(() => expect(tmux.selectWindow).toHaveBeenCalledWith('@2'));
    expect(tmux.capturePane).not.toHaveBeenCalled();
    select();
    const output = dialog.querySelector('pre')!;
    await vi.waitFor(() => expect(output.textContent).toBe('@2 history'));
    Object.defineProperty(output, 'scrollHeight', {value: 1200});
    [...dialog.querySelectorAll('button')].find(button => button.textContent === t('terminal.jumpBottom'))!.click();
    expect(output.scrollTop).toBe(1200);
    [...dialog.querySelectorAll('button')].find(button => button.textContent === t('action.close'))!.click();
    container.querySelector<HTMLButtonElement>('[data-terminal=jump-bottom]')!.click();
    await vi.waitFor(() => expect(tmux.scrollHistory).toHaveBeenCalledWith(0));
});
it('mounts the terminal as terminal and uses the shared maximized title bar controls', async () => {
    const workbench = document.createElement('div'); document.body.append(workbench);
    const tabs = new WorkbenchTabs(workbench, {async activate() {}, async dispose() {}, empty() {}, error: vi.fn()});
    const tab = await tabs.open('terminal', t('terminal.title'));
    const editor = new TerminalSettingsEditor(tab.panel, undefined, {
        mountTitleBar: (root, parts, options) => tabs.mountTitleBar(root, parts, undefined, options?.inlineWindowControls),
    } as ConstructorParameters<typeof TerminalSettingsEditor>[2]);
    try {
        await editor.render();
        const titleBar = tab.panel.querySelector('#terminal > .ui-content-titlebar')!;
        expect(workbench.querySelector('[data-tab-id="terminal"]')).not.toBeNull();
        const menu = titleBar.querySelector<HTMLDetailsElement>('.terminal-widget__more:not([hidden])')!;
        expect(menu.querySelector('.workbench-window-list')).not.toBeNull();
        expect(menu.querySelector('.workbench-tabs__title-pin')).not.toBeNull();
        menu.open = true;
        titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__title-maximize')!.click();
        const restore = titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__restore')!;
        titleBar.querySelector<HTMLButtonElement>('.workbench-tabs__title-pin')!.click();
        expect(tab.pinned).toBe(true);
        restore.click();
        expect(workbench.dataset.maximized).toBeUndefined();
    } finally {
        await editor.destroy();
        await tabs.destroy();
    }
});
it('streams output, sends Ctrl+C, and releases the server process when the editor closes', async () => {
    const session = {id: 'terminal-id', readOutput: vi.fn(async () => ({output: 'server output', cursor: 13, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async (_data: string) => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)}); await editor.render();
    await vi.waitFor(() => expect(state.write).toHaveBeenCalledWith('server output'));
    container.querySelector<HTMLButtonElement>('[data-terminal=interrupt]')!.click();
    await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledWith('\x03'));
    await editor.destroy(); editors.splice(editors.indexOf(editor), 1);
    expect(session.dispose).toHaveBeenCalledOnce(); expect(state.dispose).toHaveBeenCalledOnce();
});
it('focuses the live screen and sends typed keys without opening the composer or waiting for a timer', async () => {
    const session = {readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async (_data: string) => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    state.focus.mockClear();
    container.querySelector<HTMLElement>('.terminal-widget__screen > div')!.click();
    expect(state.focus).toHaveBeenCalledOnce();
    expect(container.querySelector('.terminal-widget__composer')?.getAttribute('data-collapsed')).toBe('true');
    state.data!('a'); state.data!('b');
    await Promise.resolve();
    await Promise.resolve();
    expect(session.sendInput).toHaveBeenCalledExactlyOnceWith('ab');
});
it('shows output truncation under connection information while continuing to display output', async () => {
    const session = {
        readOutput: vi.fn(async () => ({output: 'remaining output', cursor: 9, truncated: true, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
    };
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    await vi.waitFor(() => expect(state.write).toHaveBeenCalledWith('remaining output'));
    expect(container.querySelector('.terminal-widget__info-error')?.textContent).toBe(t('terminal.truncated'));
    expect(container.querySelector<HTMLElement>('.terminal-widget__status-message')?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>('.terminal-widget__status')?.dataset.state).toBe('connected');
});
it('copies only the explicitly selected output and clears the snapshot on close', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('Clipboard denied')).mockResolvedValueOnce(undefined);
    vi.stubGlobal('navigator', Object.create(navigator, {clipboard: {value: {writeText}}}));
    const session = {
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
    };
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const dialog = container.querySelector<HTMLDialogElement>('.terminal-widget__copy-dialog')!;
    dialog.showModal = () => {dialog.open = true;};
    dialog.close = () => {dialog.open = false;};
    container.querySelector<HTMLButtonElement>('[data-terminal=copy]')!.click();
    const output = dialog.querySelector('pre')!, copy = dialog.querySelector('button')!;
    expect(copy.disabled).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    const range = document.createRange();
    range.setStart(output.firstChild!, 0); range.setEnd(output.firstChild!, 5);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    expect(copy.disabled).toBe(false);
    copy.click();
    await vi.waitFor(() => expect(dialog.textContent).toContain(t('terminal.copyFailed')));
    expect(document.getSelection()!.toString()).toBe('hello');
    copy.click();
    await vi.waitFor(() => expect(dialog.textContent).toContain(t('terminal.copyDone')));
    expect(writeText.mock.calls).toEqual([['hello'], ['hello']]);
    expect(session.sendInput).not.toHaveBeenCalled();
    [...dialog.querySelectorAll('button')].find(button => button.textContent === t('action.close'))!.click();
    expect(output.textContent).toBe('');
});
it('disposes a terminal that finishes opening after the editor was destroyed', async () => {
    let resolve!: (session: never) => void;
    const service = {openTerminal: vi.fn(() => new Promise<never>(done => {resolve = done;}))};
    const {editor} = fixture(service), rendering = editor.render();
    await vi.waitFor(() => expect(service.openTerminal).toHaveBeenCalledOnce());
    await editor.destroy(); editors.splice(editors.indexOf(editor), 1);
    const dispose = vi.fn(async () => {}); resolve({dispose} as never); await rendering;
    expect(dispose).toHaveBeenCalledOnce();
});
it('uses only the new suffix of in-flight notifications and reads across gaps', async () => {
    let notify!: (cursor: number, ended: boolean, start?: number, chunk?: string) => void;
    let finish!: (value: unknown) => void;
    const readOutput = vi.fn().mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}))
        .mockResolvedValue({output: 'gh', cursor: 8, hasMore: false});
    const session = {tmux: {listWindows: vi.fn(async () => [])}, readOutput,
        onOutput: async (listener: typeof notify) => {notify = listener; return () => {};},
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    await vi.waitFor(() => expect(readOutput).toHaveBeenCalledOnce());
    notify(4, false, 2, 'cd');
    notify(6, false, 4, 'ef');
    finish({output: 'abc', cursor: 3, hasMore: false});
    await vi.waitFor(() => expect(state.write.mock.calls).toEqual([['abc'], ['def']]));
    notify(8, false, 7, 'h');
    await vi.waitFor(() => expect(state.write).toHaveBeenLastCalledWith('gh'));
    expect(readOutput.mock.calls).toEqual([[0], [6]]);
});
it('stops after a complete tmux backlog and still reads new scroll output immediately', async () => {
    let notify!: (cursor: number, ended: boolean) => void;
    const output = 'x'.repeat(262144);
    const readOutput = vi.fn().mockResolvedValueOnce({output, cursor: output.length, hasMore: false})
        .mockResolvedValue({output: 'scroll', cursor: output.length + 6, hasMore: false});
    const session = {tmux: {listWindows: vi.fn(async () => [])}, readOutput,
        onOutput: async (listener: typeof notify) => {notify = listener; return () => {};},
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    await vi.waitFor(() => expect(state.write).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(readOutput).toHaveBeenCalledOnce();
    notify(output.length + 6, false);
    await vi.waitFor(() => expect(state.write).toHaveBeenLastCalledWith('scroll'));
    expect(readOutput.mock.calls).toEqual([[0], [output.length]]);
});
it('recovers a temporary output read failure on the existing terminal without reopening it', async () => {
    const page = {output: 'read after interruption', cursor: 22, truncated: false, exited: false, exitCode: null};
    const interruption = Object.assign(new Error('Application connection interrupted'), {code: 'HTTP_CONNECTION_LOST'});
    const readOutput = vi.fn().mockRejectedValueOnce(interruption).mockResolvedValue(page);
    const listWindows = vi.fn().mockRejectedValueOnce(interruption).mockResolvedValue([]);
    const session = {tmux: {listWindows}, readOutput, sendInput: vi.fn(async () => {}),
        resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const openTerminal = vi.fn(async () => session);
    const {editor, container} = fixture({openTerminal});
    await editor.render();
    const title = container.querySelector<HTMLButtonElement>('.terminal-widget__status')!;
    expect(title.dataset.state).toBe('connecting');
    expect(container.textContent).not.toContain('Application connection interrupted');
    await vi.waitFor(() => expect(title.dataset.state).toBe('connected'));
    expect(state.write).toHaveBeenCalledWith(page.output);
    expect(readOutput.mock.calls.slice(0, 2)).toEqual([[0], [0]]);
    expect(openTerminal).toHaveBeenCalledOnce();
    expect(session.dispose).not.toHaveBeenCalled();
});
it('keeps an unconfirmed input from replaying after a transport failure', async () => {
    const failure = Object.assign(new Error('Application connection interrupted'), {code: 'HTTP_CONNECTION_LOST', outcome: 'unknown'});
    const sendInput = vi.fn().mockRejectedValue(failure);
    const session = {sendInput, readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: async () => session});
    await editor.render();
    state.data!('possibly sent');
    const title = container.querySelector<HTMLButtonElement>('.terminal-widget__status')!;
    await vi.waitFor(() => expect(title.dataset.state).toBe('expired'));
    expect(title.disabled).toBe(false);
    expect(title.title).toContain(t('terminal.inputUnconfirmed'));
    state.data!('not sent');
    expect(sendInput).toHaveBeenCalledExactlyOnceWith('possibly sent');
});
it('stops sending after an input failure and shows the actionable server error', async () => {
    const session = {id: 'failed-terminal', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async (_data: string) => {
            throw Object.assign(new Error('Server terminal write failed; close and reopen the terminal'), {code: 'ECAPABILITY'});
        }),
        resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)}); await editor.render();
    state.data!('echo once\r');
    await vi.waitFor(() => expect(container.textContent).toContain('close and reopen the terminal'));
    state.data!('echo never\r');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(session.sendInput).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLButtonElement>('[data-terminal=open]')!.disabled).toBe(false);
});
it('keeps the expired session name as a reconnect button and preserves the unsent draft', async () => {
    const expiry = Object.assign(new Error(t('httpApp.viewRecovering')), {code: 'ECAPABILITY', viewReason: 'VIEW_EXPIRED'});
    const replacement = {
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
    };
    const prior = {...replacement, sendInput: vi.fn(async () => {throw expiry;}), dispose: vi.fn(async () => {})};
    const attachLocalSession = vi.fn().mockResolvedValueOnce(prior).mockResolvedValueOnce(replacement);
    const {editor, container} = fixture({openTerminal: vi.fn(async () => replacement),
        listLocalSessions: vi.fn(async () => ['main']), attachLocalSession});
    await editor.render();
    const mode = container.querySelector<HTMLSelectElement>('.settings-terminal__mode')!;
    mode.value = '1'; mode.dispatchEvent(new Event('change'));
    const panel = container.querySelector<HTMLElement>('[role=tabpanel]:not([hidden])')!;
    await vi.waitFor(() => expect(panel.querySelector('select')?.value).toBe('main'));
    [...panel.querySelectorAll('button')].find(button => button.textContent === t('terminal.ssh.connect'))!.click();
    const title = () => container.querySelector<HTMLButtonElement>('.settings-terminal__status-slot .terminal-widget__status')!;
    await vi.waitFor(() => expect(title()?.dataset.state).toBe('connected'));
    container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!.click();
    const draft = panel.querySelector<HTMLTextAreaElement>('.terminal-widget__input textarea')!;
    draft.value = 'unsent draft';
    state.data!('uncertain input');
    await vi.waitFor(() => expect(title().dataset.state).toBe('expired'));
    expect(title().textContent).toBe('main');
    expect(title().title).toBe(t('terminal.reconnect'));
    expect(panel.querySelector<HTMLElement>('.terminal-widget__status-message')!.hidden).toBe(true);
    expect(container.textContent).not.toContain(t('httpApp.viewRecovering'));
    expect(attachLocalSession.mock.calls).toEqual([['main']]);
    title().click();
    await vi.waitFor(() => expect(title().dataset.state).toBe('connected'));
    expect(attachLocalSession.mock.calls).toEqual([['main'], ['main']]);
    expect(draft.value).toBe('unsent draft');
    expect(panel.querySelector('fieldset')!.hidden).toBe(true);
    expect(replacement.sendInput).not.toHaveBeenCalled();
});
it.each([false, true])('attempts one in-place tmux recovery and shows red if it cannot reconnect (%s)', async failure => {
    const expiry = Object.assign(new Error(t('httpApp.viewRecovering')), {code: 'ECAPABILITY', viewReason: 'VIEW_NOT_FOUND'});
    const replacement = {tmux: {listWindows: vi.fn(async () => [])},
        readOutput: vi.fn(async () => ({output: 'connected', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const prior = {...replacement, sendInput: vi.fn().mockRejectedValue(expiry), dispose: vi.fn(async () => {})};
    const openTerminal = vi.fn().mockResolvedValueOnce(prior);
    if (failure) openTerminal.mockRejectedValueOnce(new Error('Target session closed'));
    else openTerminal.mockResolvedValueOnce(replacement);
    const {editor, container} = fixture({openTerminal});
    await editor.render();
    container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!.click();
    const draft = container.querySelector<HTMLTextAreaElement>('.terminal-widget__input textarea')!;
    draft.value = 'unsent draft';
    state.data!('possible delivery');
    await vi.waitFor(() => expect(openTerminal).toHaveBeenCalledTimes(2));
    const title = container.querySelector<HTMLButtonElement>('.terminal-widget__status')!;
    await vi.waitFor(() => expect(title.dataset.state).toBe(failure ? 'expired' : 'connected'));
    if (failure) expect(title.title).toContain('Target session closed');
    expect(container.querySelector<HTMLElement>('.terminal-widget__status-message')!.hidden).toBe(true);
    expect(container.textContent).not.toContain(t('httpApp.viewRecovering'));
    expect(draft.value).toBe('unsent draft');
    expect(replacement.sendInput).not.toHaveBeenCalled();
});
it('reconnects from More, reports a release failure and retries without replaying input', async () => {
    const session = {
        readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}),
        dispose: vi.fn().mockRejectedValueOnce(new Error('Previous connection could not close')).mockResolvedValue(undefined),
    };
    const replacement = {...session, dispose: vi.fn(async () => {}), sendInput: vi.fn(async () => {})};
    const openTerminal = vi.fn().mockResolvedValueOnce(session).mockResolvedValueOnce(replacement);
    const {editor, container} = fixture({openTerminal});
    await editor.render();
    const reconnect = container.querySelector<HTMLButtonElement>('[data-terminal=open]')!;
    expect(reconnect.closest('.terminal-widget__more')).not.toBeNull();
    expect(reconnect.dataset.connected).toBe('true');
    container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!.click();
    const draft = container.querySelector<HTMLTextAreaElement>('.terminal-widget__input textarea')!;
    draft.value = 'unsent draft';
    state.data!('pending input');
    reconnect.click();
    expect(reconnect.disabled).toBe(true);
    await vi.waitFor(() => expect(reconnect.disabled).toBe(false));
    expect(openTerminal).toHaveBeenCalledOnce();
    expect(reconnect.dataset.connected).toBe('false');
    const info = container.querySelector<HTMLDetailsElement>('.terminal-widget__info')!;
    info.querySelector('summary')!.click();
    expect(info.open).toBe(true);
    expect(info.querySelector('.terminal-widget__info-state')?.textContent).toBe(t('terminal.connectionInactive'));
    expect(info.querySelector('.terminal-widget__info-error')?.textContent).toContain('Previous connection could not close');
    reconnect.click();
    await vi.waitFor(() => expect(reconnect.dataset.connected).toBe('true'));
    expect(session.dispose).toHaveBeenCalledTimes(2);
    expect(openTerminal).toHaveBeenCalledTimes(2);
    expect(draft.value).toBe('unsent draft');
    expect(info.querySelector<HTMLElement>('.terminal-widget__info-error')?.hidden).toBe(true);
    expect(session.sendInput).not.toHaveBeenCalled();
    expect(replacement.sendInput).not.toHaveBeenCalled();
});
it('sends control keys and consumes modifiers after one key', async () => {
    const session = {id: 'keys', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async (_data: string) => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const key = (name: string) => container.querySelector<HTMLButtonElement>(`[data-terminal=${name}]`)!;
    key('ctrl').click(); expect(key('ctrl').getAttribute('aria-pressed')).toBe('true');
    state.data!('c'); state.data!('c'); expect(key('ctrl').getAttribute('aria-pressed')).toBe('false');
    key('alt').click(); state.data!('b');
    key('escape').click(); key('tab').click(); key('up').click();
    state.modes.applicationCursorKeysMode = true;
    try { key('down').click(); } finally { state.modes.applicationCursorKeysMode = false; }
    key('ctrl').click(); key('left').click();
    const keyboard = container.querySelector('.terminal-widget__keys')!;
    keyboard.querySelector<HTMLButtonElement>('[data-terminal=backspace]')!.click();
    keyboard.querySelector<HTMLButtonElement>('[data-terminal=enter]')!.click();
    key('ctrl').click();
    keyboard.querySelector<HTMLButtonElement>('[data-terminal=interrupt]')!.click();
    expect(key('ctrl').getAttribute('aria-pressed')).toBe('false');
    await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledWith('\x03c\x1bb\x1b\t\x1b[A\x1bOB\x1b[1;5D\x7f\r\x03'));
});
it('collapses secondary keys and composer drawers by default and toggles them on demand', async () => {
    const session = {id: 'compact', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const keys = container.querySelector<HTMLElement>('.terminal-widget__keys')!;
    const composer = container.querySelector<HTMLElement>('.terminal-widget__composer')!;
    const toggleKeys = container.querySelector<HTMLButtonElement>('[data-terminal=toggle-keys]')!;
    const toggleComposer = container.querySelector<HTMLButtonElement>('[data-terminal=toggle-composer]')!;
    expect(keys.dataset.collapsed).toBe('true');
    expect(composer.dataset.collapsed).toBe('true');
    expect([...keys.querySelectorAll<HTMLButtonElement>('button')].map(button => button.dataset.terminal)).toEqual([
        'keyboard', 'escape', 'left', 'up', 'down', 'right', 'enter', 'copy', 'paste',
        'tab', 'ctrl', 'alt', 'backspace', 'jump-bottom', 'interrupt',
        'slash', 'dash', 'pipe', 'tilde', 'underscore', 'colon', 'equals',
    ]);
    expect(keys.querySelectorAll('.terminal-widget__key-track > button')).toHaveLength(21);
    expect(keys.querySelector('[data-terminal=keyboard] svg')).not.toBeNull();
    expect(keys.querySelector('[data-terminal=copy] svg')).not.toBeNull();
    expect(keys.querySelector('[data-terminal=interrupt]')?.textContent).toBe('^C');
    const reconnect = container.querySelector<HTMLButtonElement>('[data-terminal=open]')!;
    expect(reconnect.closest('.terminal-widget__more')).not.toBeNull();
    expect(reconnect.dataset.connected).toBe('true');
    expect(reconnect.disabled).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('[data-terminal=close]')!.hidden).toBe(false);
    toggleKeys.click();
    expect(keys.dataset.collapsed).toBe('false');
    expect(toggleKeys.getAttribute('aria-expanded')).toBe('true');
    toggleComposer.click();
    expect(composer.dataset.collapsed).toBe('false');
    expect(toggleComposer.getAttribute('aria-expanded')).toBe('true');
    toggleKeys.click();
    expect(keys.dataset.collapsed).toBe('true');
});
it('docks the same navigation and menu on mobile and restores them on resize and collapse', async () => {
    const media = Object.assign(new EventTarget(), {matches: true});
    vi.stubGlobal('matchMedia', () => media);
    const {editor, container} = fixture();
    await editor.render();
    const header = container.querySelector('.settings-terminal__header')!;
    const toggle = header.querySelector<HTMLButtonElement>('[data-terminal=toggle-keys]')!;
    const menu = header.querySelector<HTMLDetailsElement>('details:not([hidden])')!;
    const mode = header.querySelector('select')!;
    const bar = container.querySelector('.terminal-widget__keys')!;
    toggle.click();
    expect(bar.contains(toggle)).toBe(true);
    expect(menu.contains(mode)).toBe(true);
    expect(bar.contains(menu)).toBe(true);
    media.matches = false;
    media.dispatchEvent(new Event('change'));
    expect(header.contains(menu) && header.contains(toggle) && header.contains(mode)).toBe(true);
    media.matches = true;
    media.dispatchEvent(new Event('change'));
    expect(bar.contains(menu)).toBe(true);
    toggle.click();
    expect(header.contains(menu) && header.contains(toggle) && header.contains(mode)).toBe(true);
    media.dispatchEvent(new Event('change'));
    expect(bar.contains(menu)).toBe(false);
});

it('keeps symbol keys in the focused draft and sends them directly from the terminal', async () => {
    const sendInput = vi.fn(async (_data: string) => {});
    const session = {id: 'symbols', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput, resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    const tap = (name: string) => container.querySelector<HTMLButtonElement>(`[data-terminal="${name}"]`)!.click();
    tap('toggle-keys');
    tap('toggle-composer');
    const field = container.querySelector<HTMLTextAreaElement>('.terminal-widget__input textarea')!;
    field.value = 'a b';
    field.setSelectionRange(1, 2);
    tap('pipe');
    expect(field.value).toBe('a|b');
    expect(sendInput).not.toHaveBeenCalled();
    tap('toggle-composer');
    for (const name of ['slash', 'dash', 'pipe', 'tilde', 'underscore', 'colon', 'equals']) tap(name);
    await vi.waitFor(() => expect(sendInput).toHaveBeenCalledExactlyOnceWith('/-|~_:='));
});

it('auto-selects saved SSH connection and keeps its config form collapsed until requested', async () => {
    const connection = {id: 'srv-1', name: 'Prod', host: '10.0.0.1', port: 22, username: 'ops', credentialId: 'cred-1', target: 'main'};
    const session = {id: 'ssh-1', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const openShell = vi.fn(async () => session);
    const {editor, container} = fixture(undefined, undefined, {listConnections: vi.fn(async () => [connection]), openShell});
    await editor.render();
    const panel = container.querySelector<HTMLElement>('[role=tabpanel]:not([hidden])')!;
    await vi.waitFor(() => expect(panel.querySelector<HTMLSelectElement>('select')?.value).toBe('srv-1'));
    const labels = [...panel.querySelectorAll('button')].map(button => button.textContent);
    expect(labels).not.toContain(t('terminal.ssh.connectTmux'));
    expect(labels).not.toContain(t('terminal.ssh.list'));
    const config = panel.querySelector<HTMLElement>('.settings-ssh__config')!;
    const configureBtn = [...panel.querySelectorAll('button')].find(button => button.textContent === t('terminal.ssh.configure'))!;
    expect(config.hidden).toBe(true);
    configureBtn.click();
    expect(config.hidden).toBe(false);
    [...panel.querySelectorAll('button')].find(button => button.textContent === t('terminal.ssh.openShell'))!.click();
    await vi.waitFor(() => expect(openShell).toHaveBeenCalledWith('srv-1'));
    expect(config.hidden).toBe(true);
    const form = panel.querySelector<HTMLElement>('.settings-ssh__form')!;
    const statusBtn = container.querySelector<HTMLButtonElement>('.terminal-widget__status--interactive')!;
    expect(form.hidden).toBe(true);
    expect(statusBtn.textContent).toContain('Prod');
    statusBtn.click();
    expect(form.hidden).toBe(false);
});
it('shows how to configure SSH when no saved connection exists', async () => {
    const openShell = vi.fn();
    const {editor, container} = fixture(undefined, undefined, {listConnections: vi.fn(async () => []), openShell});
    await editor.render();
    [...container.querySelectorAll('button')].find(button => button.textContent === t('terminal.ssh.openShell'))!.click();
    expect(container.querySelector<HTMLElement>('.settings-ssh__config')!.hidden).toBe(false);
    await vi.waitFor(() => expect(container.querySelector('.settings-ssh__status')?.textContent).toBe(t('terminal.ssh.connectionRequired')));
    expect(openShell).not.toHaveBeenCalled();
});
it('supports terminal output search and font zoom', async () => {
    const session = {id: 'features', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container: host} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    expect(host.querySelector('[data-terminal=fullscreen]')).toBeNull();
    host.querySelector<HTMLButtonElement>('[data-terminal=search]')!.click();
    const searchRoot = host.querySelector<HTMLElement>('.terminal-widget__search')!;
    expect(searchRoot.hidden).toBe(false);
    const input = searchRoot.querySelector<HTMLInputElement>('input')!;
    input.value = 'hello';
    input.dispatchEvent(new Event('input'));
    expect(searchRoot.querySelector('.terminal-widget__search-count')?.textContent).toBe('2/2');
    expect(state.select).toHaveBeenCalledWith(0, 2, 5);
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
    expect(searchRoot.hidden).toBe(true);
    host.querySelector<HTMLButtonElement>('[data-terminal=zoom-in]')!.click();
    expect(host.querySelector('.terminal-widget__font-size')?.textContent).toBe('14px');
    expect(state.options.fontSize).toBe(14);
});
it('remembers the terminal mode and automatically reconnects to the last successful tmux session', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        clear: () => { store.clear(); },
    });
    const openTerminal = vi.fn(async () => ({id: 'b', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})}));
    const listLocalSessions = vi.fn(async () => ['main', 'other']);
    const attachLocalSession = vi.fn(async (_target: string) => openTerminal());
    const first = fixture({openTerminal, listLocalSessions, attachLocalSession});
    await first.editor.render();
    const mode = first.container.querySelector<HTMLSelectElement>('.settings-terminal__mode')!;
    mode.value = '1'; mode.dispatchEvent(new Event('change'));
    const picker = first.container.querySelector<HTMLSelectElement>('.settings-ssh__bar select')!;
    await vi.waitFor(() => expect(picker.options.length).toBe(3));
    picker.value = 'other';
    [...first.container.querySelectorAll<HTMLButtonElement>('.settings-ssh__bar button')].find(button => button.textContent === t('terminal.ssh.connect'))!.click();
    await vi.waitFor(() => expect(store.get('nestos.terminal.localSession')).toBe('other'));
    await first.editor.destroy(); editors.splice(editors.indexOf(first.editor), 1);

    openTerminal.mockClear();
    attachLocalSession.mockClear();
    const second = fixture({openTerminal, listLocalSessions, attachLocalSession});
    await second.editor.render();
    expect(second.container.querySelector<HTMLSelectElement>('.settings-terminal__mode')?.value).toBe('1');
    expect(attachLocalSession).toHaveBeenCalledExactlyOnceWith('other');
    expect(listLocalSessions).toHaveBeenCalledTimes(2);
});
it('auto-copies selection on mouseup and pastes via button with composer fallback', async () => {
    const writeText = vi.fn(async () => {});
    const readText = vi.fn(async () => 'pasted-cmd');
    Object.defineProperty(navigator, 'clipboard', {value: {writeText, readText}, configurable: true});
    const session = {id: 'cp', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)});
    await editor.render();
    state.selection = 'copied-text';
    container.querySelector('.terminal-widget__screen')!.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('copied-text'));
    state.selection = '';
    container.querySelector<HTMLButtonElement>('[data-terminal=paste]')!.click();
    await vi.waitFor(() => expect(state.paste).toHaveBeenCalledWith('pasted-cmd'));
    readText.mockRejectedValueOnce(new Error('denied'));
    container.querySelector<HTMLButtonElement>('[data-terminal=paste]')!.click();
    await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.terminal-widget__composer')?.dataset.collapsed).toBe('false'));
});

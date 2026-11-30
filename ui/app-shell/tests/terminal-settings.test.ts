// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {TerminalSettingsEditor} from '../../app-settings/src/editors/TerminalSettingsEditor';
import {t} from '@nestos/common';
import {mountContentTitleBar} from '../src/workbench/content-titlebar';

const state = vi.hoisted(() => ({data: undefined as undefined | ((data: string) => void), write: vi.fn(), dispose: vi.fn(),
    paste: vi.fn(), selection: '', scrollToLine: vi.fn(), select: vi.fn(), clearSelection: vi.fn(), lines: ['hello world', 'error: disk full', 'hello again'],
    modes: {applicationCursorKeysMode: false}, options: {fontSize: 13}}));
vi.mock('../../../libraries/terminal-ui/node_modules/@xterm/xterm/lib/xterm.js', () => ({Terminal: class {
    cols = 80; rows = 24;
    modes = state.modes;
    options = state.options;
    buffer = {active: {
        get length() { return state.lines.length; },
        getLine: (index: number) => state.lines[index] === undefined ? undefined : {translateToString: () => state.lines[index]!},
    }};
    loadAddon() {} open() {} focus() {} clear() {} reset() {}
    hasSelection() { return Boolean(state.selection); }
    getSelection() { return state.selection; }
    paste = state.paste;
    scrollToLine = state.scrollToLine; select = state.select; clearSelection = state.clearSelection;
    onData(callback: (data: string) => void) {state.data = callback;}
    resize() {} write(data: string, done?: () => void) {state.write(data); done?.();} dispose = state.dispose;
}}));
vi.mock('../../../libraries/terminal-ui/node_modules/@xterm/addon-fit/lib/addon-fit.js', () => ({FitAddon: class {proposeDimensions() {return {cols: 80, rows: 24};}}}));
const editors: TerminalSettingsEditor[] = [];
afterEach(async () => {await Promise.all(editors.splice(0).map(editor => editor.destroy())); document.body.replaceChildren(); try { globalThis.localStorage?.clear?.(); } catch {} vi.unstubAllGlobals(); vi.clearAllMocks();});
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
it('switches native tmux windows and fills input history without sending it', async () => {
    let active = '@1';
    const windows = {selectWindow: vi.fn(async id => { active = id; }),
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
it('exposes the workbench Pin action through the shared title bar', async () => {
    const pin = vi.fn();
    const {editor, container} = fixture(undefined, {mountTitleBar(root, parts = {}) {
        const bar = mountContentTitleBar(root, parts, () => () => {}, undefined, pin);
        bar.update({title: t('terminal.title'), pinned: false});
        return bar.destroy;
    }} as ConstructorParameters<typeof TerminalSettingsEditor>[2]);
    await editor.render();
    const button = container.querySelector<HTMLButtonElement>('.workbench-menu-pin')!;
    expect(button.hidden).toBe(false);
    button.click();
    expect(pin).toHaveBeenCalledOnce();
    await editor.destroy();
    expect(container.querySelector('.ui-content-titlebar')).toBeNull();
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
it('disposes a terminal that finishes opening after the editor was destroyed', async () => {
    let resolve!: (session: never) => void;
    const service = {openTerminal: vi.fn(() => new Promise<never>(done => {resolve = done;}))};
    const {editor} = fixture(service), rendering = editor.render();
    await vi.waitFor(() => expect(service.openTerminal).toHaveBeenCalledOnce());
    await editor.destroy(); editors.splice(editors.indexOf(editor), 1);
    const dispose = vi.fn(async () => {}); resolve({dispose} as never); await rendering;
    expect(dispose).toHaveBeenCalledOnce();
});
it('stops sending after an input failure and shows the actionable server error', async () => {
    const session = {id: 'failed-terminal', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async (_data: string) => {throw new Error('Server terminal write failed; close and reopen the terminal');}),
        resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const {editor, container} = fixture({openTerminal: vi.fn(async () => session)}); await editor.render();
    state.data!('echo once\r');
    await vi.waitFor(() => expect(container.textContent).toContain('close and reopen the terminal'));
    state.data!('echo never\r');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(session.sendInput).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLButtonElement>('[data-terminal=open]')!.disabled).toBe(false);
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
    await vi.waitFor(() => expect(session.sendInput).toHaveBeenCalledWith('\x03c\x1bb\x1b\t\x1b[A\x1bOB\x1b[1;5D'));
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
    expect(container.querySelector<HTMLButtonElement>('[data-terminal=open]')!.hidden).toBe(true);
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
it('auto-selects saved SSH connection and keeps its config form collapsed until requested', async () => {
    const connection = {id: 'srv-1', name: 'Prod', host: '10.0.0.1', port: 22, username: 'ops', credentialId: 'cred-1', target: 'main'};
    const session = {id: 'ssh-1', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const openShell = vi.fn(async () => session);
    const {editor, container} = fixture(undefined, undefined, {listConnections: vi.fn(async () => [connection]), openShell});
    await editor.render();
    const panel = container.querySelector<HTMLElement>('[role=tabpanel]:not([hidden])')!;
    await vi.waitFor(() => expect(panel.querySelector<HTMLSelectElement>('select')?.value).toBe('srv-1'));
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
it('supports terminal output search, font zoom, and integrates workbench fullscreen restore', async () => {
    const workbench = document.createElement('div');
    workbench.className = 'workbench-tabs';
    const workbenchRestore = document.createElement('button');
    workbenchRestore.className = 'workbench-tabs__restore';
    const restoreClicked = vi.fn(() => { delete workbench.dataset.maximized; });
    workbenchRestore.onclick = restoreClicked;
    const host = document.createElement('div');
    workbench.append(host, workbenchRestore);
    document.body.append(workbench);
    vi.stubGlobal('ResizeObserver', class {observe() {} disconnect() {}});
    const session = {id: 'features', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})};
    const editor = new TerminalSettingsEditor(host, {openTerminal: vi.fn(async () => session)} as never, {
        mountTitleBar(root, parts = {}) {
            const bar = mountContentTitleBar(root, parts, () => () => {});
            bar.update({title: t('terminal.title')});
            return bar.destroy;
        },
    } as never);
    editors.push(editor);
    await editor.render();
    expect(host.querySelector('[data-terminal=fullscreen]')).toBeNull();
    const titleRestore = host.querySelector<HTMLButtonElement>('.settings-terminal__restore')!;
    expect(titleRestore.hidden).toBe(true);
    workbench.dataset.maximized = 'true';
    await vi.waitFor(() => expect(titleRestore.hidden).toBe(false));
    titleRestore.click();
    expect(restoreClicked).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(titleRestore.hidden).toBe(true));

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
it('remembers the last selected terminal mode across reopen', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        clear: () => { store.clear(); },
    });
    const openTerminal = vi.fn(async () => ({id: 'b', readOutput: vi.fn(async () => ({output: '', cursor: 0, truncated: false, exited: false, exitCode: null})),
        sendInput: vi.fn(async () => {}), resizeTerminal: vi.fn(async () => {}), dispose: vi.fn(async () => {})}));
    const listLocalSessions = vi.fn(async () => ['main']);
    const first = fixture({openTerminal, listLocalSessions});
    await first.editor.render();
    const mode = first.container.querySelector<HTMLSelectElement>('.settings-terminal__mode')!;
    mode.value = '1'; mode.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(listLocalSessions).toHaveBeenCalledTimes(1));
    await first.editor.destroy(); editors.splice(editors.indexOf(first.editor), 1);

    openTerminal.mockClear();
    const second = fixture({openTerminal, listLocalSessions});
    await second.editor.render();
    expect(second.container.querySelector<HTMLSelectElement>('.settings-terminal__mode')?.value).toBe('1');
    expect(openTerminal).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(listLocalSessions).toHaveBeenCalledTimes(2));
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

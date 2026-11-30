// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {TerminalSettingsEditor} from '../../app-settings/src/editors/TerminalSettingsEditor';
import {t} from '@nestos/common';
import {mountContentTitleBar} from '../src/workbench/content-titlebar';

const state = vi.hoisted(() => ({data: undefined as undefined | ((data: string) => void), write: vi.fn(), dispose: vi.fn(),
    modes: {applicationCursorKeysMode: false}}));
vi.mock('../../../libraries/terminal-ui/node_modules/@xterm/xterm/lib/xterm.js', () => ({Terminal: class {
    cols = 80; rows = 24;
    modes = state.modes;
    loadAddon() {} open() {} focus() {} clear() {} reset() {}
    onData(callback: (data: string) => void) {state.data = callback;}
    resize() {} write(data: string, done?: () => void) {state.write(data); done?.();} dispose = state.dispose;
}}));
vi.mock('../../../libraries/terminal-ui/node_modules/@xterm/addon-fit/lib/addon-fit.js', () => ({FitAddon: class {proposeDimensions() {return {cols: 80, rows: 24};}}}));
const editors: TerminalSettingsEditor[] = [];
afterEach(async () => {await Promise.all(editors.splice(0).map(editor => editor.destroy())); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.clearAllMocks();});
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
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role=tab]');
    tabs[1]!.click();
    const panel = container.querySelector<HTMLElement>('[role=tabpanel]:not([hidden])')!;
    await vi.waitFor(() => expect(panel.querySelector('select')?.value).toBe('main'));
    [...panel.querySelectorAll('button')].find(button => button.textContent === t('terminal.ssh.connect'))!.click();
    await vi.waitFor(() => expect(panel.querySelector('[data-id="@2"]')).toBeTruthy());
    panel.querySelector<HTMLButtonElement>('[data-id="@2"]')!.click();
    await vi.waitFor(() => expect(panel.querySelector('[data-id="@2"]')?.getAttribute('aria-pressed')).toBe('true'));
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
    tabs[2]!.click();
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

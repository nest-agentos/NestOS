// @vitest-environment jsdom
import {describe, expect, it, vi} from 'vitest';
import {CommandPanel, type SavedCommand} from '../../../libraries/terminal-ui/src/commands';
import {TerminalWidget} from '../../../libraries/terminal-ui/src/index';

function fixture(initial: SavedCommand[] = []) {
    let rows = initial;
    const root = document.createElement('div'), run = vi.fn();
    const storage = {listCommands: vi.fn(async () => [...rows]),
        saveCommand: vi.fn(async (row: SavedCommand) => {rows = [...rows.filter(item => item.id !== row.id), row];}),
        deleteCommand: vi.fn(async (id: string) => {rows = rows.filter(item => item.id !== id);})};
    const newId = vi.fn(() => 'stable-id');
    const panel = new CommandPanel(root, root, storage, key => key, newId, run);
    const menu = root.querySelector('details')!, dialog = root.querySelector('dialog')!;
    dialog.showModal = () => {dialog.open = true;};
    dialog.close = () => {dialog.open = false;};
    return {panel, menu, dialog, storage, newId, run, rows: () => rows};
}

function label(root: HTMLElement, text: string): HTMLButtonElement {
    return [...root.querySelectorAll('button')].find(button => button.textContent === text)!;
}

async function openMenu(menu: HTMLDetailsElement) {
    menu.open = true;
    menu.dispatchEvent(new Event('toggle'));
    await Promise.resolve();
}

describe('terminal command controls', () => {
    it('loads command shortcuts on demand and only runs an explicitly selected command', async () => {
        const {panel, menu, dialog, storage, run} = fixture([{id: 'one', name: 'List <files>', command: 'ls'}]);
        expect(storage.listCommands).not.toHaveBeenCalled();
        await openMenu(menu);
        expect([...menu.querySelectorAll('button')].map(button => button.textContent)).toEqual(['terminal.edit', 'List <files>']);
        expect(menu.querySelector('files')).toBeNull();
        const shortcut = label(menu, 'List <files>');
        expect(shortcut.disabled).toBe(true);
        panel.setActive(true);
        shortcut.click();
        expect(run).toHaveBeenCalledExactlyOnceWith('ls');
        expect(menu.open).toBe(false);
        expect(dialog.open).toBe(false);
        panel.destroy();
    });

    it('submits a saved command with Enter and refuses multiline without bracketed paste', async () => {
        const widget = new TerminalWidget(document.createElement('div'), undefined, key => key) as any;
        const sendInput = vi.fn(async (_text: string) => {});
        widget.active = true; widget.session = {sendInput};
        widget.terminal = {modes: {bracketedPasteMode: false}};
        await widget.runSavedCommand('echo test');
        expect(sendInput).toHaveBeenCalledExactlyOnceWith('echo test\r');
        await widget.runSavedCommand('echo one\necho two');
        await widget.runSavedCommand('bad\x1b[201~\r');
        expect(sendInput).toHaveBeenCalledTimes(1);
        widget.terminal.modes.bracketedPasteMode = true;
        await widget.runSavedCommand('echo one\necho two');
        expect(sendInput.mock.calls.slice(1)).toEqual([['\x1b[200~echo one\necho two\x1b[201~'], ['\r']]);
    });

    it('does not send Enter if paste fails or its session is replaced', async () => {
        const widget = new TerminalWidget(document.createElement('div'), undefined, key => key) as any;
        const sendInput = vi.fn<(text: string) => Promise<void>>().mockRejectedValueOnce(new Error('Write interrupted'));
        widget.active = true;
        widget.session = {sendInput};
        widget.terminal = {modes: {bracketedPasteMode: true}};
        await expect(widget.submitInput('echo test', false)).rejects.toThrow('Write interrupted');
        expect(sendInput.mock.calls).toEqual([['\x1b[200~echo test\x1b[201~']]);
        const replacement = {sendInput: vi.fn()};
        widget.active = true;
        sendInput.mockImplementationOnce(async () => {widget.session = replacement;});
        await expect(widget.submitInput('echo test', false)).rejects.toMatchObject({code: 'TERMINAL_INPUT_DISCONNECTED'});
        expect(sendInput).toHaveBeenCalledTimes(2);
        expect(replacement.sendInput).not.toHaveBeenCalled();
    });

    it('creates, edits and deletes in a separate dialog without sending commands', async () => {
        const {panel, menu, dialog, run, rows} = fixture();
        await openMenu(menu);
        label(menu, 'terminal.edit').click();
        expect(dialog.open).toBe(true);
        expect(menu.open).toBe(false);
        const name = dialog.querySelector('input')!, command = dialog.querySelector('textarea')!;
        const submit = () => dialog.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
        name.value = 'Name'; command.value = 'echo first'; submit();
        await vi.waitFor(() => expect(dialog.querySelector('.terminal-widget__command-rows span')?.textContent).toBe('Name'));
        expect(rows()).toEqual([{id: 'stable-id', name: 'Name', command: 'echo first'}]);
        label(dialog, 'terminal.edit').click();
        expect(command.value).toBe('echo first');
        command.value = 'echo changed'; submit();
        await vi.waitFor(() => expect(command.value).toBe(''));
        expect(rows()[0]?.command).toBe('echo changed');
        label(dialog, 'terminal.delete').click();
        await vi.waitFor(() => expect(dialog.querySelector('.terminal-widget__command-rows')?.textContent).toBe(''));
        expect(rows()).toEqual([]);
        expect(run).not.toHaveBeenCalled();
        panel.destroy();
    });

    it('retains the draft and command identity when a save outcome is uncertain', async () => {
        const {panel, menu, dialog, newId, storage} = fixture();
        storage.saveCommand.mockRejectedValueOnce(new Error('unavailable'));
        await openMenu(menu);
        label(menu, 'terminal.edit').click();
        dialog.querySelector('input')!.value = 'Name';
        const command = dialog.querySelector('textarea')!; command.value = 'echo test';
        const submit = () => dialog.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
        submit();
        await vi.waitFor(() => expect(dialog.querySelector('[role=status]')?.textContent).toBe('unavailable'));
        expect(command.value).toBe('echo test');
        submit();
        await vi.waitFor(() => expect(command.value).toBe(''));
        expect(storage.saveCommand.mock.calls.map(([row]) => row.id)).toEqual(['stable-id', 'stable-id']);
        expect(newId).toHaveBeenCalledOnce();
        panel.destroy();
    });
});

it('only supplies missing composed text when keypress is absent outside IME composition', async () => {
    const {bindTextInputFallback} = await import('../../../libraries/terminal-ui/src/addons');
    const textarea = document.createElement('textarea'), input = vi.fn();
    bindTextInputFallback({textarea, input} as any);
    const key = (type: string) => textarea.dispatchEvent(new KeyboardEvent(type, {key: ';'}));
    const insert = () => textarea.dispatchEvent(new InputEvent('input', {composed: true, inputType: 'insertText', data: ';'}));
    key('keydown'); key('keypress'); insert();
    key('keydown'); textarea.dispatchEvent(new Event('compositionstart')); insert();
    key('keydown'); key('keyup'); insert();
    expect(input).not.toHaveBeenCalled();
    key('keydown'); insert();
    expect(input).toHaveBeenCalledExactlyOnceWith(';', true);
});

it('commits wide punctuation exactly once without consuming composition or paste', async () => {
    const {bindTextInputFallback} = await import('../../../libraries/terminal-ui/src/addons');
    const textarea = document.createElement('textarea'), input = vi.fn();
    bindTextInputFallback({textarea, input} as any);
    const before = (data: string, inputType = 'insertText', cancelable = true) =>
        textarea.dispatchEvent(new InputEvent('beforeinput', {data, inputType, cancelable, composed: true}));
    textarea.dispatchEvent(new KeyboardEvent('keydown', {key: 'Process', keyCode: 229}));
    for (const text of ['，', '。', '！', '？', '“”', '……', '：', '；', '（）']) expect(before(text)).toBe(false);
    textarea.dispatchEvent(new Event('compositionstart'));
    expect(before('，')).toBe(true);
    textarea.dispatchEvent(new Event('compositionend'));
    expect(before('。', 'insertFromPaste')).toBe(true);
    expect(before('！', 'insertText', false)).toBe(true);
    expect(before('中文')).toBe(true);
    expect(input.mock.calls.map(([data]) => data).join('')).toBe('，。！？“”……：；（）');
});

it('batches keys behind an outstanding write without crossing explicit submissions', async () => {
    const widget = new TerminalWidget(document.createElement('div'), undefined, key => key) as any;
    let release!: () => void;
    const sendInput = vi.fn(async (_data: string) => {}).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    widget.session = {sendInput};
    widget.active = true;
    widget.enqueueInput('a');
    await Promise.resolve();
    for (const key of '!@#$%^&*()') { widget.enqueueInput(key); await Promise.resolve(); }
    const submitted = widget.submitInput('b', false);
    widget.enqueueInput('中'.repeat(5460) + '🚀');
    expect(sendInput).toHaveBeenCalledExactlyOnceWith('a');
    release();
    await submitted;
    await widget.inputTail;
    expect(sendInput.mock.calls.flat()).toEqual(['a', '!@#$%^&*()', 'b\r', '中'.repeat(5460), '🚀']);
});

it('drops queued typing after a failed raw write', async () => {
    const widget = new TerminalWidget(document.createElement('div'), undefined, key => key) as any;
    const sendInput = vi.fn().mockRejectedValue(new Error('Disconnected'));
    widget.session = {sendInput};
    widget.active = true;
    widget.enqueueInput('a');
    await Promise.resolve();
    widget.enqueueInput('b');
    await widget.inputTail;
    expect(sendInput).toHaveBeenCalledExactlyOnceWith('a');
    expect(widget.active).toBe(false);
});

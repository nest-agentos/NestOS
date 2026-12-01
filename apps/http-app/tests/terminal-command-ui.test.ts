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

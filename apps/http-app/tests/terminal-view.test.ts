import {expect, it, vi} from 'vitest';
import type {ServerTerminal, ServerTerminals} from '@nestos/app-contracts/services';
import {ViewExpiredError} from '@nestos/app-transport/http';
import {t} from '@nestos/common';
import {ConnectionStatus} from '../src/client/connection-status';
import {TerminalView} from '../src/client/terminal-view';

function fixture() {
    const status = new ConnectionStatus(false);
    const session: ServerTerminal = {
        id: 'terminal', readOutput: vi.fn(), sendInput: vi.fn(), resizeTerminal: vi.fn(), dispose: vi.fn(async () => {}),
    };
    const serverTerminals: ServerTerminals = {
        openTerminal: vi.fn(async () => session), listLocalSessions: vi.fn(async () => ['main']),
        attachLocalSession: vi.fn(async () => session), listCommands: vi.fn(),
        saveCommand: vi.fn(), deleteCommand: vi.fn(), listHistory: vi.fn(),
    };
    const backend = {serverTerminals}, close = vi.fn(async () => {});
    return {status, session, backend, close, connection: {ready: Promise.resolve({backend}), close, subscribeStatus: status.subscribe.bind(status)}};
}

it('reuses the application view until expiration and shares an on-demand terminal replacement', async () => {
    const original = fixture(), replacement = fixture(), connect = vi.fn(() => replacement.connection);
    const view = new TerminalView(original.connection, original.backend, connect);
    const ports = view.ports.serverTerminals!;
    const session = await ports.attachLocalSession('main');
    original.status.publish('reconnecting');
    expect(await ports.listLocalSessions()).toEqual(['main']);
    expect(connect).not.toHaveBeenCalled();
    vi.mocked(original.session.dispose).mockRejectedValueOnce(new Error('View expired'));
    await expect(session.dispose()).rejects.toThrow('View expired');
    original.status.publish('expired');
    vi.mocked(original.session.dispose).mockRejectedValueOnce(new Error('View expired'));
    await expect(session.dispose()).resolves.toBeUndefined();
    await Promise.all([ports.attachLocalSession('main'), ports.listLocalSessions()]);
    expect(connect).toHaveBeenCalledOnce();
    expect(replacement.backend.serverTerminals.attachLocalSession).toHaveBeenCalledExactlyOnceWith('main');
    expect(replacement.session.sendInput).not.toHaveBeenCalled();
    await view.close();
    expect(replacement.close).toHaveBeenCalledOnce();
});

it('replaces a retired terminal view on the next explicit action without replaying an uncertain command', async () => {
    const original = fixture(), first = fixture(), second = fixture();
    const connect = vi.fn().mockReturnValueOnce(first.connection).mockReturnValueOnce(second.connection);
    const view = new TerminalView(original.connection, original.backend, connect);
    const ports = view.ports.serverTerminals!;
    original.status.publish('view-error');
    vi.mocked(first.backend.serverTerminals.saveCommand).mockImplementationOnce(async () => {
        first.status.publish('expired');
        throw new Error('Save result unknown');
    });
    await expect(ports.saveCommand({id: 'one', name: 'Example', command: 'echo example'})).rejects.toThrow('Save result unknown');
    expect(first.close).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    await ports.listLocalSessions();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(second.backend.serverTerminals.saveCommand).not.toHaveBeenCalled();
    await view.close();
});

it('keeps transport expiry diagnostics but reports terminal status for nested history calls', async () => {
    const original = fixture(), replacement = fixture();
    const expired = new ViewExpiredError('VIEW_NOT_FOUND', 'request');
    expired.message = t('httpApp.viewRecovering');
    Object.assign(original.session, {tmux: {readPaneHistory: vi.fn().mockRejectedValue(expired)}});
    const view = new TerminalView(original.connection, original.backend, () => replacement.connection);
    try {
        const session = await view.ports.serverTerminals!.attachLocalSession('main');
        await expect(session.tmux!.readPaneHistory!()).rejects.toMatchObject({viewReason: 'VIEW_NOT_FOUND',
            requestId: 'request', message: `${t('terminal.connectionInactive')} · ${t('terminal.reconnect')}`});
        expect(expired.message).toBe(t('httpApp.viewRecovering'));
    } finally {await view.close();}
});

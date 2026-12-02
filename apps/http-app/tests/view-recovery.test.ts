import {expect, it, vi} from 'vitest';
import {prepareRecoveryRoute, ViewRecovery} from '../src/client/view-recovery';

function view() {
    return {captureRecovery: vi.fn(() => ({text: 'Unsent draft', attachments: ['local-file']})),
        suspendForRecovery: vi.fn(), destroy: vi.fn(async () => {})};
}

it('recreates one view with the same local checkpoint and coalesces concurrent recovery', async () => {
    const previous = view(), next = view(), open = vi.fn(async () => next);
    const recovery = new ViewRecovery(previous, open);
    const one = recovery.recover(), two = recovery.recover(); expect(one).toBe(two);
    await one;
    expect(open).toHaveBeenCalledExactlyOnceWith({text: 'Unsent draft', attachments: ['local-file']});
    expect(previous.suspendForRecovery).toHaveBeenCalledOnce(); expect(previous.destroy).toHaveBeenCalledOnce();
    expect(recovery.current).toBe(next);
    await recovery.close(); expect(next.destroy).toHaveBeenCalledOnce();
});

it('retains the original view if its editor cannot safely checkpoint its input', async () => {
    const previous = view(), open = vi.fn();
    previous.captureRecovery.mockImplementation(() => {throw Object.assign(new Error('Unsaved settings'), {code: 'RECOVERY_SETTINGS_FORM'});});
    const recovery = new ViewRecovery(previous, open);
    await expect(recovery.recover()).rejects.toMatchObject({code: 'RECOVERY_SETTINGS_FORM'});
    expect(previous.destroy).not.toHaveBeenCalled(); expect(previous.suspendForRecovery).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
});

it('keeps the original view live until replacement data is ready and captures edits added meanwhile', async () => {
    const previous = view(), next = view(), open = vi.fn(async () => next), close = vi.fn(async () => {});
    let finish!: (replacement: {open: typeof open; close: typeof close}) => void;
    const ready = new Promise<{open: typeof open; close: typeof close}>(resolve => {finish = resolve;});
    const recovery = new ViewRecovery(previous, vi.fn(), () => ready);
    const rebuilding = recovery.recover();
    expect(previous.destroy).not.toHaveBeenCalled();
    previous.captureRecovery.mockReturnValue({text: 'Edited during reconnect', attachments: []});
    finish({open, close});
    await rebuilding;
    expect(open).toHaveBeenCalledWith({text: 'Edited during reconnect', attachments: []});
    expect(previous.destroy).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    await recovery.close();
});

it('retains the current UI when preparing the replacement fails', async () => {
    const previous = view(), open = vi.fn();
    const recovery = new ViewRecovery(previous, open, async () => {throw new Error('Offline');});
    await expect(recovery.recover()).rejects.toThrow('Offline');
    expect(previous.suspendForRecovery).not.toHaveBeenCalled();
    expect(previous.destroy).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await recovery.close();
});

it('prepares the latest route after navigation and preserves input added during recovery', async () => {
    const previous = view(), next = view(), open = vi.fn(async () => next);
    const stale = {open: vi.fn(), close: vi.fn(async () => {})};
    const current = {open, close: vi.fn(async () => {})};
    let route = '#/workbench/claude';
    const prepare = vi.fn(async () => {
        if (route === '#/workbench/claude') {
            route = '#/workbench/codex';
            previous.captureRecovery.mockReturnValue({text: 'Still editing', attachments: []});
            return stale;
        }
        return current;
    });
    const recovery = new ViewRecovery(previous, vi.fn(),
        signal => prepareRecoveryRoute(signal, () => route, prepare));
    await recovery.recover();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(stale.close).toHaveBeenCalledOnce();
    expect(stale.open).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith({text: 'Still editing', attachments: []});
    await recovery.close();
});

it('classifies repeated navigation separately from an editor blocking recovery', async () => {
    const close = vi.fn(async () => {});
    let route = 0;
    const prepare = vi.fn(async () => {route++; return {close};});
    await expect(prepareRecoveryRoute(new AbortController().signal, () => String(route), prepare))
        .rejects.toMatchObject({code: 'RECOVERY_NAVIGATION_CHANGED'});
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
});

it('keeps the checkpoint across failed reopening and never recaptures a disposed editor', async () => {
    const previous = view(), next = view(), open = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(next);
    const recovery = new ViewRecovery(previous, open);
    await expect(recovery.recover()).rejects.toThrow('Offline');
    await recovery.recover();
    expect(previous.captureRecovery).toHaveBeenCalledOnce(); expect(previous.destroy).toHaveBeenCalledOnce();
    expect(open.mock.calls[0][0]).toBe(open.mock.calls[1][0]); expect(recovery.current).toBe(next);
    await recovery.close();
});

it('logs safe error categories without exposing an arbitrary remote error code', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {}), previous = view();
    const recovery = new ViewRecovery(previous, async () => {throw Object.assign(new Error('failed'), {code: 'private input must not be logged'});});
    try {
        await expect(recovery.recover()).rejects.toThrow('failed');
        expect(warning).toHaveBeenCalledWith('http.view.recovery', expect.objectContaining({stage: 'open', outcome: 'failure', code: 'RECOVERY_FAILED'}));
    } finally {warning.mockRestore(); await recovery.close();}
});

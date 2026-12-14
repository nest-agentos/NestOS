import {expect, it, vi} from 'vitest';
import {WindowRegistry, WindowCoordinator, createWindowIdResolver, type WindowEntry} from '@nestos/workbench';

it('collects once per notification and detaches stale registrations and their reopen history', async () => {
    const registry = new WindowRegistry<number>();
    const a = {items: vi.fn(() => [1]), reopen: vi.fn(), describe() {}};
    const b = {items: vi.fn(() => [2]), reopen: vi.fn(), describe() {}};
    const remove = registry.register('one', a, () => registry.items().reverse());
    const observe = vi.fn(() => [registry.count(), ...registry.items()]);
    registry.register('two', b, observe);
    a.items.mockClear(); b.items.mockClear();
    registry.changed();
    expect(a.items).toHaveBeenCalledOnce(); expect(b.items).toHaveBeenCalledOnce();
    expect(observe).toHaveLastReturnedWith([2, 1, 2]);
    registry.noteClosed('two'); registry.noteClosed('one');
    remove();
    registry.register('one', a, () => {});
    remove();
    await registry.reopen();
    expect(b.reopen).toHaveBeenCalledOnce(); expect(a.reopen).not.toHaveBeenCalled();
    expect(registry.items()).toEqual([2, 1]);
});

it('preserves real receipts through duplicate, opposite and interleaved pin requests', async () => {
    const pin = {workspace: 'chat', resource: '1', title: 'Chat'};
    const list = vi.fn(async () => []), set = vi.fn(async () => {}).mockRejectedValueOnce(new Error('disk full'));
    let id = 0;
    const coordinator = new WindowCoordinator<WindowEntry>({bookmarks: {list, set, navigate: vi.fn()},
        operationId: () => String(++id), now: () => 0});
    const before = coordinator.refreshPins();
    expect(coordinator.refreshPins()).toBe(before);
    const write = coordinator.setPin(pin, true)!;
    expect(coordinator.setPin(pin, true)).toBe(write);
    const opposite = coordinator.setPin(pin, false)!;
    const after = coordinator.refreshPins();
    expect(after).not.toBe(before);
    await expect(write).rejects.toThrow('disk full');
    await Promise.all([before, opposite, after]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(set.mock.calls).toEqual([[{operationId: '2', window: pin, pinned: true}], [{operationId: '3', window: pin, pinned: false}]]);
    expect(coordinator.pinned('chat', '1')).toBe(false);
});

it('isolates a failed render from pin receipts and sibling windows', async () => {
    const pin = {workspace: 'chat', resource: 'one', title: 'Chat'};
    const log = vi.fn(), set = vi.fn(async () => {}), render = vi.fn();
    const coordinator = new WindowCoordinator<WindowEntry>({bookmarks: {set, list: async () => [pin], navigate: vi.fn()},
        operationId: () => 'pin-write', now: () => 1, log});
    const source = {items: () => [], reopen: vi.fn(), describe() {}};
    coordinator.register('failed', source, () => {if (coordinator.pinned('chat', 'one')) throw Error('private detail');});
    coordinator.register('healthy', source, render);
    render.mockClear();
    await expect(coordinator.setPin(pin, true)).resolves.toBeUndefined();
    expect(set).toHaveBeenCalledOnce();
    expect(coordinator.pinned('chat', 'one')).toBe(true);
    expect(render).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('warn', 'windows.render', expect.objectContaining({
        code: 'WINDOW_RENDER_FAILED', operationId: 'pin-write',
    }));
    expect(log).toHaveBeenCalledWith('debug', 'windows.pins', expect.objectContaining({result: 'success'}));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private detail');
});

it('resolves duplicate slot names and escaped suffixes in linear work', () => {
    let reads = 0;
    const tabs = Array.from({length: 10000}, (_, i) => ({id: '/' + i, pinned: i > 0, get defaultLabel() {reads++; return 'a~%';}}));
    const ids = tabs.map(createWindowIdResolver(tabs, 'default', tabs[0]));
    expect(ids.slice(0, 3)).toEqual(['default', 'default-a%7E%25', 'default-a%7E%25~%2F2']);
    expect(new Set(ids).size).toBe(tabs.length);
    expect(reads).toBeLessThan(10 * tabs.length);
});

it('counts windows without constructing entries and never logs a raw close error', async () => {
    const log = vi.fn(), failure = {code: 'untrusted error text'};
    const coordinator = new WindowCoordinator<WindowEntry>({operationId: () => 'close', now: () => 1, log});
    const items = vi.fn(() => [{id: 'one', title: 'One', pinned: false, selected: true, active: false,
        dirty: false, failed: false, activate: vi.fn(), select: vi.fn(), close: vi.fn().mockRejectedValue(failure)}]);
    coordinator.register('a', {items, count: () => 1, describe() {}, reopen: vi.fn()}, () => {});
    expect(coordinator.count()).toBe(1);
    expect(items).not.toHaveBeenCalled();
    await expect(coordinator.closeSelected()).rejects.toBe(failure);
    expect(log).toHaveBeenCalledWith('warn', 'windows.close', expect.objectContaining({code: 'WINDOW_CLOSE_FAILED'}));
    expect(JSON.stringify(log.mock.calls)).not.toContain(failure.code);
});

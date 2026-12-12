import {expect, it, vi} from 'vitest';
import {SessionRegistry} from '../src/session/session-registry';

function fixture() {
    return new SessionRegistry({getManifest: async () => ({branches: {main: null}, currentBranch: 'main',
        currentHead: null, rootRoundId: null, children: {}})} as never);
}
const event = {type: 'message:updated', payload: {messageId: 'reply', content: 'response', field: 'output'}} as const;

it('keeps pre-bind observers attached across bindings and removes only the subscribing observer', async () => {
    const registry = fixture(), observation = vi.fn(), editor = vi.fn();
    const stop = registry.onEvent(observation);
    await registry.bindSession('first');
    const stopEditor = registry.onEvent(editor);
    registry.eventBus.emitSession('first', event);
    expect(observation).toHaveBeenCalledOnce(); expect(observation).toHaveBeenCalledWith(event);
    expect(editor).toHaveBeenCalledOnce(); expect(editor).toHaveBeenCalledWith(event);
    stopEditor();
    registry.eventBus.emitSession('first', event);
    expect(observation).toHaveBeenCalledTimes(2); expect(editor).toHaveBeenCalledOnce();
    await registry.bindSession('second');
    registry.eventBus.emitSession('first', event);
    expect(observation).toHaveBeenCalledTimes(2);
    registry.eventBus.emitSession('second', event);
    expect(observation).toHaveBeenCalledTimes(3);
    stop(); registry.eventBus.emitSession('second', event);
    expect(observation).toHaveBeenCalledTimes(3);
});

it('isolates subscriber failures and leaves independently owned channel listeners intact on unbind', async () => {
    const registry = fixture(), received = vi.fn(), background = vi.fn();
    registry.onEvent(() => {throw new Error('Observer failed');}); registry.onEvent(received);
    await registry.bindSession('first');
    registry.eventBus.onSession('first', background);
    registry.eventBus.emitSession('first', event);
    expect(received).toHaveBeenCalledOnce();
    registry.updateStatus('first', 'running'); registry.unbindSession();
    registry.eventBus.emitSession('first', event);
    expect(received).toHaveBeenCalledOnce(); expect(background).toHaveBeenCalledTimes(2);
});

it('unwraps only canonical events, ends outstanding reads on return and never crosses a binding', async () => {
    const registry = fixture();
    await registry.bindSession('first');
    const stream = registry.events();
    const first = stream.next(), second = stream.next();
    registry.eventBus.emitSession('first', event);
    registry.eventBus.emitSession('first', {type: 'stream:content', delta: 'hello'});
    expect(await first).toEqual({done: false, value: {type: 'stream:content', delta: 'hello'}});
    await registry.bindSession('second');
    registry.eventBus.emitSession('second', {type: 'stream:content', delta: 'other'});
    expect((await second).done).toBe(true);
    const fresh = registry.events();
    const pending = fresh.next();
    await fresh.return();
    expect((await pending).done).toBe(true);
});

it('reports overflow to a stalled consumer without losing events for another reader', async () => {
    const registry = fixture();
    await registry.bindSession('first');
    const slow = registry.events(), fast = registry.events();
    for (let i = 0; i < 1100; i++) {
        registry.eventBus.emitSession('first', {type: 'stream:content', delta: String(i)});
        expect((await fast.next()).value).toEqual({type: 'stream:content', delta: String(i)});
    }
    await expect(slow.next()).rejects.toMatchObject({code: 'EVENT_STREAM_OVERRUN'});
    registry.unbindSession();
    expect((await fast.next()).done).toBe(true);
});

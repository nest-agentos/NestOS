import {expect, it, vi} from 'vitest';
import {StreamCheckpoints} from './stream-checkpoints';

it('blocks the producer at a bounded checkpoint and preserves split Unicode content', async () => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const send = vi.fn(async () => gate);
    const stream = new StreamCheckpoints(send);
    const original = 'a'.repeat(16 * 1024 - 1) + '🚀'.repeat(65536);
    const work = stream.push('stream:content', original);
    await Promise.resolve();
    expect(send).toHaveBeenCalledOnce();
    resume();
    await work;
    await stream.flush();
    const deltas = (send.mock.calls as unknown as [{delta: string}[]][]).flatMap(([batch]) => batch.map(item => item.delta));
    expect(deltas.join('')).toBe(original);
    expect(deltas.every(delta => delta.length <= 16 * 1024 && !/[\ud800-\udbff]$/.test(delta))).toBe(true);
});

it('uses bounded atomic writes for alternating deltas', async () => {
    const sizes: number[] = [];
    const stream = new StreamCheckpoints(async batch => { sizes.push(Array.isArray(batch) ? batch.length : 1); });
    for (let i = 0; i < 1000; i++) await stream.push(i % 2 ? 'stream:thinking' : 'stream:content', 'x');
    await stream.flush();
    expect(sizes).toEqual([...Array(31).fill(32), 8]);
});

it('allows a fast first update then writes sparse checkpoints', async () => {
    vi.useFakeTimers();
    try {
        const send = vi.fn(async () => {});
        const stream = new StreamCheckpoints(send);
        await stream.push('stream:content', 'first');
        await vi.advanceTimersByTimeAsync(40);
        expect(send).toHaveBeenCalledOnce();
        await stream.push('stream:content', 'a');
        await vi.advanceTimersByTimeAsync(200);
        expect(send).toHaveBeenCalledOnce();
        await stream.push('stream:content', 'b');
        await vi.advanceTimersByTimeAsync(50);
        expect(send).toHaveBeenLastCalledWith([{type: 'stream:content', delta: 'ab'}]);
    } finally {vi.useRealTimers();}
});

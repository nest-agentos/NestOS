import {EventEmitter} from 'node:events';
import type {ServerResponse} from 'node:http';
import {afterEach, expect, it, vi} from 'vitest';
import {ViewEventStream} from '../../node-host/src/http/view-event-stream';
import {ViewNotifications} from '../../node-host/src/http/view-notifications';

afterEach(() => vi.useRealTimers());
it('invalidates the view on refresh failure and never sends a later event across the missing sequence', async () => {
    vi.useFakeTimers(); let fail!: (error: Error) => void;
    const refresh = vi.fn(() => new Promise<never>((_resolve, reject) => {fail = reject;})), report = vi.fn();
    const stream = Object.assign(new EventEmitter(), {write: vi.fn(), end: vi.fn(), writableLength: 0});
    const journal = new ViewEventStream(); journal.attach(stream as unknown as ServerResponse);
    const queue = new ViewNotifications(() => journal, refresh, report);
    queue.enqueueView({sequence: 1, topic: 'files', value: {}}); await vi.advanceTimersByTimeAsync(16);
    queue.enqueueView({sequence: 2, topic: 'files', value: {}}); fail(new Error('Snapshot unavailable'));
    await vi.advanceTimersByTimeAsync(16);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({message: 'Snapshot unavailable'}));
    expect(journal.destroyed).toBe(true); expect(journal.canResume(0)).toBe(false);
    expect(stream.end).toHaveBeenCalledOnce(); expect(stream.write).not.toHaveBeenCalled();
    queue.enqueueView({sequence: 3, topic: 'files', value: {}}); await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0); queue.close();
});

it('correlates a publication with the ordered stream without logging payloads', async () => {
    vi.useFakeTimers();
    const log=vi.spyOn(console,'info').mockImplementation(()=>{});
    const stream={destroyed:false,write:vi.fn(),end:vi.fn()};
    const notifications=new ViewNotifications(()=>stream,async()=>[],vi.fn());
    try {
        const operationId='12345678-1234-1234-1234-123456789abc';
        await notifications.enqueue({target:'listener',method:'call',args:[{$object:{operationId,publishedAt:Date.now(),body:'secret'}}]});
        await vi.advanceTimersByTimeAsync(16);
        expect(stream.write).toHaveBeenCalledOnce();
        expect(log).toHaveBeenCalledWith('[ViewDelivery]',expect.stringContaining(operationId));
        expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    } finally {notifications.close();log.mockRestore();}
});

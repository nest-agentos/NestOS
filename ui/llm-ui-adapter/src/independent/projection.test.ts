import { describe, expect, it, vi } from 'vitest';
import { ChatProjection } from './projection';

describe('ChatProjection', () => {
    it('skips redundant notifications when snapshot metadata and messages are unchanged', () => {
        const projection = new ChatProjection('session-1');
        const listener = vi.fn();
        projection.subscribe(listener);

        const base = {
            title: 'Root',
            messages: [{
                id: 'm1', revision: 0, role: 'assistant' as const, state: 'streaming' as const,
                parts: [{ id: 'p1', kind: 'markdown' as const, text: 'hello' }],
            }],
            interactions: [],
            loading: false,
            execution: 'running' as const,
            connection: 'online' as const,
            hasEarlier: false,
            allowed: ['send' as const],
        };

        projection.publish(base);
        expect(listener).toHaveBeenCalledTimes(1);
        const firstRevision = projection.getSnapshot().revision;

        // Repeated SSE callbacks for the same already-applied snapshot must not republish.
        projection.publish(structuredClone(base));
        projection.publish(structuredClone(base));
        expect(listener).toHaveBeenCalledTimes(1);
        expect(projection.getSnapshot().revision).toBe(firstRevision);

        // Actual streaming delta still publishes immediately.
        projection.publish({
            ...base,
            messages: [{
                ...base.messages[0],
                parts: [{ id: 'p1', kind: 'markdown' as const, text: 'hello world' }],
            }],
        });
        expect(listener).toHaveBeenCalledTimes(2);
        expect(projection.getSnapshot().revision).toBe(firstRevision + 1);
    });
});

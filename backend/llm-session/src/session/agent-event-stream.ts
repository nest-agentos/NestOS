import type { AgentEvent } from '@nestos/llm-tasks/contracts';
import type { MessageProjectionEvent, SessionEventEnvelope, SessionStructuralEvent } from '../core/types';
import { ConversationError, ConversationErrorCode } from '../core/errors';

const projection = {
    'message:appended': true, 'message:updated': true, 'message:status': true, 'message:citations': true,
    'node:appended': true, 'instructions:changed': true, 'history:refreshed': true, 'messages:cleared': true,
    'messages:deleted': true, 'message:edited': true, 'sibling:switched': true, 'branch:switched': true,
    regenerate_started: true, regenerate_completed: true,
} satisfies Record<MessageProjectionEvent['type'] | SessionStructuralEvent['type'], true>;

type Result = IteratorResult<AgentEvent>;
const done: Result = { done: true, value: undefined };
const capacity = 1024;

/** A live stream belongs to one binding. A lagging reader must recover from a new snapshot. */
export class AgentEventStream implements AsyncIterableIterator<AgentEvent> {
    private readonly queue = new Map<number, AgentEvent>();
    private readonly readers: Array<(result: Result) => void> = [];
    private first = 0;
    private closed = false;
    private failure?: ConversationError;

    constructor(private readonly unsubscribe: () => void) {}

    [Symbol.asyncIterator]() { return this; }

    async next(): Promise<Result> {
        if (this.failure) throw this.failure;
        if (this.closed) return done;
        const value = this.queue.get(this.first);
        if (value) {
            this.queue.delete(this.first++);
            return {done: false, value};
        }
        if (this.readers.length >= capacity) throw new ConversationError(ConversationErrorCode.SESSION_BUSY, 'Too many pending event reads');
        return new Promise(resolve => this.readers.push(resolve));
    }

    push(event: SessionEventEnvelope): void {
        if (this.closed || Object.hasOwn(projection, event.type)) return;
        if (this.queue.size === capacity) {
            this.failure = new ConversationError(ConversationErrorCode.EVENT_STREAM_OVERRUN, 'Session event stream overflow. Reload the snapshot.');
            this.close();
            return;
        }
        const value = {...event.payload, type: event.type} as AgentEvent;
        const reader = this.readers.shift();
        if (reader) reader({done: false, value});
        else this.queue.set(this.first + this.queue.size, value);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.unsubscribe();
        this.queue.clear();
        for (const resolve of this.readers.splice(0)) resolve(done);
    }

    async return(): Promise<Result> {
        this.failure = undefined;
        this.close();
        return done;
    }
}

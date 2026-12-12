import type { EventEnvelope, Kernel, TaskRecord } from '@nestos/durable-kernel';
import type { AgentEvent } from '@nestos/llm-tasks/contracts';
import { isToolLifecycle } from '../session/flow-identity';

type Delta = Extract<AgentEvent, {type: 'stream:content' | 'stream:thinking'}>;

/** The display needs text per channel, not all the individual stream checkpoints. */
class Window {
    through = 0;
    final = false;
    readonly events: EventEnvelope[] = [];
    private readonly streams = new Map<string, {index: number; chunks: string[]}>();
    private request?: string;

    ingest(items: readonly EventEnvelope[]) {
        for (const event of items) this.append(event);
        this.flush();
    }

    private append(event: EventEnvelope) {
        if (event.type === 'flow.logic.completed') this.events.push(event);
        if (event.type === 'effect.retry.scheduled') this.retry(event);
        if (event.type !== 'agent.event') return;
        const payload = event.payload as AgentEvent;
        if (payload.type === 'llm:request') {
            this.flush();
            this.streams.clear();
            this.request = payload.effectId;
            this.events.push(event);
        } else if (isToolLifecycle(payload)) this.events.push(event);
        else if (payload.type === 'stream:thinking' || payload.type === 'stream:content') this.delta(event, payload);
    }

    private delta(event: EventEnvelope, payload: Delta) {
        const stream = this.streams.get(payload.type);
        if (stream) stream.chunks.push(payload.delta);
        else {
            this.streams.set(payload.type, {index: this.events.length, chunks: []});
            this.events.push({...event, payload: {...payload}});
        }
    }

    private flush() {
        for (const {index, chunks} of this.streams.values()) {
            if (!chunks.length) continue;
            const payload = this.events[index].payload as Delta;
            payload.delta += chunks.join('');
            chunks.length = 0;
        }
    }

    private retry(event: EventEnvelope) {
        const id = (event.payload as {effectId: string}).effectId;
        if (id !== this.request) return;
        for (const {index} of [...this.streams.values()].sort((a, b) => b.index - a.index)) this.events.splice(index, 1);
        this.streams.clear();
    }
}

/** One projection owns a cursor per run member. Each read pins the first page's high-water mark. */
export class FlowEventPages {
    private readonly windows = new Map<string, Window>();
    private tail = Promise.resolve();

    get(taskId: string): EventEnvelope[] {
        return this.windows.get(taskId)?.events ?? [];
    }

    cursor(taskId: string): number {
        return this.windows.get(taskId)?.through ?? 0;
    }

    sync(kernel: Kernel, sessionId: string, tasks: TaskRecord[]): Promise<void> {
        const work = this.tail.then(() => this.refresh(kernel, sessionId, tasks));
        this.tail = work.catch(() => {});
        return work;
    }

    private async refresh(kernel: Kernel, sessionId: string, tasks: TaskRecord[]) {
        const active = tasks.filter(task => !this.windows.get(task.id)?.final);
        for (let offset = 0; offset < active.length; offset += 8) {
            const batch = active.slice(offset, offset + 8).map(task => this.read(kernel, sessionId, task));
            const failure = (await Promise.allSettled(batch)).find(entry => entry.status === 'rejected');
            if (failure) throw failure.reason;
        }
    }

    private async read(kernel: Kernel, sessionId: string, task: TaskRecord): Promise<void> {
        let window = this.windows.get(task.id) ?? new Window();
        let throughIndex: number | undefined;
        while (true) {
            const page = await kernel.taskEventPage(sessionId, task.id, {afterIndex: window.through, throughIndex, limit: 100});
            throughIndex = page.throughIndex;
            if ((page.firstAvailableIndex ?? 1) > window.through + 1) window = new Window();
            window.ingest(page.items);
            window.through = page.nextAfterIndex ?? throughIndex;
            this.windows.set(task.id, window);
            if (page.nextAfterIndex === undefined) break;
        }
        window.final = ['failed', 'cancelled', 'succeeded'].includes(task.status);
    }
}

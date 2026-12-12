import type { EventEnvelope, Kernel, TaskRecord } from '@nestos/durable-kernel';
import type { AgentEvent } from '@nestos/llm-tasks/contracts';
import { isToolLifecycle } from '../session/flow-identity';

interface Window {
    through: number;
    final: boolean;
    events: EventEnvelope[];
}

function relevant(event: EventEnvelope): boolean {
    if (event.type === 'flow.logic.completed' || event.type === 'effect.retry.scheduled') return true;
    if (event.type !== 'agent.event') return false;
    const payload = event.payload as AgentEvent;
    return isToolLifecycle(payload) || payload.type === 'stream:content' || payload.type === 'stream:thinking' || payload.type === 'llm:request';
}

/** One projection owns a cursor per run member. Each read pins the first page's high-water mark. */
export class FlowEventPages {
    private readonly windows = new Map<string, Window>();

    get(taskId: string): EventEnvelope[] {
        return this.windows.get(taskId)?.events ?? [];
    }

    cursor(taskId: string): number {
        return this.windows.get(taskId)?.through ?? 0;
    }

    async sync(kernel: Kernel, sessionId: string, tasks: TaskRecord[]): Promise<void> {
        const active = tasks.filter(task => !this.windows.get(task.id)?.final);
        for (let offset = 0; offset < active.length; offset += 8) {
            await Promise.all(active.slice(offset, offset + 8).map(task => this.read(kernel, sessionId, task)));
        }
    }

    private async read(kernel: Kernel, sessionId: string, task: TaskRecord): Promise<void> {
        const previous = this.windows.get(task.id);
        let afterIndex = previous?.through ?? 0;
        let throughIndex: number | undefined;
        const fresh: EventEnvelope[] = [];
        let gap = false;
        while (true) {
            const page = await kernel.taskEventPage(sessionId, task.id, {afterIndex, throughIndex, limit: 100});
            throughIndex = page.throughIndex;
            if ((page.firstAvailableIndex ?? 1) > afterIndex + 1) {
                gap = true;
                fresh.length = 0;
            }
            for (const event of page.items) if (relevant(event)) fresh.push(event);
            if (page.nextAfterIndex === undefined) break;
            afterIndex = page.nextAfterIndex;
        }
        if (this.windows.get(task.id) !== previous) return;
        const events = gap ? [] : previous?.events ?? [];
        for (const event of fresh) events.push(event);
        const final = ['failed', 'cancelled', 'succeeded'].includes(task.status);
        this.windows.set(task.id, {events, through: throughIndex, final});
    }
}

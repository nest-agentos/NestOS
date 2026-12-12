import type { DagNodeDefinition } from '../../contracts';
import type { SessionHandle, TaskHandle, TaskRecord } from '@nestos/durable-kernel';
import { startFlowTask } from '../task-capabilities';
import { object } from '../structured/value';
import {flowTaskHeld} from '../control-tree';

interface Scheduling {
    session: SessionHandle;
    instances: Map<string, TaskHandle[]>;
    tasks: Map<string, TaskRecord>;
    active: number;
    maxConcurrency: number;
    groupActive: Map<string, number>;
}

export function memberGroup(nodes: DagNodeDefinition[], id: string): DagNodeDefinition | undefined {
    return nodes.find(node => node.plugin === 'builtin.taskGroup' && (object(node.config).members as string[] | undefined)?.includes(id));
}

/** Rebuild after graph changes. The compiler guarantees a unique group per worker. */
export function memberGroups(nodes: DagNodeDefinition[]): Map<string, DagNodeDefinition> {
    const groups = new Map<string, DagNodeDefinition>();
    for (const node of nodes) {
        if (node.plugin !== 'builtin.taskGroup') continue;
        const members = object(node.config).members as string[] | undefined;
        for (const id of members ?? []) if (!groups.has(id)) groups.set(id, node);
    }
    return groups;
}

/** Reserved workers have durable identities before a join starts observing them. */
export async function startReservedWorkers(session: SessionHandle, nodes: DagNodeDefinition[], instances: Map<string, TaskHandle[]>, maxConcurrency: number, detached = new Set<string>()): Promise<number | undefined> {
    const groups = memberGroups(nodes);
    if (!groups.size) return;
    const groupByTask = new Map<string, string | undefined>();
    for (const [id, handles] of instances) {
        if (detached.has(id)) continue;
        const group = groups.get(id);
        for (const handle of handles) groupByTask.set(handle.id, group?.id);
    }
    if (!groupByTask.size) return 0;
    const state: Scheduling = { session, instances, tasks: new Map(), active: 0, maxConcurrency, groupActive: new Map() };
    countWorkers(state, groupByTask, await session.listTasks());
    for (const node of nodes) {
        if (state.active >= maxConcurrency) break;
        const group = groups.get(node.id);
        if (group) await startMember(state, node, group);
    }
    return state.active;
}

/** Waiting joins and dispatch controllers never consume the slots needed by their children. */
export function occupiesWorkerSlot(task: TaskRecord): boolean {
    return task.program.kind !== 'flow.join' && task.program.kind !== 'flow.dispatch'
        && !['created', 'succeeded', 'failed', 'cancelled'].includes(task.status);
}

function countWorkers(state: Scheduling, groupByTask: Map<string, string | undefined>, records: TaskRecord[]) {
    for (const task of records) {
        if (!groupByTask.has(task.id) && !(task.parentTaskId && groupByTask.has(task.parentTaskId))) continue;
        state.tasks.set(task.id, task);
        if (!occupiesWorkerSlot(task)) continue;
        state.active++;
        const group = groupByTask.get(task.id);
        if (group) state.groupActive.set(group, (state.groupActive.get(group) ?? 0) + 1);
    }
}

async function startMember(state: Scheduling, node: DagNodeDefinition, group: DagNodeDefinition): Promise<void> {
    const pending = (state.instances.get(node.id) ?? []).filter(handle => state.tasks.get(handle.id)?.status === 'created');
    if (!pending.length) return;
    const groupTask = state.tasks.get(state.instances.get(group.id)?.at(-1)?.id ?? '');
    const limit = Number(object(object(groupTask?.input).config).maxConcurrency ?? object(group.config).maxConcurrency);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`Invalid task group concurrency: ${group.id}`);
    let groupActive = state.groupActive.get(group.id) ?? 0;
    for (const handle of pending) {
        if (state.active >= state.maxConcurrency || groupActive >= limit) break;
        const task = state.tasks.get(handle.id)!;
        if (flowTaskHeld(task)) continue;
        await startFlowTask(state.session, handle, task.program.kind, node.capabilities ?? [], node.budget);
        state.active++;
        state.groupActive.set(group.id, ++groupActive);
    }
}

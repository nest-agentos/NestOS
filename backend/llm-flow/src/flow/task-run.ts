import type { JsonValue, SessionHandle, TaskRecord } from '@nestos/durable-kernel';
import type { FlowWorkspacePolicy } from '../contracts';
import { readFlowSchedulerCheckpoint } from './checkpoint-store';
import { readMemberRecords } from './run-members';

export interface FlowTaskWorkspace {
    rootTaskId: string;
    policy: FlowWorkspacePolicy;
    lease: JsonValue;
}

/** Missing isolated-workspace records are errors, never permission to use the shared directory. */
export async function resolveFlowTaskWorkspace(session: SessionHandle, taskId: string): Promise<FlowTaskWorkspace | undefined> {
    const root = await resolveFlowRunForTask(session, taskId);
    if (!root) return undefined;
    const checkpoint = await readFlowSchedulerCheckpoint(session, root.id);
    if (!checkpoint?.spec || !Array.isArray(checkpoint.spec.nodes)) throw new Error(`Flow checkpoint is unavailable: ${root.id}`);
    const policy = checkpoint.spec.runPolicy?.workspace;
    if (!policy || policy.mode === 'shared') return undefined;
    if (policy.mode !== 'worktree' && policy.mode !== 'read-only') throw new Error(`Invalid Flow workspace policy: ${root.id}`);
    const lease = await session.getShared(`flow.run.${root.id}.workspace-lease`);
    if (!lease || lease.value === null) throw new Error(`Flow workspace lease is unavailable: ${root.id}`);
    return { rootTaskId: root.id, policy: structuredClone(policy), lease: structuredClone(lease.value) };
}

/** Resolve independent Flow nodes and their descendants using authoritative Run membership. */
export async function resolveFlowRunForTask(session: Pick<SessionHandle, 'id' | 'listTasks' | 'getShared' | 'getSharedMany'>, taskId: string): Promise<TaskRecord | undefined> {
    const tasks = await session.listTasks();
    const ancestors = taskAncestry(session.id, tasks, taskId);
    const roots = tasks.filter(task => task.sessionId === session.id && task.program.kind === 'flow.aggregate' && task.labels?.kind === 'flow-root');
    const selected = await nearestRoot(session, roots, ancestors, taskId);
    if (!selected && tasks.some(task => ancestors.has(task.id) && task.labels?.flowNodeId)) {
        throw new Error(`Flow membership is missing for Task: ${taskId}`);
    }
    return selected;
}

async function nearestRoot(session: Pick<SessionHandle, 'getShared' | 'getSharedMany'>, roots: TaskRecord[],
    ancestors: Map<string, number>, taskId: string) {
    let selected: TaskRecord | undefined, nearest = Infinity, ambiguous = false;
    for (let start = 0; start < roots.length; start += 32) {
        const batch = roots.slice(start, start + 32);
        const groups = await readMemberRecords(session, batch);
        for (const [i, root] of batch.entries()) {
            const distance = groups[i].reduce((min, member) => Math.min(min, ancestors.get(member.taskId) ?? Infinity),
                ancestors.get(root.id) ?? Infinity);
            if (distance === Infinity || distance > nearest) continue;
            ambiguous = distance === nearest;
            selected = root;
            nearest = distance;
        }
    }
    if (ambiguous) throw new Error(`Ambiguous Flow membership for Task: ${taskId}`);
    return selected;
}

function taskAncestry(sessionId: string, tasks: TaskRecord[], taskId: string): Map<string, number> {
    const records = new Map(tasks.map(task => [task.id, task]));
    const ancestors = new Map<string, number>();
    let current: string | undefined = taskId;
    while (current) {
        if (ancestors.has(current)) throw new Error(`Task ancestry cycle: ${taskId}`);
        const task = records.get(current);
        if (!task || task.sessionId !== sessionId) throw new Error(`Task ancestry is unavailable: ${current}`);
        ancestors.set(current, ancestors.size);
        current = task.parentTaskId;
    }
    return ancestors;
}

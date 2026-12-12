import { taskStat } from '@nestos/durable-kernel';
import type { SessionHandle, TaskRecord, TaskHandle } from '@nestos/durable-kernel';
import {isInvocationIdentity, type InvocationIdentity} from '../contracts/flow';
import {invocationFromLabels} from './invocation-identity';
import {submitFlowRetry} from './retry-submission';

export interface FlowRunMember {
    invocation?: InvocationIdentity;
    taskId: string;
    nodeId: string;
    iteration: number;
    detached: boolean;
    budget?: Record<string, number>;
    retryOfTaskId?: string;
    retryRequestId?: string;
    retryMode?: 'task' | 'graph';
}

type MemberReader = Pick<SessionHandle, 'getShared' | 'getSharedMany'>;

export async function readMemberRecords(session: MemberReader, roots: TaskRecord[]): Promise<FlowRunMember[][]> {
    for (const root of roots) {
        if (root.program.kind !== 'flow.aggregate' || root.labels?.kind !== 'flow-root') throw new Error(`Not a Flow run: ${root.id}`);
    }
    const keys = roots.flatMap(root => [`flow.run.${root.id}.members`, `flow.run.${root.id}.retries`]);
    const snapshot = session.getSharedMany ? await session.getSharedMany(keys) : undefined;
    const values = snapshot ? keys.map(key => snapshot[key]) : await Promise.all(keys.map(key => session.getShared(key)));
    return roots.map((root, index) => {
        const base = members(values[2 * index]?.value ?? (root.input as {runTasks?: unknown} | undefined)?.runTasks);
        return base.concat(members(values[2 * index + 1]?.value ?? []));
    });
}

export async function readFlowRunMembers(session: MemberReader & Partial<Pick<SessionHandle, 'listTasks'>>, root: TaskRecord): Promise<FlowRunMember[]> {
    const [entries] = await readMemberRecords(session, [root]);
    const result = entries.map(member => ({...member}));
    if (session.listTasks) {
        const tasks = await session.listTasks(), labels = new Map(tasks.map(task => [task.id, task.labels]));
        appendDescendants(result, tasks);
        for (const member of result) {
            const invocation = invocationFromLabels(labels.get(member.taskId));
            if (invocation) member.invocation = invocation;
        }
    }
    return result;
}

function childIndex(tasks: TaskRecord[]) {
    const children = new Map<string, TaskRecord[]>();
    for (const task of tasks) if (task.parentTaskId) {
        const rows = children.get(task.parentTaskId) ?? [];
        rows.push(task);
        children.set(task.parentTaskId, rows);
    }
    return children;
}

function appendDescendants(result: FlowRunMember[], tasks: TaskRecord[]): void {
    const known = new Set(result.map(member => member.taskId));
    const owners = new Set(tasks.filter(task => task.program?.kind === 'flow.dispatch').map(task => task.id));
    const queue = result.filter(member => owners.has(member.taskId));
    const children = childIndex(tasks);
    for (const parent of queue) {
        for (const task of children.get(parent.taskId) ?? []) {
            if (known.has(task.id)) continue;
            const member = {taskId: task.id, nodeId: `${parent.nodeId}/${task.labels?.dispatchKey ?? task.id}`,
                iteration: Number(task.labels?.dispatchRound) || 1, detached: parent.detached};
            known.add(task.id);
            result.push(member);
            queue.push(member);
        }
    }
}

/** Detached members may outlive the aggregate root. Drain them before closing workspace handles. */
export async function waitForFlowRunTasks(session: SessionHandle, rootId: string, signal?: AbortSignal): Promise<void> {
    const root = (await (await session.attachTask(rootId)).status()).task;
    const ids = new Set([rootId]);
    while (true) {
        signal?.throwIfAborted();
        const [members] = await readMemberRecords(session, [root]);
        for (const member of members) ids.add(member.taskId);
        const tasks = await session.listTasks();
        const {pending, active} = workspaceMembers(tasks, ids, rootId);
        if (!pending.length && !active) return;
        if (!pending.length) await new Promise(resolve => setTimeout(resolve, 25));
        for (let i = 0; i < pending.length; i += 16) {
            signal?.throwIfAborted();
            await Promise.all(pending.slice(i, i + 16).map(async id => (await session.attachTask(id)).wait({signal})));
        }
    }
}

function workspaceMembers(tasks: TaskRecord[], ids: Set<string>, rootId: string) {
    const records = new Map(tasks.map(task => [task.id, task])), children = childIndex(tasks);
    const pending: string[] = [];
    let active = false;
    for (const id of ids) {
        const task = records.get(id);
        if (!task) throw new Error('Flow workspace member is unavailable');
        for (const child of children.get(id) ?? []) ids.add(child.id);
        if (id !== rootId && !['succeeded', 'failed', 'cancelled'].includes(task.status)) pending.push(id);
        active ||= taskStat(task).activeOperations > 0;
    }
    return {pending, active};
}

/** Prepare a deferred retry and publish membership before any authorization or execution. */
export async function prepareFlowTaskRetry(session: SessionHandle, rootId: string, sourceId: string, requestId: string,
    mode: 'task' | 'graph' = 'task'): Promise<TaskHandle> {
    if (typeof requestId !== 'string' || !requestId.trim()) throw new Error('Flow retry requires requestId');
    const root = (await (await session.attachTask(rootId)).status()).task;
    const entries = await readFlowRunMembers(session, root);
    const accepted = entries.find(entry => entry.retryRequestId === requestId);
    if (accepted) {
        checkRetry(accepted, sourceId, mode);
        return session.attachTask(accepted.taskId);
    }
    if (['succeeded', 'failed', 'cancelled'].includes(root.status))
        throw Object.assign(new Error('Run is terminal; create a new invocation to run it again'), {code: 'FLOW_RUN_TERMINAL'});
    const source = entries.find(entry => entry.taskId === sourceId);
    if (!source) throw new Error(`Task is outside this run: ${sourceId}`);
    const retry = await submitFlowRetry(session, root, sourceId, requestId);
    return publishFlowRetry(session, rootId, source, entries, retry, sourceId, requestId, mode);
}

function checkRetry(accepted: FlowRunMember, sourceId: string, mode: 'task' | 'graph', taskId = accepted.taskId) {
    if (accepted.taskId !== taskId || accepted.retryOfTaskId !== sourceId || (accepted.retryMode ?? 'task') !== mode)
        throw Object.assign(new Error('Flow retry identity belongs to another request'), {code: 'FLOW_RETRY_IDENTITY_CONFLICT'});
}

async function publishFlowRetry(session: SessionHandle, rootId: string, source: FlowRunMember, entries: FlowRunMember[],
    retry: TaskHandle, sourceId: string, requestId: string, mode: 'task' | 'graph'): Promise<TaskHandle> {
    const key = `flow.run.${rootId}.retries`;
    const start = latestIteration(source.nodeId, entries);
    let previousVersion: number | undefined;
    while (true) {
        const saved = await session.getShared(key), current = members(saved?.value ?? []);
        const accepted = current.find(entry => entry.retryRequestId === requestId);
        if (accepted) {
            if (accepted.taskId !== retry.id) await retry.cancel('Flow retry identity already belongs to another task');
            checkRetry(accepted, sourceId, mode, retry.id);
            return retry;
        }
        if (current.some(entry => entry.taskId === retry.id)) return retry;
        const iteration = Math.max(start, latestIteration(source.nodeId, current)) + 1;
        if (!Number.isSafeInteger(iteration)) throw new Error('Flow iteration overflow');
        const entry = { ...source, taskId: retry.id, iteration, retryOfTaskId: sourceId, retryRequestId: requestId, retryMode: mode };
        try {
            await session.setShared(key, JSON.parse(JSON.stringify([...current, entry])), { expectedVersion: saved?.version ?? null });
            return retry;
        } catch (error) {
            const version = saved?.version ?? 0;
            if ((error as {code?: string})?.code !== 'CONFLICT' || version === previousVersion) throw error;
            previousVersion = version;
        }
    }
}

function latestIteration(nodeId: string, entries: FlowRunMember[]) {
    return entries.reduce((max, entry) => entry.nodeId === nodeId ? Math.max(max, entry.iteration) : max, 0);
}

function members(value: unknown): FlowRunMember[] {
    if (!Array.isArray(value) || value.some(entry => !entry || typeof entry.taskId !== 'string' || !entry.taskId
        || typeof entry.nodeId !== 'string' || !entry.nodeId || !Number.isSafeInteger(entry.iteration) || entry.iteration < 1
        || entry.invocation !== undefined && !isInvocationIdentity(entry.invocation)
        || entry.retryRequestId !== undefined && (typeof entry.retryRequestId !== 'string' || !entry.retryRequestId.trim())
        || entry.retryMode !== undefined && !['task', 'graph'].includes(entry.retryMode))) {
        throw new Error('Invalid Flow membership record');
    }
    return value;
}

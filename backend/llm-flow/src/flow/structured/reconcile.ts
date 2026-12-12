import type { SessionHandle, TaskHandle, TaskRecord } from '@nestos/durable-kernel';
import { startFlowTask } from '../task-capabilities';
import type { DispatchInput, PreparedBranch } from './types';
import {flowTaskHeld} from '../control-tree';
import {occupiesWorkerSlot} from '../control/scheduling';

function dispatchIndex(records: TaskRecord[], ownerIds: Set<string>) {
    const dispatch = new Map<string, TaskRecord>(), children = new Map<string, TaskRecord[]>();
    let active = 0;
    for (const task of records) {
        const own = ownerIds.has(task.id);
        const parent = task.parentTaskId;
        if (parent && ownerIds.has(parent)) {
            const siblings = children.get(parent) ?? [];
            siblings.push(task);
            children.set(parent, siblings);
        } else if (!own) continue;
        if (task.program.kind === 'flow.dispatch') {
            if (own) dispatch.set(task.id, task);
        } else if (occupiesWorkerSlot(task)) active++;
    }
    return {dispatch, children, active};
}

function branchIndex(input: DispatchInput) {
    const branches = new Map<string, PreparedBranch>();
    for (const branch of input.branches) if (!branches.has(branch.key)) branches.set(branch.key, branch);
    const revision = input.revision?.invocation;
    if (revision && !branches.has(revision.key)) branches.set(revision.key, revision);
    return branches;
}

async function attachChildren(session: SessionHandle, index: ReturnType<typeof dispatchIndex>, attached: Map<string, TaskHandle>) {
    let batch: string[] = [];
    const load = async () => {
        const handles = await Promise.all(batch.map(id => session.attachTask(id)));
        for (const [index, handle] of handles.entries()) {
            if (handle.id !== batch[index]) throw new Error('Dispatch child identity mismatch');
            attached.set(handle.id, handle);
        }
    };
    for (const id of index.dispatch.keys()) {
        for (const child of index.children.get(id) ?? []) {
            if (attached.has(child.id)) continue;
            batch.push(child.id);
            if (batch.length === 32) {
                await load();
                batch = [];
            }
        }
    }
    if (batch.length) await load();
}

/** Reconcile only known owners. A handle cache belongs to one fenced scheduler lease. */
export async function reconcileDispatchChildren(session: SessionHandle, owners: TaskHandle[], visit: (task: TaskHandle) => void,
    maxConcurrency: number, records?: TaskRecord[], attached?: Map<string, TaskHandle>): Promise<number | undefined> {
    if (!owners.length) return;
    const ownerIds = new Set(owners.map(owner => owner.id));
    const index = dispatchIndex(records ?? await session.listTasks(), ownerIds);
    if (!index.dispatch.size) return;
    const handles = attached ?? new Map<string, TaskHandle>();
    await attachChildren(session, index, handles);
    for (const id of ownerIds) {
        const parent = index.dispatch.get(id);
        if (!parent) continue;
        index.active += await reconcileOwner(session, parent, index.children.get(id) ?? [], handles, visit, maxConcurrency - index.active);
    }
    return index.active;
}

function ownerHeld(parent: TaskRecord) {
    return parent.status === 'cancelled' || parent.status === 'failed' || flowTaskHeld(parent);
}

async function reconcileOwner(session: SessionHandle, parent: TaskRecord, children: TaskRecord[], handles: Map<string, TaskHandle>,
    visit: (task: TaskHandle) => void, slots: number) {
    const held = ownerHeld(parent);
    let branches: Map<string, PreparedBranch> | undefined;
    let started = 0;
    for (const child of children) {
        const handle = handles.get(child.id)!;
        visit(handle);
        if (held || child.status !== 'created' || started >= slots || flowTaskHeld(child)) continue;
        branches ??= branchIndex(parent.input as DispatchInput);
        const branch = branches.get(child.labels?.dispatchKey ?? '');
        if (!branch) throw new Error('Dispatch child has no declared branch');
        await startFlowTask(session, handle, child.program.kind, branch.target.capabilities ?? [], branch.target.budget);
        started++;
    }
    return started;
}

import type { SessionHandle, TaskHandle } from '@nestos/durable-kernel';
import type { DagNodeDefinition, DagPluginCatalog, HarnessHookEvent } from '../contracts';
import type { FlowExecutionHandle } from './executor';
import type { SchedulerLease } from './scheduler-lease';
import type { DelegationController } from './delegation-controller';
import type { FlowVariableStore } from './variables';
import { isSchedulerOwnershipLost } from './scheduler-lease';
import { instanceKey, parseInstanceKey } from './node-instance';
import { memberGroups, startReservedWorkers } from './control/scheduling';
import { reconcileDispatchChildren } from './structured/reconcile';
import { assertNodeOutputs } from './port-contract';
import {flowTaskHeld} from './control-tree';

import {PendingObserver, type Pending} from './pending-observer';
type Exit = Awaited<ReturnType<TaskHandle['wait']>>;
interface SchedulerPorts {
    session: SessionHandle;
    run: FlowExecutionHandle;
    lease?: SchedulerLease;
    nodes: DagNodeDefinition[];
    instances: Map<string, TaskHandle[]>;
    programs: WeakMap<TaskHandle, string>;
    completed: Set<string>;
    detachedNodes: Set<string>;
    nodeGenerations: Map<string, number>;
    completionOrder: string[];
    delegationGroupByChild: Map<string, string>;
    maxConcurrency: number;
    variableStore: FlowVariableStore;
    plugins: DagPluginCatalog;
    delegation: DelegationController;
    isDisposed(): boolean;
    enforceDeadlines(): Promise<void>;
    refreshCallInputs(): Promise<void>;
    readyNodes(): DagNodeDefinition[];
    /** Report skip decisions that became durable since the previous dispatch pass. */
    reportSkips?(): Promise<void>;
    submitNode(node: DagNodeDefinition, historyGroup?: string, grouped?: boolean): Promise<void>;
    accountTokens(output: unknown): Promise<void>;
    emitHook(event: HarnessHookEvent, payload: Record<string, unknown>): Promise<void>;
    compensateChain(key: string): Promise<void>;
    applyEffects(output: unknown, nodeId: string): Promise<void>;
    saveCheckpoint(): Promise<void>;
    publish(run: FlowExecutionHandle): void;
}

/** Schedule live instances through explicit ports; the executor owns durable assembly. */
export class FlowScheduler {
    private readonly attached = new Map<string, TaskHandle>();
    constructor(private readonly state: SchedulerPorts) {}

    async run(): Promise<'completed' | 'detached'> {
        const observer = new PendingObserver(this.state.session, this.state.run.root);
        try { return await this.schedule(observer); }
        finally { await observer.close(); }
    }

    private async schedule(observer: PendingObserver): Promise<'completed' | 'detached'> {
        while (true) {
            const permission = await this.permission();
            if (permission === 'detached') return 'detached';
            if (permission === 'paused') continue;
            await this.state.enforceDeadlines();
            await this.dispatch();
            const pending = this.pending();
            if (!pending.length) {
                if (this.state.readyNodes().length) continue;
                return 'completed';
            }
            const settled = await observer.next(pending);
            if (this.state.isDisposed()) return 'detached';
            if ('interaction' in settled) {
                await this.state.saveCheckpoint();
                this.state.publish(this.state.run);
            } else if ('exit' in settled) await this.settle(settled, pending);
        }
    }

    private async permission(): Promise<'run' | 'paused' | 'detached'> {
        try { await this.state.lease?.assertOwned(); }
        catch (error) {
            if (!isSchedulerOwnershipLost(error)) throw error;
            return 'detached';
        }
        if (this.state.isDisposed()) return 'detached';
        const root = (await this.state.run.root.status()).task;
        if (root.status === 'cancelled') throw new Error('Flow run cancelled');
        if (flowTaskHeld(root)) {
            await new Promise(resolve => setTimeout(resolve, 25));
            return 'paused';
        }
        return 'run';
    }

    private async reconcile(): Promise<number | undefined> {
        const {session, instances, programs, run, maxConcurrency} = this.state;
        const owners: TaskHandle[] = [];
        let check = false;
        for (const handles of instances.values()) for (const handle of handles) {
            owners.push(handle);
            const kind = programs.get(handle);
            if (!kind || kind === 'flow.dispatch') check = true;
        }
        if (!check) return;
        // Recovered and manually retried instances must be classified by durable program kind.
        const records = await session.listTasks();
        const kinds = new Map(records.map(task => [task.id, task.program.kind]));
        for (const handle of owners) {
            const kind = kinds.get(handle.id);
            if (kind) programs.set(handle, kind);
        }
        return reconcileDispatchChildren(session, owners, task => {
            run.taskIds.add(task.id);
            (run.childTasks ??= new Map()).set(task.id, task);
        }, maxConcurrency, records, this.attached);
    }

    private async dispatch(): Promise<void> {
        const state = this.state;
        const scoped = await this.reconcile();
        const grouped = await startReservedWorkers(state.session, state.nodes, state.instances, state.maxConcurrency, state.detachedNodes);
        const capacity = Math.max(0, state.maxConcurrency - (grouped ?? scoped ?? this.activeCount()));
        await state.refreshCallInputs();
        const candidates = state.readyNodes();
        await state.reportSkips?.();
        const groups = memberGroups(state.nodes);
        const reserved: DagNodeDefinition[] = [], ordinary: DagNodeDefinition[] = [];
        for (const node of candidates) {
            if (groups.has(node.id) || node.plugin === 'builtin.join') reserved.push(node);
            else if (ordinary.length < capacity) ordinary.push(node);
        }
        const ready = reserved.concat(ordinary);
        const historyGroup = ready.length > 1 ? `${state.run.root.id}:${ready.map(node => `${node.id}#${state.instances.get(node.id)?.length ?? 0}@${state.nodeGenerations.get(node.id) ?? 0}`).join(',')}` : undefined;
        for (const node of ready) await state.submitNode(node, historyGroup, groups.has(node.id));
    }

    private activeCount(): number {
        const {instances, detachedNodes, completed} = this.state;
        let active = 0;
        for (const [nodeId, handles] of instances) {
            if (detachedNodes.has(nodeId)) continue;
            for (const [i, handle] of handles.entries()) {
                if (this.state.programs.get(handle) === 'flow.join') continue;
                if (!completed.has(instanceKey(nodeId, i + 1))) active++;
            }
        }
        return active;
    }

    private pending(): Pending[] {
        const { instances, detachedNodes, completed } = this.state;
        return [...instances].flatMap(([nodeId, handles]) => detachedNodes.has(nodeId) ? [] :
            handles.map((handle, index) => ({ key: instanceKey(nodeId, index + 1), handle }))
                .filter(({ key }) => !completed.has(key)));
    }

    private async settle(settled: { key: string; exit: Exit }, pending: Pending[]): Promise<void> {
        const state = this.state, {nodeId} = parseInstanceKey(settled.key);
        const taskId = pending.find(item => item.key === settled.key)!.handle.id;
        state.completed.add(settled.key);
        state.completionOrder.push(nodeId);
        if (settled.exit.status === 'succeeded') {
            const settledNode = state.nodes.find(candidate => candidate.id === nodeId);
            // Validate the producer contract even when consumers accept a wider schema.
            if (settledNode) {
                state.variableStore.pruneInstances(state.instances);
                assertNodeOutputs(settledNode, state.plugins, settled.exit.output);
                state.variableStore.commit(settledNode, taskId, settled.exit.output);
            }
        }
        await state.accountTokens(settled.exit.output);
        await state.delegation.settle(settled.key, settled.exit.status === 'succeeded');
        await state.emitHook(settled.exit.status === 'failed' ? 'task.failed' : 'task.completed', {
            nodeId, taskId,
            status: settled.exit.status,
        });
        await this.notifyDelegatedChild(settled);
        if (settled.exit.status === 'failed') {
            await state.compensateChain(settled.key);
            await state.delegation.fail(settled.key, settled.exit.error?.message);
        }
        await state.applyEffects(settled.exit.output, nodeId);
        await state.delegation.apply(settled.key, settled.exit.output);
        await state.saveCheckpoint();
    }

    private async notifyDelegatedChild(settled: { key: string; exit: Exit }): Promise<void> {
        const state = this.state;
        if (state.delegationGroupByChild.has(parseInstanceKey(settled.key).nodeId)) {
            await state.emitHook('agent.stopped', {
                nodeId: parseInstanceKey(settled.key).nodeId,
                status: settled.exit.status,
            });
        }
    }

}

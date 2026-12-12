import type { JsonValue, SessionHandle, TaskHandle, TaskSpec } from '@nestos/durable-kernel';
import type { DagNodeDefinition, FlowRunGoal } from '../contracts';
import {invocationLabels} from '../contracts/flow';
import {targetLabels} from '../contracts/call-target';
import type { FlowExecutionHandle } from './executor';
import type { DelegationGroup } from './delegation-runtime';
import type { SchedulerCheckpoint } from './scheduler-checkpoint';
import { readFlowSchedulerCheckpoint } from './checkpoint-store';
import { serializeFlowSkips, type FlowSkipRecords } from './skip-state';
import { variableCurrent } from './variables';

interface AggregationState {
    instances: Map<string, TaskHandle[]>;
    nodes: DagNodeDefinition[];
    detachedNodes: Set<string>;
    groups: Map<string, DelegationGroup>;
    completionOrder: string[];
    /** Optional: a Run without a skip ledger simply reports no skipped nodes. */
    skipRecords?: FlowSkipRecords;
}
const NO_SKIPS: FlowSkipRecords = new Map();

interface AggregationRequest {
    goal?: FlowRunGoal;
    usage: FlowExecutionHandle['usage'];
    existing?: FlowExecutionHandle;
    awaitingSchedule?: boolean;
    toleratedFailures: Set<string>;
    initial?: Record<string, JsonValue>;
}

/** Persist the Run's root projection without driving node scheduling. */
export class FlowRunAggregation {
    constructor(private readonly session: SessionHandle, private readonly state: AggregationState,
        private readonly beforeRootSubmit?: () => void) {}

    async finish(request: AggregationRequest): Promise<FlowExecutionHandle> {
        const root = await this.aggregate(request);
        const { instances, detachedNodes } = this.state;
        if (request.existing) {
            request.existing.usage = request.usage;
            request.existing.goal = request.goal;
            request.existing.detachedNodes = detachedNodes;
            return request.existing;
        }
        return {
            sessionId: this.session.id, root,
            nodes: new Map([...instances].map(([id, handles]) => [id, handles[handles.length - 1]])),
            iterations: new Map([...instances].map(([id, handles]) => [id, handles.length])),
            goal: request.goal, detachedNodes,
            taskIds: new Set([...instances.values()].flatMap(handles => handles.map(handle => handle.id)).concat(root.id)),
            usage: request.usage,
        };
    }

    private async aggregate(request: AggregationRequest): Promise<TaskHandle<JsonValue>> {
        const root = request.existing?.root;
        const checkpoint = root && !request.awaitingSchedule
            ? await readFlowSchedulerCheckpoint(this.session, root.id) : undefined;
        const dependencies = this.dependencies(request.toleratedFailures);
        const input = this.input(request, checkpoint, dependencies);
        if (root) {
            await this.session.setShared(`flow.run.${root.id}.members`, jsonValue(input.runTasks), {history: 'latest'});
            await this.session.setShared(`flow.run.${root.id}.metadata`, input.run);
            await this.session.signal(root.id, { type: 'flow.schedule.completed', payload: jsonValue(input) });
            return root;
        }
        return this.submitRoot(input, request, dependencies);
    }

    private submitRoot(input: ReturnType<FlowRunAggregation['input']>, request: AggregationRequest,
        dependencies: ReturnType<FlowRunAggregation['dependencies']>): Promise<TaskHandle<JsonValue>> {
        const initialCheckpoint = request.initial?.initialScheduler as unknown as SchedulerCheckpoint | undefined;
        const spec: TaskSpec<typeof input> = {
            recovery: {scope: 'flow.scheduler', until: 'terminal'},
            program: { kind: 'flow.aggregate', version: '1' }, input,
            ...(initialCheckpoint?.spec.invocation ? { requestId: `flow-invocation:${initialCheckpoint.spec.invocation.requestId}` } : {}),
            // Terminal dependencies still decide success, including suppressed outputs.
            dependsOn: request.awaitingSchedule ? [] : dependencies.map(item => ({ task: item.taskId, condition: 'terminal' })),
            labels: { kind: 'flow-root', ...targetLabels(initialCheckpoint?.spec.invocation?.target), ...invocationLabels(initialCheckpoint?.spec.invocation?.invocationId
                ? initialCheckpoint.spec.invocation as import('../contracts').InvocationIdentity : undefined) },
        };
        this.beforeRootSubmit?.();
        return this.session.submit(spec);
    }

    private dependencies(toleratedFailures: Set<string>) {
        const state = this.state;
        const suppressed = new Set(state.nodes.filter(node => node.outputPolicy?.includeInRunOutput === false
            || (node.outputPolicy?.includeInRunOutput === undefined && record(node.config).persistOutput === false)).map(node => String(node.id)));
        return orderDelegationResults([...state.instances].filter(([id]) => !state.detachedNodes.has(id))
            .map(([nodeId, handles]) => ({ taskId: handles[handles.length - 1].id, nodeId,
                tolerated: toleratedFailures.has(nodeId), collectOutput: !suppressed.has(nodeId) })), state.groups, state.completionOrder);
    }

    private input(request: AggregationRequest, checkpoint: SchedulerCheckpoint | undefined,
        dependencies: ReturnType<FlowRunAggregation['dependencies']>) {
        const variables = checkpoint?.variables;
        return { ...request.initial,
            ...(variables && Object.keys(variables.initial).length ? { variables: jsonValue({ initial: variables.initial,
                changes: variables.commits, current: variableCurrent(variables) }) } : {}),
            dependencies, awaitingSchedule: request.awaitingSchedule ?? false,
            skipped: this.skipped(),
            run: jsonValue({ version: 1, goal: request.goal ?? null, usage: request.usage }),
            runTasks: runMembers(this.state.instances, this.state.nodes, this.state.detachedNodes) };
    }

    /** Skipped nodes never run, so the Run result is where their reason stays readable. */
    private skipped() {
        return serializeFlowSkips(this.state.skipRecords ?? NO_SKIPS).map(([nodeId, record]) => ({
            nodeId, reason: record.reason, iteration: record.iteration, ...(record.cause ? { cause: record.cause } : {}),
        }));
    }
}

export function runMembers(instances: Map<string, TaskHandle[]>, nodes: DagNodeDefinition[], detached: Set<string>) {
    const budgets = new Map(nodes.map(node => [node.id, node.budget]));
    return [...instances].flatMap(([nodeId, handles]) => handles.map((handle, index) => ({
        nodeId, taskId: handle.id, iteration: index + 1, detached: detached.has(nodeId),
        budget: jsonValue(budgets.get(nodeId) ?? {}),
    })));
}

function orderDelegationResults<T extends { nodeId: string }>(values: T[], groups: Map<string, DelegationGroup>, completionOrder: string[]): T[] {
    const result = [...values];
    const indices = new Map(values.map((value, index) => [value.nodeId, index]));
    const rank = new Map(completionOrder.map((nodeId, index) => [nodeId, index]));
    for (const group of groups.values()) {
        if (group.resultOrder !== 'completion') continue;
        const positions = [...group.children].map(id => indices.get(id)).filter((index): index is number => index !== undefined)
            .sort((a, b) => a - b);
        const ordered = positions.map(index => result[index])
            .sort((left, right) => (rank.get(left.nodeId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.nodeId) ?? Number.MAX_SAFE_INTEGER));
        positions.forEach((position, index) => { result[position] = ordered[index]; indices.set(ordered[index].nodeId, position); });
    }
    return result;
}

function record(value: unknown): Record<string, JsonValue> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
}

function jsonValue(value: unknown): JsonValue {
    return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

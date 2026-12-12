import type { DagNodeOutcome } from '../contracts';
import type {
    Decision,
    DurableTaskProgram,
    JsonValue,
    TaskInputEvent,
} from '@nestos/durable-kernel';
import { collectDependency, dependencyWait } from '@nestos/llm-tasks';
import { aggregateOutcome, reduceOutcome, routeOutcome, spawnOutcome, transformOutcome } from './operations';
import { FlowReducerRegistry, projectSummary } from './structured/join';
import type { FlowJoinConfig } from '../contracts';
import type { ResultSlot } from './structured/types';
import { returnOutcome } from './function-outputs';

type Exit = Extract<TaskInputEvent, { type: 'task-exited' }>;

export interface FlowDependencyBinding {
    taskId: string;
    input: string;
    output?: string;
    edgeId?: string;
    injectOutput?: boolean;
}

export interface FlowValueInput {
    operation: 'transform' | 'reduce' | 'route' | 'spawn' | 'aggregate' | 'taskGroup' | 'loop' | 'return';
    iteration?: number;
    nodeId?: string;
    config: Record<string, JsonValue>;
    inputs: Record<string, JsonValue>;
    dependencies: FlowDependencyBinding[];
    /** Flow runtime parameters — made available to route expressions via `param` kind. */
    parameters?: Record<string, JsonValue>;
}

interface FlowValueState extends FlowValueInput {
    dependencyOutputs: Record<string, JsonValue>;
    resolvedDependencyIds: string[];
}

export class FlowValueProgram implements DurableTaskProgram<FlowValueState, FlowValueInput, DagNodeOutcome> {
    readonly manifest = { kind: 'flow.value', version: '1' };
    constructor(private readonly reducers = new FlowReducerRegistry()) {}

    init(input: FlowValueInput): Decision<FlowValueState, DagNodeOutcome> {
        const state = { ...clone(input), dependencyOutputs: {}, resolvedDependencyIds: [] };
        return input.dependencies.length ? { state, next: dependencyWait(input.dependencies) } : completeValue(state, this.reducers);
    }

    reduce(state: Readonly<FlowValueState>, event: TaskInputEvent): Decision<FlowValueState, DagNodeOutcome> {
        return this.reduceExits(state, [event]);
    }

    reduceExits(state: Readonly<FlowValueState>, events: readonly TaskInputEvent[]): Decision<FlowValueState, DagNodeOutcome> {
        const next = copyReceipts(state);
        return collectDependency(next.dependencies, next.dependencyOutputs, next.resolvedDependencyIds, events, 'result')
            ? completeValue(next, this.reducers)
            : { state: next, next: dependencyWait(next.dependencies, next.resolvedDependencyIds) };
    }
}

function copyReceipts<S extends Pick<FlowValueState, 'resolvedDependencyIds' | 'dependencyOutputs'>>(state: S) {
    return { ...state, resolvedDependencyIds: [...state.resolvedDependencyIds], dependencyOutputs: { ...state.dependencyOutputs } };
}

export interface FlowHumanInput {
    requestId: string;
    prompt: string;
    schema?: JsonValue;
    dependencies: FlowDependencyBinding[];
}

interface FlowHumanState extends FlowHumanInput {
    phase: 'dependencies' | 'interaction';
    dependencyOutputs: Record<string, JsonValue>;
    resolvedDependencyIds: string[];
}

export class FlowHumanProgram implements DurableTaskProgram<FlowHumanState, FlowHumanInput, DagNodeOutcome> {
    readonly manifest = { kind: 'flow.human', version: '1' };

    init(input: FlowHumanInput): Decision<FlowHumanState, DagNodeOutcome> {
        if (!input.prompt.trim()) throw new Error('Human Flow node requires a prompt');
        const state: FlowHumanState = {
            ...clone(input), phase: input.dependencies.length ? 'dependencies' : 'interaction',
            dependencyOutputs: {}, resolvedDependencyIds: [],
        };
        return input.dependencies.length ? { state, next: dependencyWait(input.dependencies) } : requestHuman(state);
    }

    reduce(state: Readonly<FlowHumanState>, event: TaskInputEvent): Decision<FlowHumanState, DagNodeOutcome> {
        if (state.phase === 'dependencies') return this.collect(state, [event]);
        const next = state;
        if (event.type === 'task-exited' && next.resolvedDependencyIds.includes(event.taskId)) {
            return { state: next, next: { type: 'wait', on: { type: 'interaction', id: next.requestId } } };
        }
        if (event.type !== 'interaction-resolved') return fail(next, `Expected interaction, received ${event.type}`);
        return {
            state: next,
            next: { type: 'complete', output: artifactOutcome('response', event.value) },
        };
    }

    reduceExits(state: Readonly<FlowHumanState>, events: readonly Exit[]) {
        if (state.phase === 'dependencies') return this.collect(state, events);
    }

    private collect(state: Readonly<FlowHumanState>, events: readonly TaskInputEvent[]): Decision<FlowHumanState, DagNodeOutcome> {
        const next = copyReceipts(state);
        if (!collectDependency(next.dependencies, next.dependencyOutputs, next.resolvedDependencyIds, events, 'result')) {
            return { state: next, next: dependencyWait(next.dependencies, next.resolvedDependencyIds) };
        }
        return requestHuman({ ...next, phase: 'interaction' });
    }
}

export interface FlowAggregateInput {
    variables?: JsonValue;
    awaitingSchedule?: boolean;
    dependencies: Array<{ taskId: string; nodeId: string; tolerated?: boolean; collectOutput?: boolean }>;
    /** Nodes the scheduler skipped, with the reason the Run result must keep. */
    skipped?: Array<{ nodeId: string; reason: string; iteration: number; cause?: { nodeId?: string; edgeId?: string } }>;
}

interface FlowAggregateState extends FlowAggregateInput {
    outputs: Record<string, JsonValue>;
    failures: Record<string, JsonValue>;
    resolved: string[];
}

export class FlowAggregateProgram implements DurableTaskProgram<FlowAggregateState, FlowAggregateInput, JsonValue> {
    readonly manifest = { kind: 'flow.aggregate', version: '1' };

    init(input: FlowAggregateInput): Decision<FlowAggregateState, JsonValue> {
        const state = aggregateState(input);
        if (input.awaitingSchedule) return { state, next: { type: 'wait', on: { type: 'signal' } } };
        return input.dependencies.length
            ? { state, next: dependencyWait(input.dependencies) }
            : { state, next: { type: 'complete', output: aggregateOutput(state) } };
    }

    reduce(state: Readonly<FlowAggregateState>, event: TaskInputEvent): Decision<FlowAggregateState, JsonValue> {
        const next = aggregateState(state);
        if (next.awaitingSchedule) {
            if (event.type === 'signal' && event.signal.type === 'flow.schedule.failed') {
                return { state: next, next: { type: 'fail', error: { message: String(event.signal.payload) } } };
            }
            if (event.type !== 'signal' || event.signal.type !== 'flow.schedule.completed') {
                return { state: next, next: { type: 'wait', on: { type: 'signal' } } };
            }
            next.dependencies = (event.signal.payload as unknown as FlowAggregateInput).dependencies;
            next.variables = (event.signal.payload as unknown as FlowAggregateInput).variables;
            next.skipped = (event.signal.payload as unknown as FlowAggregateInput).skipped;
            next.awaitingSchedule = false;
        }
        return aggregateReceipts(next, event.type === 'task-exited' ? [event] : []);
    }

    reduceExits(state: Readonly<FlowAggregateState>, events: readonly Exit[]) {
        if (!state.awaitingSchedule) return aggregateReceipts(aggregateState(state), events);
    }
}

function aggregateReceipts(state: FlowAggregateState, events: readonly Exit[]): Decision<FlowAggregateState, JsonValue> {
    const pending = new Map(state.dependencies.map(item => [item.taskId, item]));
    for (const id of state.resolved) pending.delete(id);
    for (const { taskId, exit } of events) {
        const dependency = pending.get(taskId);
        if (!dependency) continue;
        if (exit.status === 'failed' && !dependency.tolerated) {
            const reason = exit.error?.message ?? `${taskId} exited with failed`;
            return { state, next: { type: 'fail', error: { ...exit.error, message: `Flow node ${dependency.nodeId} failed: ${reason}` } } };
        }
        pending.delete(taskId);
        state.resolved.push(taskId);
        if (dependency.collectOutput !== false) state.outputs[dependency.nodeId] = jsonValue(exit.output);
        if (exit.status === 'failed') state.failures[dependency.nodeId] = exit.error?.message ?? exit.status;
    }
    if (pending.size) return { state, next: dependencyWait([...pending.values()]) };
    return { state, next: { type: 'complete', output: aggregateOutput(state) } };
}

/** Skipped nodes are part of the Run result: callers must read why work never ran. */
function aggregateOutput(state: FlowAggregateState): Record<string, JsonValue> {
    const output: Record<string, JsonValue> = { nodes: state.outputs, ...(state.variables ? { variables: state.variables } : {}) };
    if (Object.keys(state.failures).length > 0) output.failures = state.failures;
    if (state.skipped?.length) output.skipped = jsonValue(state.skipped);
    return output;
}

function aggregateState(value: FlowAggregateInput & Partial<FlowAggregateState>): FlowAggregateState {
    // Keep recovery metadata in immutable Task input, not in every reducer commit.
    // Explicit projection also shrinks legacy states without changing their receipts.
    const dependencies = value.dependencies ?? [];
    const outputs = value.outputs ?? {};
    const projected = {
        ...(value.variables !== undefined ? { variables: value.variables } : {}),
        ...(value.awaitingSchedule !== undefined ? { awaitingSchedule: value.awaitingSchedule } : {}),
        ...(value.skipped !== undefined ? { skipped: value.skipped } : {}),
        dependencies, outputs, failures: value.failures ?? {},
        resolved: value.resolved ?? dependencies.filter(item => item.nodeId in outputs).map(item => item.taskId),
    };
    if (!value.resolved) return clone(projected);
    return { ...projected, outputs: { ...outputs }, failures: { ...projected.failures }, resolved: [...value.resolved] };
}

function completeValue(state: FlowValueState, reducers: FlowReducerRegistry): Decision<FlowValueState, DagNodeOutcome> {
    if (state.operation === 'return') return { state, next: { type: 'complete', output: returnOutcome(state.config.returns) } };
    const inputs = { ...state.inputs, ...state.dependencyOutputs };
    if (state.operation === 'loop') return { state, next: { type: 'complete', output: artifactOutcome('result', {
        round: state.iteration ?? 1, maxRounds: state.config.maxRounds, lastRound: (state.iteration ?? 1) >= Number(state.config.maxRounds),
    }) } };
    if (state.operation === 'taskGroup') return { state, next: { type: 'complete', output: artifactOutcome('result', (inputs.input ?? null) as JsonValue) } };
    if (state.operation === 'aggregate' && state.config.reducer) return aggregateValue(state, inputs, reducers);
    if (state.operation === 'route') {
        return { state, next: { type: 'complete', output: routeOutcome(state.config, inputs, state.parameters) } };
    }
    const operation = state.operation === 'transform'
        ? transformOutcome
        : state.operation === 'aggregate' ? aggregateOutcome
        : state.operation === 'reduce' ? reduceOutcome
        : spawnOutcome;
    const output = state.operation === 'spawn'
        ? spawnOutcome(state.config, inputs, state.nodeId)
        : operation(state.config, inputs);
    return { state, next: { type: 'complete', output } };
}

function aggregateValue(state: FlowValueState, inputs: Record<string, JsonValue>, reducers: FlowReducerRegistry): Decision<FlowValueState, DagNodeOutcome> {
    const updates = state.config.updates ?? (inputs.input as { results?: JsonValue } | undefined)?.results ?? {};
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) throw new Error('Aggregate updates must be keyed results');
    const policy: FlowJoinConfig = { failure: 'fail', reducer: String(state.config.reducer),
        projection: state.config.projection as unknown as FlowJoinConfig['projection'] };
    const previous = state.config.previous ?? undefined;
    const summary = reducers.reduce(policy, previous, updates as unknown as Record<string, ResultSlot>);
    return { state, next: { type: 'complete', output: artifactOutcome('result', projectSummary(policy, summary)) } };
}

function requestHuman(state: FlowHumanState): Decision<FlowHumanState, DagNodeOutcome> {
    return {
        state,
        actions: [{
            type: 'request-interaction',
            interaction: {
                id: state.requestId,
                kind: 'input',
                prompt: state.prompt,
                payload: state.schema ?? null,
            },
        }],
        next: { type: 'wait', on: { type: 'interaction', id: state.requestId } },
    };
}

function artifactOutcome(name: string, value: JsonValue): DagNodeOutcome {
    return { outputs: { [name]: { outputName: name, type: 'json', content: value } } };
}

function fail<S>(state: S, message: string): Decision<S, DagNodeOutcome> {
    return { state, next: { type: 'fail', error: { message } } };
}

function clone<T>(value: T): T { return structuredClone(value); }
function jsonValue(value: unknown): JsonValue { return JSON.parse(JSON.stringify(value ?? null)) as JsonValue; }

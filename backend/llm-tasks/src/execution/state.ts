import type { Decision, EffectRequest, TaskInputEvent } from '@nestos/durable-kernel';
import { validateContextCompaction, type ContextCursor, type WorkingNotes } from '@nestos/llm-context';
import { collectDependency, compileDependencies, dependencyWait } from '../durable/dependency-collector';
import { applyDependencyMessages, CAPABILITY_SIGNAL, capabilitySignal } from '../durable/program-helpers';
import type { DurableAgentInput, DurableAgentState as State } from '../durable/types';
import { validateReadPolicy } from '../tools/calls';
import type { ContextStep } from './context';

export type ExitBatch = readonly Extract<TaskInputEvent, { type: 'task-exited' }>[];
const waitCapabilities = () => ({ type: 'wait', on: { type: 'signal', id: CAPABILITY_SIGNAL } } as const);

function initial(input: DurableAgentInput): State {
    const { skillContexts, ...source } = input;
    return { input: source, phase: 'collecting', skillContexts, messages: [], dependencyOutputs: {},
        resolvedDependencyIds: [], usage: {}, exchanges: 0, pendingCalls: [], callIndex: 0, approvedCallKeys: [],
        approvalProtocol: 2, outputValidationAttempts: 0 };
}

export function initialize<O>(input: DurableAgentInput, version: string): Decision<State, O> {
    if (!input.sessionId || !input.roundId || !input.connectionId) throw new Error('Missing LLM task identity');
    if (!input.messages.length) throw new Error('LLM task requires messages');
    validateContextCompaction(input.contextCompaction);
    validateReadPolicy(input.parallelReadTools);
    validateOutputPolicy(input);
    const state = initial(input);
    if (version === '2') state.context = { type: 'ready' };
    return { state, next: waitCapabilities() };
}

function validateOutputPolicy(input: DurableAgentInput) {
    const schema = input.outputValidation?.schema;
    if (schema !== undefined && typeof schema !== 'boolean' && (!schema || typeof schema !== 'object' || Array.isArray(schema))) {
        throw new Error('Output validation schema must be an object or boolean');
    }
    const repairs = input.outputValidation?.retries ?? 0;
    if (!Number.isSafeInteger(repairs) || repairs < 0) throw new Error('Invalid output repair budget');
}

export function collect<O>(state: State, events: TaskInputEvent | ExitBatch, request: (state: State) => Decision<State, O>): Decision<State, O> {
    const { input } = state;
    const bindings = input.dependencyBindings ?? [];
    state.dependencyOutputs = { ...state.dependencyOutputs };
    state.resolvedDependencyIds = state.resolvedDependencyIds.slice();
    if (bindings.length > 64) state.dependencyIndex ??= compileDependencies(bindings);
    const ready = collectDependency(bindings, state.dependencyOutputs, state.resolvedDependencyIds, events, undefined, state.dependencyIndex);
    if ('type' in events) state.capabilities = capabilitySignal(events) ?? state.capabilities;
    if (!state.capabilities) return { state, next: waitCapabilities() };
    if (!ready) {
        // A satisfied all-wait already enqueued every exit. Drain those receipts without re-registering edges.
        if (state.drainingExits && (!('type' in events) || events.type === 'task-exited')) return { state, next: { type: 'continue' } };
        state.drainingExits = true;
        return { state, next: dependencyWait(bindings, state.resolvedDependencyIds) };
    }
    delete state.drainingExits;
    delete state.dependencyIndex;
    state.messages = applyDependencyMessages(input, state.dependencyOutputs);
    state.dependencyOutputs = {};
    state.resolvedDependencyIds = [];
    state.input = { ...input, messages: [], dependencyBindings: undefined };
    return request(state);
}

// Decode pre-refactor checkpoints once. Only the native state is written back.
interface LegacyContext {
    inner: State;
    cursor?: ContextCursor;
    policy?: DurableAgentInput['contextCompaction'];
    notes?: WorkingNotes;
    pending?: EffectRequest;
    preparing?: string;
    completion?: Extract<ContextStep, {type: 'archiving'}>['completion'];
}

function restore(saved: LegacyContext): State {
    const { inner, pending, policy } = saved;
    const state = { ...initial(inner.input), ...inner, input: { ...inner.input, contextCompaction: policy } };
    if (inner.exchanges === undefined && inner.phase === 'llm') state.exchanges = 1;
    if (inner.phase === 'llm') state.modelEffectId = pending?.id ?? (inner.exchanges ? 'llm-exchange-' + inner.exchanges : undefined);
    state.context = restoreContext(saved);
    return state;
}

function restoreContext({ preparing, completion, pending, cursor, notes }: LegacyContext): ContextStep {
    if (!preparing) return { type: 'ready', cursor, notes };
    if (completion) return { type: 'archiving', id: preparing, completion };
    if (pending) return { type: 'preparing', id: preparing, model: pending, started: true };
    throw new Error('Invalid saved context');
}

export function workingCopy(saved: Readonly<State> | LegacyContext): State {
    if ('inner' in saved) return restore(saved);
    if (!saved.messages) return { ...initial(saved.input), ...saved, exchanges: saved.phase === 'llm' ? 1 : 0 };
    return { ...saved };
}

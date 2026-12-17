import type { Decision, EffectRequest, JsonValue, KernelAction, TaskInputEvent } from '@nestos/durable-kernel';
import { contextToolDefinitions, type ContentRef, type ContextCursor, type PreparedContext, type ToolDefinition, type WorkingNotes } from '@nestos/llm-context';
import type { DurableAgentState as State } from '../durable/types';
import { emit, roundEvent } from '../events/lifecycle';
import type { llmEffect } from '../model/exchange';

type Completion = { next: Extract<Decision['next'], {type: 'complete'}>; actions: KernelAction[] };
export type ContextStep =
    | { type: 'ready'; cursor?: ContextCursor; notes?: WorkingNotes; toolOutputs?: Record<string, ContentRef> }
    | { type: 'preparing'; id: string; model: EffectRequest; started?: boolean }
    | { type: 'archiving'; id: string; completion: Completion };

export function contextTools(state: State, tools: ToolDefinition[]) {
    if (!state.context || !state.capabilities?.toolHandleId) return tools;
    const definitions = contextToolDefinitions();
    const builtins = new Set(definitions.map(tool => tool.function!.name));
    const allowed = state.input.allowedToolIds;
    if (allowed) state.input = { ...state.input, allowedToolIds: [...new Set([...allowed, ...builtins])] };
    return [...tools.filter(tool => !builtins.has(tool.function?.name ?? tool.name ?? '')), ...definitions];
}

export function prepare<O>(state: State, model: ReturnType<typeof llmEffect>['effect']): Decision<State, O> {
    if (state.context?.type !== 'ready') throw new Error('Context is not ready');
    const { cursor, notes, toolOutputs } = state.context;
    const { request, ...source } = model.request;
    const { messages, ...parameters } = request;
    const id = 'context-' + model.id;
    state.context = { type: 'preparing', id, model: { ...model, version: '2', request: source } };
    state.messages = [];
    const effect = { ...model, id, kind: 'context.prepare', idempotencyKey: model.idempotencyKey + ':context',
        request: { ...source, messages, request: parameters, ...(cursor && { previous: cursor }),
            ...(toolOutputs && {toolOutputs}), ...(notes && { notes }), ...(state.input.contextCompaction && { policy: state.input.contextCompaction }) } };
    return { state, actions: [{ type: 'effect', effect }], next: { type: 'wait', on: { type: 'effect', id } } };
}

export function complete<O>(state: State, output: O, actions: KernelAction[]): Decision<State, O> {
    const cursor = state.context?.type === 'ready' && state.context.cursor;
    const next = { type: 'complete' as const, output };
    if (!cursor) return { state, actions, next };
    const id = 'context-final-' + cursor.revision;
    const handleId = state.capabilities!.llmHandleId;
    const request = { resourceHandleId: handleId, connectionId: state.input.connectionId,
        connectionSnapshot: state.input.connectionSnapshot, previous: cursor, messages: state.messages, request: {}, archiveOnly: true };
    state.context = { type: 'archiving', id, completion: { next, actions: [] } };
    state.messages = [];
    actions.push({ type: 'effect', effect: { id, kind: 'context.prepare', version: '1', request,
        idempotencyKey: id, grants: [{ handleId, right: 'execute' }] } });
    return { state, actions, next: { type: 'wait', on: { type: 'effect', id } } };
}

export function acceptContext<O>(state: State, event: TaskInputEvent): Decision<State, O> | undefined {
    const step = state.context;
    if (!step || step.type === 'ready') return;
    if (event.type === 'effect-failed' && event.effectId === step.id) return { state, next: { type: 'fail', error: event.error } };
    if (event.type !== 'effect-completed' || event.effectId !== step.id) throw new Error('Unexpected context result');
    const { writes, cursor, explanation } = event.result as PreparedContext;
    const actions: KernelAction[] = writes.map(write => ({ type: 'set-shared', key: write.key,
        value: write.value as JsonValue, expectedVersion: write.expectedVersion }));
    state.context = { type: 'ready', cursor };
    if (step.type === 'archiving') return { state, actions: [...actions, ...step.completion.actions],
        next: step.completion.next as Decision<State, O>['next'] };
    const effect = { ...step.model, version: '2', request: { ...step.model.request as object, cursor } };
    if (!step.started) actions.push(emit(roundEvent('round:start', state.input, state.exchanges)));
    actions.push({ type: 'effect', effect }, { type: 'emit', eventType: 'context.prepared', payload: explanation });
    return { state, actions, next: { type: 'wait', on: { type: 'effect', id: effect.id } } };
}

export function checkpoint(state: State, event: TaskInputEvent) {
    if (state.phase !== 'tool' || state.context?.type !== 'ready' || event.type !== 'effect-completed') return;
    const call = state.pendingCalls[state.callIndex];
    if ((call?.function?.name ?? call?.name) !== 'context_checkpoint' || event.effectId !== `tool-${state.exchanges}-${call.id}`) return;
    const result = event.result as { success?: boolean; checkpoint?: WorkingNotes };
    if (result.success && result.checkpoint) state.context = { ...state.context, notes: result.checkpoint };
}

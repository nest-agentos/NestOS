import type { Decision, KernelAction, TaskInputEvent } from '@nestos/durable-kernel';
import type { ChatCompletionResponse } from '@nestos/driver-llm/contracts';
import { compactMessages, type ChatMessage, type ToolDefinition } from '@nestos/llm-context';
import { DEFAULT_AGENT_MAX_EXCHANGES } from '../contracts';
import type { DurableAgentState as State } from '../durable/types';
import { emit, roundEvent, responseEvents } from '../events/lifecycle';
import { addUsage, assistantMessage, llmEffect, response } from '../model/exchange';
import { prepare } from './context';

export function requestModel<O>(state: State, tools?: ToolDefinition[], chat = false): Decision<State, O> {
    const limit = state.input.maxExchanges ?? DEFAULT_AGENT_MAX_EXCHANGES;
    if (state.exchanges >= limit) return { state, next: { type: 'fail', error: {
        message: `Agent exchange budget exhausted (${state.exchanges}/${limit}); increase maxExchanges for tool follow-ups or output repair`,
        code: 'BUDGET_EXHAUSTED' } } };
    state.exchanges++;
    const before = state.messages.length;
    if (!state.context) state.messages = compactMessages(state.messages, state.input.contextCompaction);
    const id = chat && state.exchanges === 1 ? undefined : 'llm-exchange-' + state.exchanges;
    const action = llmEffect(state.input, withSkills(state), state.capabilities!.llmHandleId, tools, id);
    if (!state.context && before > state.messages.length)
        Object.assign(action.effect.request, {removedMessages: before - state.messages.length});
    state.modelEffectId = action.effect.id;
    state.phase = 'llm';
    if (state.context) return prepare(state, action.effect);
    return { state, actions: [emit(roundEvent('round:start', state.input, state.exchanges)), action],
        next: { type: 'wait', on: { type: 'effect', id: action.effect.id } } };
}

function withSkills(state: State): ChatMessage[] {
    if (!state.skillContexts?.length) return state.messages;
    const messages: ChatMessage[] = [];
    for (const skill of state.skillContexts) {
        if (!skill.compactInstructions.trim()) continue;
        messages.push({ role: 'system', content: `Skill ${skill.skillId} — critical rules:\n${skill.compactInstructions}`,
            tags: ['context-skill-policy'] });
    }
    return messages.concat(state.messages);
}

export type ModelReply = { value: ChatCompletionResponse; message: ChatMessage; actions: KernelAction[] };

export function receive<O>(state: State, event: TaskInputEvent, handle: (reply: ModelReply) => Decision<State, O>): Decision<State, O> {
    if ((event.type !== 'effect-failed' && event.type !== 'effect-completed') ||
        (state.modelEffectId && event.effectId !== state.modelEffectId)) {
        return { state, next: { type: 'fail', error: { message: 'Unexpected model response', code: 'MODEL_EFFECT_MISMATCH' } } };
    }
    const actions = responseEvents(state.input, state.exchanges);
    if (event.type === 'effect-failed') return { state, actions, next: { type: 'fail', error: event.error } };
    const value = response(event);
    if (!value) return { state, actions, next: { type: 'fail', error: {
        code: 'MODEL_RESPONSE_INVALID', message: 'LLM Effect returned an invalid response' } } };
    const message = assistantMessage(value);
    state.messages = [...state.messages, message];
    state.usage = state.exchanges === 1 ? value.usage ?? {} : addUsage(state.usage, value.usage);
    return handle({ value, message, actions });
}

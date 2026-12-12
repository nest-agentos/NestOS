import type { AgentEvent } from '../contracts';
import type { JsonValue, KernelAction } from '@nestos/durable-kernel';
import type { DurableProgramInput } from '../durable/types';

export function responseEvents(
    input: Pick<DurableProgramInput, 'sessionId' | 'roundId'>,
    round = 1,
): KernelAction[] {
    // Streaming content is emitted by the llm.chat effect itself during execution
    // (LlmChatEffectAdapter → context.emit → agent.event). Emitting the full content
    // here would double-render it in the UI, so only round:end is emitted.
    return [emit(roundEvent('round:end', input, round))];
}

export function emit(event: AgentEvent): KernelAction {
    const terminal = event.type === 'round:end' || event.type === 'tool:error' || event.type === 'tool:success';
    return { type: 'emit', eventType: 'agent.event', payload: event as unknown as JsonValue,
        ...(terminal ? { onFailure: true } : {}) };
}

export function roundEvent(
    type: 'round:start' | 'round:end',
    input: Pick<DurableProgramInput, 'sessionId' | 'roundId'>,
    round = 1,
): AgentEvent {
    return { type, roundId: input.roundId, sessionId: input.sessionId, round };
}

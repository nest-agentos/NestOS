import type { Decision, KernelAction } from '@nestos/durable-kernel';
import { DEFAULT_AGENT_MAX_EXCHANGES } from '../contracts';
import type { DurableAgentState as State, DurableAgentOutput } from '../durable/types';
import type { ModelReply } from '../execution/model';
import { outputSchema, checkContent } from './schema';

export function validateOutput<O>(state: State, reply: ModelReply, request: (state: State) => Decision<State, O>): Decision<State, O> | Pick<DurableAgentOutput, 'outputs'> {
    const { issue, ...parsed } = checkContent(state.input, reply.message.content);
    if (!issue) return parsed;
    const { actions, value } = reply;
    actions.push(outputValidationDiagnostic(state, value, issue));
    const policy = state.input.outputValidation;
    if (policy?.onInvalid === 'continue') return parsed;
    const retries = policy?.retries ?? (policy?.onInvalid === 'repair' ? 3 : 0);
    if (policy?.onInvalid === 'repair' && state.outputValidationAttempts < retries) {
        const limit = state.input.maxExchanges ?? DEFAULT_AGENT_MAX_EXCHANGES;
        if (state.exchanges >= limit) return { state, actions, next: { type: 'fail', error: {
            code: 'BUDGET_EXHAUSTED', message: `Invalid structured output: ${issue}; output repair requires another LLM exchange, but maxExchanges=${limit} is exhausted (${state.exchanges}/${limit})`,
        } } };
        state.outputValidationAttempts++;
        state.messages.push({ role: 'user', content: outputRepairPrompt(state, issue) });
        const decision = request(state);
        return { ...decision, actions: actions.concat(decision.actions ?? []) };
    }
    const message = `Invalid structured output: ${issue}; output repair attempts exhausted (${state.outputValidationAttempts}/${retries}); exchanges=${state.exchanges}`;
    return { state, actions, next: { type: 'fail', error: { message, code: 'INVALID_OUTPUT' } } };
}

function outputRepairPrompt(state: State, issue: string): string {
    const schema = JSON.stringify(outputSchema(state.input));
    return `The previous response did not satisfy the required output contract: ${issue}.
Return only a complete valid JSON result, without Markdown fences or explanations.
Escape newlines, quotes and backslashes inside JSON strings. Do not truncate the result.
${schema ? `Return data matching this schema, not the schema itself: ${schema}` : 'Return a JSON object.'}`;
}

function outputValidationDiagnostic(state: State, value: ModelReply['value'], issue: string): KernelAction {
    const content = value.choices[0]?.message.content;
    const text = typeof content === 'string' ? content : '';
    return { type: 'emit', onFailure: true, eventType: 'llm.output.invalid', payload: {
        sessionId: state.input.sessionId, roundId: state.input.roundId, connectionId: state.input.connectionId,
        effectId: state.modelEffectId ?? `llm-exchange-${state.exchanges}`, model: value.model ?? state.input.model ?? null,
        responseId: value.id ?? null, finishReason: value.choices[0]?.finish_reason ?? null,
        usage: value.usage ?? {}, issue, category: issue.startsWith('response is not valid JSON') ? 'invalid-json' : 'output-contract',
        contentLength: text.length, contentBytes: new TextEncoder().encode(text).length,
        repairAttempts: state.outputValidationAttempts, policy: diagnosticPolicy(state.input),
        maxExchanges: state.input.maxExchanges ?? DEFAULT_AGENT_MAX_EXCHANGES,
    } };
}

function diagnosticPolicy(input: State['input']) {
    return { onInvalid: input.outputValidation?.onInvalid ?? 'fail', retries: input.outputValidation?.retries ?? null,
        hasSchema: outputSchema(input) !== undefined };
}

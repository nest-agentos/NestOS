import type { ChatCompletionResponse, TokenUsage } from '@nestos/driver-llm/contracts';
import type { ChatMessage, ToolCall } from '@nestos/llm-context';
import { DEFAULT_EFFECT_TIMEOUT_MS, resolveLlmRetryPolicy } from '../contracts';
import type { TaskInputEvent } from '@nestos/durable-kernel';
import type { DurableProgramInput } from '../durable/types';

export function llmEffect(
    input: DurableProgramInput,
    messages: ChatMessage[],
    handleId: string,
    tools?: import('@nestos/llm-context').ToolDefinition[],
    effectId?: string,
) {
    const { retries, backoffMs } = resolveLlmRetryPolicy(input.llmRetry);
    const request = modelRequest(input, messages, tools);
    return {
        type: 'effect' as const,
        effect: {
            id: effectId ?? `llm-${messages.length}`,
            kind: 'llm.chat',
            version: '1',
            request: { resourceHandleId: handleId, connectionId: input.connectionId, connectionSnapshot: input.connectionSnapshot, request },
            idempotencyKey: effectId ? `${input.roundId}:${effectId}` : `${input.roundId}:llm:${messages.length}`,
            timeoutMs: input.timeoutMs ?? DEFAULT_EFFECT_TIMEOUT_MS,
            retry: { maxAttempts: retries + 1, backoffMs },
            grants: [{ handleId, right: 'execute' as const }],
        },
    };
}

function modelRequest(input: DurableProgramInput, messages: ChatMessage[], tools?: import('@nestos/llm-context').ToolDefinition[]) {
    return { messages, ...compact({
        _maxAttempts: 1,
        model: input.model,
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        thinking: input.thinking,
        reasoningEffort: input.reasoningEffort,
        webSearch: input.webSearch,
        responseFormat: input.responseFormat,
        tools,
        toolChoice: tools?.length ? 'auto' : 'none',
        // stream !== false → LLM adapter streams. false opts into non-streaming.
        stream: input.stream,
    }) };
}

export function response(event: TaskInputEvent): ChatCompletionResponse | undefined {
    if (event.type !== 'effect-completed') return;
    const value = event.result as ChatCompletionResponse;
    const message = value?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') return;
    if (message.tool_calls != null && !Array.isArray(message.tool_calls)) return;
    return value;
}

export function assistantMessage(value: ChatCompletionResponse): ChatMessage {
    const message = value.choices[0].message;
    return { ...message, content: message.content ?? '' };
}

export function toolCalls(value: ChatCompletionResponse): ToolCall[] {
    return value.choices[0].message.tool_calls ?? [];
}

export function addUsage(left: TokenUsage, right: TokenUsage = {}): TokenUsage {
    return {
        prompt_tokens: number(left.prompt_tokens) + number(right.prompt_tokens),
        completion_tokens: number(left.completion_tokens) + number(right.completion_tokens),
        total_tokens: number(left.total_tokens) + number(right.total_tokens),
    };
}

function compact<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function number(value: unknown): number { return typeof value === 'number' ? value : 0; }

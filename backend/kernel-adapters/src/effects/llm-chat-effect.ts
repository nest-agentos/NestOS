import {bindModelRequest} from '../llm-management/device/global-model-access';
import {materializeAssetMessages} from './asset-messages';
import { assertModelConnection, type ModelConnectionSnapshot } from '../llm-management/contracts/model-requirements';
import { assertEffectGrant } from '@nestos/durable-kernel';
import type { LLMLogSink } from '@nestos/driver-llm/contracts';
import { resolveModelProtocol } from '@nestos/driver-llm/contracts';
import { silentAdapterLog } from '../ports/diagnostics';
import type { LlmCommunicationEvent } from '@nestos/driver-llm/contracts';
import type { AssistantMessage, ChatCompletionChunk, ChatCompletionParams, ChatCompletionResponse, Citation, FinishReason, TokenUsage } from '@nestos/driver-llm/contracts';
import { measureContextUsage, type ContextUsage, type ToolCall, type WindowExplanation } from '@nestos/llm-context';
import type { ILLMService } from '@nestos/driver-llm/contracts';
import type { EffectAdapter, EffectExecutionContext, EffectReconcileResult } from '@nestos/durable-kernel';
import { resolveCapability, type CapabilitySource } from '../ports/capabilities';
import { InFlightEffects } from './in-flight';
import { StreamCheckpoints, type StreamEmitter } from './stream-checkpoints';
import type { KernelAdapterDiagnostics } from '../ports/diagnostics';


export interface LlmChatEffectRequest {
    connectionSnapshot?: ModelConnectionSnapshot;
    resourceHandleId: string;
    connectionId: string;
    request: Omit<ChatCompletionParams, 'signal'>;
    removedMessages?: number;
    window?: WindowExplanation;
    recovery?: 'retry' | 'indeterminate';
}

function toolMetrics({messages, tools}: LlmChatEffectRequest['request'], usage: ContextUsage) {
    const results = messages.filter(message => message.role === 'tool');
    return {
        toolCount: tools?.length ?? 0,
        toolSchemaBytes: tools?.length ? usage.toolDefinitions + '{"tools":}'.length : 0,
        toolResultCount: results.length,
        toolResultBytes: results.length ? usage.toolResults + results.length - 1 + '{"messages":[]}'.length : 0,
    };
}

async function emitRequest(source: LlmChatEffectRequest, assembled: ChatCompletionParams,
    context: EffectExecutionContext, emit: StreamEmitter) {
    const {model, stream, messages} = assembled;
    const {removedMessages = source.removedMessages ?? 0, externalizedToolOutputs, remainingTokens, estimated} = source.window ?? {};
    const contextUsage = {...measureContextUsage(assembled), removedMessages,
        ...(externalizedToolOutputs !== undefined && {externalizedToolOutputs}),
        ...(remainingTokens !== undefined && {remainingTokens, estimated})};
    const request = {summary: true as const, model, stream: stream !== false, messageCount: messages.length,
        ...toolMetrics(assembled, contextUsage), contextUsage};
    const payload = {type: 'llm:request' as const, effectId: context.effectId, connectionId: source.connectionId, request};
    const exchange = Number(/^llm-exchange-(\d+)$/.exec(context.effectId)?.[1] ?? 1);
    const usage = {type: 'context.usage', payload: {exchange, effectId: context.effectId, ...contextUsage}};
    if (context.emitBatch) await context.emitBatch([{type: 'agent.event', payload}, usage]);
    else {
        await emit(payload);
        await context.emit?.(usage);
    }
}

export class LlmChatEffectAdapter implements EffectAdapter<LlmChatEffectRequest, ChatCompletionResponse> {
    readonly kind = 'llm.chat';
    readonly version = '1';
    /** In-flight executions by Effect id, so `cancel` can confirm the request settled. */
    private readonly inFlight = new InFlightEffects();

    constructor(private readonly service: CapabilitySource<ILLMService>, private readonly log: LLMLogSink = silentAdapterLog,
        private readonly authorize?: KernelAdapterDiagnostics['authorizeLlm'],
        private readonly readAsset?: import('@nestos/tools/contracts').TaskAssetReader) {}

    async execute(
        request: LlmChatEffectRequest,
        context: EffectExecutionContext,
    ): Promise<ChatCompletionResponse> {
        return this.inFlight.track(context, this.run(request, context));
    }

    /**
     * The Kernel aborts the Effect signal before calling `cancel`, and every provider
     * passes that signal into `fetch`. Waiting for the recorded execution turns
     * cancellation into a confirmation instead of an assumption.
     */
    async cancel(_request: LlmChatEffectRequest, context: EffectExecutionContext): Promise<void> {
        await this.inFlight.confirmStopped(context);
    }

    private async run(
        request: LlmChatEffectRequest,
        context: EffectExecutionContext,
    ): Promise<ChatCompletionResponse> {
        assertEffectGrant(context, request.resourceHandleId, 'llm');
        if (!request.connectionId.trim()) throw new Error('LLM connection id is required');
        const service = await resolveCapability(this.service, context);
        const controller = new AbortController();
        const abort = () => controller.abort(context.abortSignal.reason);
        if (context.abortSignal.aborted) abort();
        context.abortSignal.addEventListener('abort', abort, { once: true });
        const emit = makeEmitter(context, controller);
        try {
            await this.authorize?.(request, context);
            await assertFrozenConnection(service, request);
            const assembled = await materializeAssetMessages(request.request, context, this.readAsset);
            await emitRequest(request, assembled, context, emit);
            await this.authorize?.(request, context);
            await assertFrozenConnection(service, request);
            context.abortSignal.throwIfAborted();
            const params = bindModelRequest({...assembled, signal: controller.signal}, context.taskId, context.effectId, context.sessionId);
            const response = request.request.stream === false
                ? await completeChat(service, request.connectionId, params, emit)
                : await streamChat(service, request.connectionId, params, emit);
            this.log.debug('LLM response assembled', {
                sessionId: context.sessionId, taskId: context.taskId, effectId: context.effectId,
                connectionId: request.connectionId, responseId: response.id, model: response.model,
                stream: request.request.stream !== false, responseFormat: request.request.responseFormat?.type,
                finishReason: response.choices[0]?.finish_reason,
                contentLength: response.choices[0]?.message.content?.length ?? 0, usage: response.usage,
            });
            await chargeUsage(context, request.resourceHandleId, response.usage);
            return response;
        } finally { context.abortSignal.removeEventListener('abort', abort); }
    }

    shouldRetry(error: unknown, context: EffectExecutionContext): boolean {
        if (context.abortSignal.aborted) return false;
        const failure = error as { name?: string; code?: string; retryable?: boolean; status?: number; message?: string };
        if (failure?.name === 'AbortError' || /\b(?:stale|lease|grant|permission|unauthorized|forbidden)\b|connection id/i.test(failure?.message ?? '')) return false;
        if (typeof failure?.retryable === 'boolean') return failure.retryable;
        if (typeof failure?.status === 'number') return failure.status === 408 || failure.status === 429 || failure.status >= 500;
        return /network|fetch failed|timeout|timed out|connection reset|ECONNRESET|ETIMEDOUT|rate limit|overload/i.test(failure?.message ?? '');
    }

    async reconcile(request: LlmChatEffectRequest): Promise<EffectReconcileResult<ChatCompletionResponse>> {
        if (request.recovery === 'retry') return { status: 'retry' };
        return {
            status: 'indeterminate',
            error: { message: 'LLM request outcome cannot be reconciled after worker loss', code: 'LLM_INDETERMINATE' },
        };
    }
}

export async function assertFrozenConnection(service: ILLMService, request: LlmChatEffectRequest): Promise<void> {
    const saved = request.connectionSnapshot;
    if (!saved) return;
    const connection = await service.getConnection(request.connectionId);
    if (!connection || connection.providerId !== saved.providerId
        || request.request.model !== saved.modelId) throw new Error('Model connection changed after admission');
    const provider = await service.getProvider(connection.providerId);
    if (resolveModelProtocol(connection, provider, saved.modelId) !== saved.protocol)
        throw new Error('Model connection changed after admission');
    assertModelConnection(connection, provider, saved.modelId, saved.requirements);
}

// ─── Streaming helpers ─────────────────────────────────────────────────────────

function makeEmitter(context: EffectExecutionContext, controller: AbortController): StreamEmitter {
    return async event => {
        const events = (Array.isArray(event) ? event : [event]).map(payload => ({type: 'agent.event', payload}));
        try {
            if (context.emitBatch && (events.length > 1 || !context.emit)) await context.emitBatch(events);
            else for (const item of events) await context.emit?.(item);
        } catch (error) { controller.abort(error); throw error; }
    };
}

/** 非流式（stream=false）：一次性把完整 thinking/content 写入事件日志，渲染统一归 effect 层。 */
async function completeChat(
    service: ILLMService,
    connectionId: string,
    params: ChatCompletionParams,
    emit: (event: LlmCommunicationEvent) => Promise<void>,
): Promise<ChatCompletionResponse> {
    const response = await service.chat(connectionId, params);
    await emitFinalContent(emit, response);
    return response;
}

/** 按 token 用量扣减 resource 预算；超出时由 kernel 抛错使 effect 失败。 */
async function chargeUsage(
    context: EffectExecutionContext,
    handleId: string,
    usage: TokenUsage | undefined,
): Promise<void> {
    const tokens = usage?.total_tokens
        ?? ((usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0));
    if (typeof tokens !== 'number' || tokens <= 0) return;
    await context.chargeBudget?.(handleId, 'tokens', tokens);
}

async function emitFinalContent(
    emit: (event: LlmCommunicationEvent) => Promise<void>,
    response: ChatCompletionResponse,
): Promise<void> {
    const message = response.choices[0]?.message;
    if (message?.thinking) await emit({ type: 'stream:thinking', delta: message.thinking });
    if (message?.content) await emit({ type: 'stream:content', delta: message.content });
    if (response.citations?.length) await emit({ type: 'citations', citations: response.citations });
}

async function streamChat(
    service: ILLMService,
    connectionId: string,
    params: ChatCompletionParams,
    emit: StreamEmitter,
): Promise<ChatCompletionResponse> {
    const batcher = new StreamCheckpoints(emit);
    const aggregator = new ResponseAggregator();
    try {
        for await (const chunk of service.chatStream(connectionId, params)) {
            const delta = chunk.choices?.[0]?.delta;
            if (delta?.thinking) {
                aggregator.appendThinking(delta.thinking);
                await batcher.push('stream:thinking', delta.thinking);
            }
            if (delta?.content) {
                aggregator.appendContent(delta.content);
                await batcher.push('stream:content', delta.content);
            }
            if (delta?.tool_calls) aggregator.appendToolCalls(delta.tool_calls);
            aggregator.observe(chunk);
        }
        await batcher.flush();
        const response = aggregator.build();
        if (response.citations?.length) await emit({ type: 'citations', citations: response.citations });
        return response;
    } catch (error) {
        // Flush partial output so the UI shows what was generated before abort/failure.
        await batcher.flush();
        throw error;
    }
}

class ResponseAggregator {
    private content = '';
    private thinking = '';
    private citations?: Citation[];
    private readonly toolCallByIndex = new Map<number, ToolCall>();
    private usage?: TokenUsage;
    private finishFromUsage: FinishReason = null;
    private lastFinishReason: FinishReason = null;
    private id?: string;
    private model?: string;

    appendContent(delta: string): void { this.content += delta; }
    appendThinking(delta: string): void { this.thinking += delta; }

    appendToolCalls(calls: ChatCompletionChunk['choices'][number]['delta']['tool_calls']): void {
        for (const call of calls ?? []) {
            const index = call.index ?? 0;
            let entry = this.toolCallByIndex.get(index);
            if (!entry) {
                entry = { id: call.id ?? '', type: (call.type as ToolCall['type']) ?? 'function', function: { name: '', arguments: '' } };
                this.toolCallByIndex.set(index, entry);
            }
            if (call.id) entry.id = call.id;
            const fn = entry.function ?? { name: '', arguments: '' };
            if (call.function?.name) fn.name += call.function.name;
            if (call.function?.arguments) fn.arguments += call.function.arguments;
            entry.function = fn;
        }
    }

    observe(chunk: ChatCompletionChunk): void {
        if (!this.id && chunk.id) this.id = chunk.id;
        if (!this.model && chunk.model) this.model = chunk.model;
        if (chunk.usage) this.usage = chunk.usage;
        if (chunk.citations?.length) this.citations = chunk.citations;
        const reason = chunk.choices?.[0]?.finish_reason;
        if (!reason) return;
        // Anthropic: message_delta carries the real finish_reason + usage; message_stop
        // appends a synthetic 'stop' that would mask 'tool_use'. Trust the usage chunk.
        if (chunk.usage) this.finishFromUsage = reason;
        this.lastFinishReason = reason;
    }

    build(): ChatCompletionResponse {
        const toolCalls = this.toolCallByIndex.size
            ? Array.from(this.toolCallByIndex.values())
            : undefined;
        const message: AssistantMessage = {
            role: 'assistant',
            content: this.content || '',
            ...(this.thinking ? { thinking: this.thinking } : {}),
            ...(toolCalls ? { tool_calls: toolCalls } : {}),
        };
        return {
            ...(this.id ? { id: this.id } : {}),
            ...(this.model ? { model: this.model } : {}),
            choices: [{
                index: 0,
                message,
                finish_reason: this.finishFromUsage ?? this.lastFinishReason,
            }],
            ...(this.usage ? { usage: this.usage } : {}),
            ...(this.citations?.length ? { citations: this.citations } : {}),
        };
    }
}

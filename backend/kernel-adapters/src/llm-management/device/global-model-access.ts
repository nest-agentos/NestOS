import {FSError} from '@nestos/vfs-core';
import {mergeTokenUsage, meterUsage} from '@nestos/driver-llm';
import type {ApiProtocol, ChatCompletionChunk, ChatCompletionParams, TokenUsage} from '@nestos/driver-llm/contracts';
import {randomUUID} from '../../utils/random';
import {priceMeteredTokensMicros} from '../contracts/usage-pricing';

export interface GlobalModelRequest {
    connectionId: string;
    model: string;
    requestId: string;
    operation: 'chat' | 'media';
    providerId?: string;
    estimate?: (rates?: GlobalModelRates) => number | {tokens: number; usdMicros?: number};
}
export interface GlobalModelTicket {
    settle(actual: number, usdMicros?: number): Promise<void>;
    unknown(): Promise<void>;
    release(): Promise<void>;
}
export interface GlobalModelAccess {
    recordUsage?(requestId: string, tokens: number, usdMicros?: number, detail?: {sessionId: string; providerId: string; modelId: string}): void;
    canUse(connectionId: string): boolean;
    subscribe(listener: () => void): () => void;
    admit(request: GlobalModelRequest): Promise<GlobalModelTicket | undefined>;
}

export type GlobalModelRates = readonly [number, number, number, number];

export interface ModelReceipt {
    requestId: string;
    sessionId?: string;
    model: string;
    usage: TokenUsage;
    quote?: ActiveQuote;
}
interface ModelMetering {
    record?(receipt: ModelReceipt): Promise<void>;
    providerId: string;
    protocol(model: string): ApiProtocol | undefined;
}
interface ActiveQuote {
    protocol: ApiProtocol;
    rates: GlobalModelRates;
}

const identities = new WeakMap<object, {requestId: string; sessionId?: string}>();
/** Only the trusted Effect adapter can associate request objects with a durable logical operation. */
export function bindModelRequest<T extends object>(request: T, taskId: string, effectId: string, sessionId?: string): T {
    identities.set(request, {requestId: JSON.stringify([taskId, effectId]), sessionId});
    return request;
}

export async function guardedCompletion<T extends {usage?: TokenUsage}>(access: GlobalModelAccess | undefined, connectionId: string,
    model: string, params: ChatCompletionParams, run: (effective: ChatCompletionParams) => Promise<T>, acceptsTokenLimit = true, metering?: ModelMetering): Promise<T> {
    const {ticket, effective, quote, identity} = await reserve(access, connectionId, model, params, params.signal, acceptsTokenLimit, metering);
    let result: T;
    try {
        result = await run(effective);
        if (ticket) await settle(ticket, result.usage, quote);
    } catch (error) {await ticket?.unknown(); throw error;}
    if (result.usage) await metering?.record?.({...identity, usage: result.usage, quote});
    return result;
}

export async function guardedStream(access: GlobalModelAccess | undefined, connectionId: string, model: string, params: ChatCompletionParams,
    run: (effective: ChatCompletionParams) => Promise<AsyncGenerator<ChatCompletionChunk>>, signal = params.signal, acceptsTokenLimit = true, metering?: ModelMetering) {
    if (!access && !metering?.record) return run(params);
    // Start admission during iteration, so an unconsumed stream has no reservation to recover.
    return meteredStream(access, connectionId, model, params, run, signal, acceptsTokenLimit, metering);
}

async function* meteredStream(access: GlobalModelAccess | undefined, connectionId: string, model: string, params: ChatCompletionParams,
    run: (effective: ChatCompletionParams) => Promise<AsyncGenerator<ChatCompletionChunk>>, signal: AbortSignal | undefined, acceptsTokenLimit: boolean, metering?: ModelMetering) {
    const {ticket, effective, quote, identity} = await reserve(access, connectionId, model, params, signal, acceptsTokenLimit, metering);
    let usage: TokenUsage | undefined, completed = false, finished = false, finalUsage = false;
    try {
        for await (const chunk of await run(effective)) {
            finished ||= chunk.choices.some(choice => Boolean(choice.finish_reason));
            if (chunk.usage) {
                usage = mergeTokenUsage(usage, chunk.usage);
                finalUsage ||= finished;
            }
            yield chunk;
        }
        completed = true;
    } finally {
        const complete = completed && finalUsage;
        if (ticket) await (complete ? settle(ticket, usage, quote) : ticket.unknown());
        if (complete && usage) await metering?.record?.({...identity, usage, quote});
    }
}

async function reserve(access: GlobalModelAccess | undefined, connectionId: string, model: string, params: ChatCompletionParams, signal: AbortSignal | undefined, acceptsTokenLimit: boolean, metering?: ModelMetering) {
    const identity = {...(identities.get(params) ?? {requestId: randomUUID()}), model: params.model ?? model};
    if (!access) return {identity, effective: params};
    const maxTokens = params.maxTokens ?? 4096;
    const {requestId, model: modelId} = identity;
    signal?.throwIfAborted();
    let quote: ActiveQuote | undefined;
    const estimate = (rates?: GlobalModelRates) => {
        const tokens = tokenReservation(params, maxTokens);
        const protocol = rates && metering?.protocol(modelId);
        if (rates && protocol) quote = {protocol, rates};
        return {tokens, usdMicros: quote && toMicros(tokens * Math.max(...quote.rates))};
    };
    const ticket = await access.admit({connectionId, model: modelId, requestId, operation: 'chat', providerId: metering?.providerId,
        estimate: acceptsTokenLimit ? estimate : undefined});
    if (signal?.aborted) {await ticket?.release(); signal.throwIfAborted();}
    return {identity, ticket, quote, effective: ticket ? {...params, maxTokens, _maxAttempts: 1} : params};
}

export async function authorizeMedia(access: GlobalModelAccess | undefined, connectionId: string, model: string) {
    await access?.admit({connectionId, model, requestId: randomUUID(), operation: 'media'});
}

function tokenReservation(params: ChatCompletionParams, maximum: number): number {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || (params.n !== undefined && params.n !== 1)
        || params.webSearch || params.retrieval || params.codeExecution || params.audioInput || params.audioOutput
        || params.messages.some(message => message.attachments?.length || Array.isArray(message.content)
            && message.content.some(part => part.type !== 'text')))
        throw new FSError('ECAPABILITY', 'The platform token budget cannot meter this model operation');
    const prompt = new TextEncoder().encode(JSON.stringify([params.messages, params.tools, params.responseFormat, params.prediction])).length;
    const reservation = prompt + 32 * params.messages.length + 256 + maximum;
    if (!Number.isSafeInteger(reservation)) throw new FSError('EINVAL', 'Invalid model token reservation');
    return reservation;
}

function settle(ticket: GlobalModelTicket, usage?: TokenUsage, quote?: ActiveQuote): Promise<void> {
    const tokens = usage?.total_tokens ?? (usage?.prompt_tokens !== undefined && usage.completion_tokens !== undefined
        ? usage.prompt_tokens + usage.completion_tokens : undefined);
    return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0 ? ticket.settle(tokens, quote && usageCostMicros(usage, quote)) : ticket.unknown();
}

export function usageCostMicros(usage: TokenUsage | undefined, quote: ActiveQuote): number | undefined {
    const metered = validatedUsage(usage, quote.protocol);
    if (metered) return toMicros(priceMeteredTokensMicros(metered, quote.rates));
}

export function validatedUsage(usage: TokenUsage | undefined, protocol: ApiProtocol) {
    if (!usage || !validCounter(usage.prompt_tokens) || !validCounter(usage.completion_tokens)) return;
    if (![usage.cached_tokens, usage.details?.cache_creation_input_tokens, usage.thinking_tokens, usage.details?.reasoning_tokens]
        .every(value => value === undefined || validCounter(value))) return;
    const metered = meterUsage(usage, protocol)!;
    if (metered.cacheReadTokens + metered.cacheWriteTokens > usage.prompt_tokens) return;
    return metered;
}

function toMicros(value: number): number | undefined {
    const rounded = Math.ceil(value);
    return validCounter(rounded) ? rounded : undefined;
}

function validCounter(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

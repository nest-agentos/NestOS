import {FSError} from '@nestos/vfs-core';
import type {ChatCompletionChunk, ChatCompletionParams, TokenUsage} from '@nestos/driver-llm/contracts';
import {randomUUID} from '../../utils/random';

export interface GlobalModelRequest {
    connectionId: string;
    model: string;
    requestId: string;
    operation: 'chat' | 'media';
    estimate?: () => number;
}
export interface GlobalModelTicket {
    settle(actual: number): Promise<void>;
    unknown(): Promise<void>;
    release(): Promise<void>;
}
export interface GlobalModelAccess {
    canUse(connectionId: string): boolean;
    subscribe(listener: () => void): () => void;
    admit(request: GlobalModelRequest): Promise<GlobalModelTicket | undefined>;
}

const identities = new WeakMap<object, string>();
/** Only the trusted Effect adapter can associate request objects with a durable logical operation. */
export function bindModelRequest<T extends object>(request: T, taskId: string, effectId: string): T {
    identities.set(request, JSON.stringify([taskId, effectId]));
    return request;
}

export async function guardedCompletion<T extends {usage?: TokenUsage}>(access: GlobalModelAccess | undefined, connectionId: string,
    model: string, params: ChatCompletionParams, run: (effective: ChatCompletionParams) => Promise<T>, acceptsTokenLimit = true): Promise<T> {
    const {ticket, effective} = await reserve(access, connectionId, model, params, params.signal, acceptsTokenLimit);
    if (!ticket) return run(effective);
    try {
        const result = await run(effective);
        await settle(ticket, result.usage);
        return result;
    } catch (error) {await ticket.unknown(); throw error;}
}

export async function guardedStream(access: GlobalModelAccess | undefined, connectionId: string, model: string, params: ChatCompletionParams,
    run: (effective: ChatCompletionParams) => Promise<AsyncGenerator<ChatCompletionChunk>>, signal = params.signal, acceptsTokenLimit = true) {
    if (!access) return run(params);
    // Start admission during iteration, so an unconsumed stream has no reservation to recover.
    return meteredStream(access, connectionId, model, params, run, signal, acceptsTokenLimit);
}

async function* meteredStream(access: GlobalModelAccess, connectionId: string, model: string, params: ChatCompletionParams,
    run: (effective: ChatCompletionParams) => Promise<AsyncGenerator<ChatCompletionChunk>>, signal: AbortSignal | undefined, acceptsTokenLimit: boolean) {
    const {ticket, effective} = await reserve(access, connectionId, model, params, signal, acceptsTokenLimit);
    let usage: TokenUsage | undefined, completed = false;
    try {
        for await (const chunk of await run(effective)) {
            if (chunk.usage) usage = chunk.usage;
            yield chunk;
        }
        completed = true;
    } finally {
        if (ticket) await (completed ? settle(ticket, usage) : ticket.unknown());
    }
}

async function reserve(access: GlobalModelAccess | undefined, connectionId: string, model: string, params: ChatCompletionParams, signal: AbortSignal | undefined, acceptsTokenLimit: boolean) {
    if (!access) return {effective: params};
    const maxTokens = params.maxTokens ?? 4096;
    const requestId = identities.get(params) ?? randomUUID();
    signal?.throwIfAborted();
    const ticket = await access.admit({connectionId, model: params.model ?? model, requestId, operation: 'chat',
        estimate: acceptsTokenLimit ? () => tokenReservation(params, maxTokens) : undefined});
    if (signal?.aborted) {await ticket?.release(); signal.throwIfAborted();}
    return {ticket, effective: ticket ? {...params, maxTokens, _maxAttempts: 1} : params};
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

function settle(ticket: GlobalModelTicket, usage?: TokenUsage): Promise<void> {
    const tokens = usage?.total_tokens ?? (usage?.prompt_tokens !== undefined && usage.completion_tokens !== undefined
        ? usage.prompt_tokens + usage.completion_tokens : undefined);
    return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0 ? ticket.settle(tokens) : ticket.unknown();
}

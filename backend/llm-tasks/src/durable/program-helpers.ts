import type { ChatMessage } from '@nestos/llm-context';
import type { JsonValue, TaskInputEvent } from '@nestos/durable-kernel';
import type { DurableCapabilitySignal, DurableProgramInput } from './types';

export { emit, responseEvents, roundEvent } from '../events/lifecycle';

export const CAPABILITY_SIGNAL = 'capabilities';

export function capabilitySignal(event: TaskInputEvent): DurableCapabilitySignal | undefined {
    if (event.type !== 'signal' || event.signal.type !== CAPABILITY_SIGNAL) return undefined;
    const payload = record(event.signal.payload);
    if (typeof payload.llmHandleId !== 'string') throw new Error('LLM resource handle is required');
    return {
        llmHandleId: payload.llmHandleId,
        toolHandleId: typeof payload.toolHandleId === 'string' ? payload.toolHandleId : undefined,
    };
}

export function extractNodeOutput(value: unknown, output?: string): JsonValue {
    const record = isRecord(value) ? value : {};
    const outputs = isRecord(record.outputs) ? record.outputs : {};
    if (output && isRecord(outputs[output])) {
        const artifact = outputs[output] as Record<string, unknown>;
        if ('content' in artifact) return jsonValue(artifact.content);
        return jsonValue(artifact);
    }
    if (isRecord(record.message) && 'content' in record.message) {
        return jsonValue(record.message.content);
    }
    return jsonValue(value);
}

export function applyDependencyMessages(
    input: DurableProgramInput,
    outputs: Record<string, JsonValue>,
): ChatMessage[] {
    if (input.includeDependencyOutputs === false) return input.messages.slice();
    if (!Object.keys(outputs).length) return input.messages.slice();
    const content = Object.entries(outputs).map(([key, value]) => `${key}: ${stringify(value)}`).join('\n');
    return [...input.messages, { role: 'user', content }];
}

function jsonValue(value: unknown): JsonValue {
    return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function stringify(value: JsonValue): string {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

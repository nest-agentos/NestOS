import { contextToolDefinitions, type ToolCall } from '@nestos/llm-context';
import type { DurableAgentInput } from '../durable/types';
import { validateSchemaValue } from '../output/schema';
import type { Args, State } from './types';

export function toolEffectId(exchange: number, call: ToolCall): string {
    return `tool-${exchange}-${call.id}`;
}

export function toolName(call: ToolCall): string {
    return call.function?.name ?? call.name ?? call.mcp?.tool_name ?? '';
}

export function loadedTools(state: State) {
    const allowed = new Set(state.input.allowedToolIds ?? []);
    return (state.skillContexts ?? []).flatMap(skill => skill.tools ?? []).filter(tool => allowed.has(tool.toolId));
}

export function effectiveTools(state: State) {
    const definitions = new Map((state.input.tools ?? []).map(tool => [tool.function?.name ?? tool.name, tool]));
    for (const tool of loadedTools(state)) {
        const name = tool.definition.function?.name ?? tool.definition.name;
        if (name && !definitions.has(name)) definitions.set(name, tool.definition);
    }
    return [...definitions.values()];
}

function nativeArguments(call: ToolCall) {
    return call.input ?? call.mcp?.arguments ?? call.computer_use;
}

function argumentsObject(call: ToolCall): Args | undefined {
    const raw = call.function?.arguments;
    try {
        if (call.function && typeof raw !== 'string') return undefined;
        const value = raw === undefined ? nativeArguments(call) : JSON.parse(raw, finite);
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    } catch { return undefined; }
}

function finite(_key: string, value: unknown) {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite argument');
    return value;
}

type Parsed = { args: Args[] } | { error: string; recoverable?: boolean };

function invalidCall(call: ToolCall, ids: Set<string>): string | undefined {
    const id = typeof call?.id === 'string' ? call.id.trim() : '';
    if (!id) return 'Tool call id is required';
    if (ids.has(id)) return `Duplicate tool call id: ${id}`;
    ids.add(id);
    if (typeof toolName(call) !== 'string' || !toolName(call).trim()) return 'Tool name is required';
}

export function parseCalls(state: State, calls: ToolCall[]): Parsed {
    const ids = new Set<string>();
    for (const call of calls) {
        const error = invalidCall(call, ids);
        if (error) return { error };
    }
    const args = calls.map(argumentsObject);
    if (!args.every((arg): arg is Args => !!arg) || !validArguments(state, calls, args)) {
        return { error: 'Invalid tool arguments', recoverable: true };
    }
    return { args };
}

export function validArguments(state: State, calls: ToolCall[], args: Args[], start = 0): boolean {
    const definitions = effectiveTools(state);
    if (state.context && state.capabilities?.toolHandleId) definitions.push(...contextToolDefinitions());
    const schemas = new Map(definitions.map(tool => [tool.function?.name ?? tool.name, tool.function?.parameters]));
    for (let i = start; i < calls.length; i++) {
        const schema = schemas.get(toolName(calls[i]));
        if (schema !== undefined && validateSchemaValue(args[i], schema, '$')) return false;
    }
    return true;
}

export function validateReadPolicy(policy: DurableAgentInput['parallelReadTools']): void {
    if (policy === undefined) return;
    if (!policy || !Number.isSafeInteger(policy.maxConcurrent) || policy.maxConcurrent < 1
        || !Array.isArray(policy.toolIds) || !policy.toolIds.every(name => typeof name === 'string' && name.trim())) {
        throw new Error('Invalid parallelReadTools policy');
    }
}

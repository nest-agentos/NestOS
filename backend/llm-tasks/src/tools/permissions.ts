import type { JsonValue, KernelAction, TaskInputEvent } from '@nestos/durable-kernel';
import { interactionApproved } from '@nestos/durable-kernel';
import type { ToolCall } from '@nestos/llm-context';
import { TOOL_PERMISSION_EFFECT, type ToolPermissionCheck, type ToolPermissionResult } from '../contracts';
import { loadedTools, toolName } from './calls';
import { failed, type Args, type Step, type ToolState } from './types';

export function isHuman(call: ToolCall) {
    return ['human_input', 'AskUserQuestion'].includes(toolName(call));
}

export function allowed(state: ToolState, call: ToolCall) {
    const names = state.input.allowedToolIds;
    if (!names || names.includes(toolName(call))) return true;
    return loadedTools(state).some(tool => (tool.definition.function?.name ?? tool.definition.name) === toolName(call));
}

export function requiresApproval(state: ToolState, call: ToolCall): boolean {
    if (state.input.approval === 'all') return true;
    if (state.input.approval !== 'external') return false;
    const name = toolName(call);
    return state.input.externalToolIds?.includes(name) || loadedTools(state).some(tool =>
        tool.external && (tool.definition.function?.name ?? tool.definition.name ?? tool.toolId) === name);
}

export function checkPermission(state: ToolState, actions: KernelAction[], response?: ToolPermissionCheck['response']): Step {
    const id = `tool-permission:${state.exchanges}:${state.callIndex}:${response ? 'response' : 'check'}`;
    const toolId = toolName(state.pendingCalls[state.callIndex]);
    state.phase = 'tool-permission';
    state.toolPermissionEffectId = id;
    delete state.toolPermission;
    actions.push({ type: 'effect', effect: { id, kind: TOOL_PERMISSION_EFFECT, version: '1', idempotencyKey: id,
        request: { toolId, ...(response ? { response } : {}) } } });
    return { state, actions, next: { type: 'wait', on: { type: 'effect', id } } };
}

export function requestInteraction(state: ToolState, actions: KernelAction[]): Step {
    const call = state.pendingCalls[state.callIndex], human = isHuman(call);
    const args = state.toolBatch.args[state.callIndex];
    state.phase = human ? 'human' : 'approval';
    const id = `${state.phase}:${state.exchanges}:${call.id}`;
    state.approvalProtocol = 2;
    state.pendingApprovalInteractionId = id;
    const payload = human
        ? { questions: args.questions ?? null, options: args.options ?? null }
        : { callId: call.id, calls: [{ tool: toolName(call), args }],
            ...(state.toolPermission ? { toolPermission: state.toolPermission } : {}) };
    actions.push({ type: 'request-interaction', interaction: {
        id, kind: human ? 'input' : 'approval', prompt: prompt(args, human), payload: payload as JsonValue,
    } });
    return { state, actions, next: { type: 'wait', on: { type: 'interaction', id } } };
}

function prompt(args: Args, human: boolean): string {
    if (typeof args.question === 'string' && args.question.trim()) return args.question;
    const first = Array.isArray(args.questions) ? args.questions[0] : undefined;
    if (typeof first?.question === 'string' && first.question.trim()) return first.question;
    return human ? 'Please provide input.' : 'Authorize tool execution?';
}

type Response = Step | 'allow' | 'deny' | { answer: string };

export function acceptPermission(state: ToolState, event: TaskInputEvent): Response {
    if ((event.type !== 'effect-completed' && event.type !== 'effect-failed') || event.effectId !== state.toolPermissionEffectId)
        return failed(state, { message: 'Unexpected tool permission result', code: 'TOOL_PERMISSION_RESULT_INVALID' });
    delete state.toolPermissionEffectId;
    if (event.type === 'effect-failed') return failed(state, event.error);
    return permissionOutcome(state, event.result as ToolPermissionResult, event.effectId);
}

function permissionOutcome(state: ToolState, result: ToolPermissionResult, effectId: string): Response {
    if (result?.outcome === 'allow' || result?.outcome === 'deny') return result.outcome;
    if (result?.outcome !== 'ask' || effectId.endsWith(':response'))
        return failed(state, { message: 'Invalid tool permission result', code: 'TOOL_PERMISSION_RESULT_INVALID' });
    state.toolPermission = result;
    return requestInteraction(state, []);
}

export function acceptInteraction(state: ToolState, event: TaskInputEvent): Response {
    const call = state.pendingCalls[state.callIndex];
    const legacy = state.approvalProtocol !== 2 && state.approvedCallKeys === undefined;
    const expected = legacy ? call.id : state.pendingApprovalInteractionId;
    if (event.type !== 'interaction-resolved' || !expected || event.interactionId !== expected) {
        return failed(state, { message: 'Unexpected tool interaction', code: 'TOOL_INTERACTION_INVALID' });
    }
    state.approvalProtocol = 2;
    delete state.pendingApprovalInteractionId;
    return applyAnswer(state, event.value);
}

function applyAnswer(state: ToolState, value: JsonValue): Response {
    if (state.phase === 'human') return { answer: typeof value === 'string' ? value : JSON.stringify(value) };
    if (!state.toolPermission) return interactionApproved(value) ? 'allow' : 'deny';
    const requested = permissionMode(value);
    if (requested !== 'read' && requested !== 'all' && !interactionApproved(value)) return 'deny';
    const decision = requested === 'read' || requested === 'all' ? requested : 'approved';
    const { revision, defaultRevision, access } = state.toolPermission;
    return checkPermission(state, [], { decision, revision, defaultRevision, access });
}

function permissionMode(value: JsonValue) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value.toolPermission : undefined;
}

export function approvalKey(state: ToolState): string {
    const call = state.pendingCalls[state.callIndex];
    const canonical = JSON.stringify(state.toolBatch.args[state.callIndex], (_key, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : Number(a > b))) : item);
    return JSON.stringify([state.input.roundId, state.exchanges, call.id, toolName(call), canonical]);
}

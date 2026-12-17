import type { KernelAction, TaskInputEvent } from '@nestos/durable-kernel';
import type { ToolCall } from '@nestos/llm-context';
import { emit } from '../durable/program-helpers';
import { loadedTools, toolName, toolEffectId, validArguments } from './calls';
import { callInfo, dispatchWindow } from './effects';
import { acceptInteraction, acceptPermission, allowed, approvalKey, checkPermission, isHuman, requestInteraction, requiresApproval } from './permissions';
import { acceptTool } from './results';
import { restoreBatch } from './restore';
import { failed, type Args, type RequestLlm, type State, type Step, type ToolState } from './types';

function reset(state: State): void {
    state.pendingCalls = [];
    state.callIndex = 0;
    state.approvedCallKeys = [];
    state.approvalProtocol = 2;
    delete state.toolBatch;
    delete state.toolPermission;
    delete state.toolPermissionEffectId;
    delete state.pendingApprovalInteractionId;
}

function resume(state: State, actions: KernelAction[], requestLlm: RequestLlm): Step {
    reset(state);
    state.phase = 'collecting';
    const decision = requestLlm(state);
    return { ...decision, actions: [...actions, ...(decision.actions ?? [])] };
}

export function rejectInvalidCalls(state: State, calls: ToolCall[], actions: KernelAction[], requestLlm: RequestLlm, reason?: string): Step {
    const error = reason ?? 'Invalid tool arguments. These calls were not executed. Retry with JSON objects matching the tool schemas.';
    for (const call of calls) {
        const invocationId = toolEffectId(state.exchanges, call);
        state.messages.push({ role: 'tool', tool_call_id: call.id, content: error });
        actions.push(emit({ type: 'tool:error', call: { name: toolName(call), toolId: call.id, invocationId, error } }));
    }
    return resume(state, actions, requestLlm);
}

export function startTools(state: State, calls: ToolCall[], actions: KernelAction[], requestLlm: RequestLlm, args: Args[]): Step {
    reset(state);
    state.pendingCalls = calls.map(call => ({ id: call.id, type: call.type, name: toolName(call) }));
    return dispatch(Object.assign(state, { toolBatch: { args } }), actions, requestLlm);
}

/** Only contiguous, explicitly independent reads can share a window. Other calls form barriers. */
function windowEnd(state: ToolState): number {
    const policy = state.input.parallelReadTools;
    const first = state.callIndex;
    if (!policy || state.input.sessionToolPermissions || state.approvedCallKeys?.length) return first + 1;
    const stop = Math.min(state.pendingCalls.length, first + policy.maxConcurrent);
    const eligible = independentReads(state, policy.toolIds);
    let index = first;
    while (index < stop && canOverlap(state, state.pendingCalls[index], eligible)) index++;
    return Math.max(first + 1, index);
}

function independentReads(state: ToolState, ids: string[]) {
    const eligible = new Set(ids);
    for (const id of state.input.externalToolIds ?? []) eligible.delete(id);
    for (const tool of loadedTools(state)) {
        if (tool.external) eligible.delete(tool.definition.function?.name ?? tool.definition.name ?? tool.toolId);
    }
    return eligible;
}

function canOverlap(state: ToolState, call: ToolCall, eligible: Set<string>): boolean {
    const name = toolName(call);
    if (!eligible.has(name) || isHuman(call) || !allowed(state, call)) return false;
    if (name.startsWith('context_') || ['load_skill', 'unload_skill', 'Skill'].includes(name)) return false;
    return !requiresApproval(state, call);
}

function execute(state: ToolState, actions: KernelAction[]): Step {
    const handle = state.capabilities?.toolHandleId;
    if (!handle) return failed(state, { message: 'Tool resource handle is required', code: 'TOOL_HANDLE_REQUIRED' }, actions);
    return dispatchWindow(state, actions, handle, windowEnd(state));
}

function dispatch(state: ToolState, actions: KernelAction[], requestLlm: RequestLlm): Step {
    if (state.callIndex === state.pendingCalls.length) return resume(state, actions, requestLlm);
    const call = state.pendingCalls[state.callIndex];
    state.approvedCallKeys = [];
    if (!allowed(state, call)) return failed(state,
        { message: `Tool is not authorized for this task: ${toolName(call)}`, code: 'TOOL_NOT_ALLOWED' }, actions);
    if (isHuman(call)) return requestInteraction(state, actions);
    if (state.input.sessionToolPermissions) return checkPermission(state, actions);
    if (requiresApproval(state, call)) return requestInteraction(state, actions);
    return execute(state, actions);
}

function answer(state: ToolState, event: TaskInputEvent, requestLlm: RequestLlm): Step {
    const response = state.phase === 'tool-permission' ? acceptPermission(state, event) : acceptInteraction(state, event);
    if (response === 'allow') {
        if (!allowed(state, state.pendingCalls[state.callIndex])) return failed(state,
            { message: 'Tool no longer authorized', code: 'TOOL_NOT_ALLOWED' });
        state.approvedCallKeys = [approvalKey(state)];
        return execute(state, []);
    }
    if (response !== 'deny' && !('answer' in response)) return response;
    delete state.toolPermission;
    const actions: KernelAction[] = [];
    const content = response === 'deny' ? 'Tool execution was not authorized' : response.answer;
    const index = state.callIndex++;
    if (response === 'deny') actions.push(emit({ type: 'tool:error', call: { ...callInfo(state, index), error: content } }));
    state.messages = [...state.messages, { role: 'tool', tool_call_id: state.pendingCalls[index].id, content }];
    return dispatch(state, actions, requestLlm);
}

export function advanceTools(state: State, event: TaskInputEvent, requestLlm: RequestLlm): Step {
    const current = restoreBatch(state);
    if (!current) return failed(state, { message: 'Invalid tool batch state', code: 'TOOL_STATE_INVALID' });
    if (state.phase !== 'tool') return answer(current, event, requestLlm);
    const skills = current.skillContexts;
    const result = acceptTool(current, event);
    if (!Array.isArray(result)) return result;
    if (current.skillContexts !== skills && !validArguments(current, current.pendingCalls, current.toolBatch.args, current.callIndex)) {
        return rejectInvalidCalls(current, current.pendingCalls.slice(current.callIndex), result, requestLlm);
    }
    return dispatch(current, result, requestLlm);
}

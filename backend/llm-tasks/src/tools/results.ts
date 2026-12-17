import type { KernelAction, SerializableError, TaskInputEvent } from '@nestos/durable-kernel';
import type { ToolInvokeResult } from '@nestos/tools/contracts';
import { emit } from '../durable/program-helpers';
import { toolEffectId, toolName } from './calls';
import { remember } from './discovery';
import { waitForWindow } from './effects';
import { failed, type Step, type ToolState } from './types';

function pendingIndex(state: ToolState, effectId: string): number {
    const { results, end } = state.toolBatch;
    for (let i = state.callIndex; i < end!; i++) {
        if (results?.[i] === undefined && toolEffectId(state.exchanges, state.pendingCalls[i]) === effectId) return i;
    }
    return -1;
}

function outcome(state: ToolState, index: number, message: string, success = false): KernelAction {
    const source = state.pendingCalls[index];
    const call = { toolId: source.id, name: toolName(source), invocationId: toolEffectId(state.exchanges, source) };
    return emit(success
        ? { type: 'tool:success', call: { ...call, result: message } }
        : { type: 'tool:error', call: { ...call, error: message } });
}

function failure(state: ToolState, index: number, error: SerializableError): Step {
    return failed(state, error, [outcome(state, index, error.message)]);
}

function appendResults(state: ToolState, results: Record<number, string>, end: number): void {
    state.messages = state.messages.slice();
    for (let i = state.callIndex; i < end; i++) {
        state.messages.push({ role: 'tool', tool_call_id: state.pendingCalls[i].id, content: results[i] });
    }
    state.callIndex = end;
    delete state.toolBatch.results;
    delete state.toolBatch.end;
}

function complete(state: ToolState, index: number, result: ToolInvokeResult): KernelAction[] | Step {
    if (result.success) remember(state, [toolName(state.pendingCalls[index])]);
    if (result.success && result.skillContext) {
        const skill = result.skillContext;
        state.skillContexts = (state.skillContexts ?? []).filter(item => item.skillId !== skill.skillId);
        state.skillContexts.push(skill);
    }
    const actions = [outcome(state, index, result.success ? result.output : result.error ?? result.output, result.success)];
    if (result.contentRef && state.context?.type === 'ready') {
        const id = state.pendingCalls[index].id;
        state.context = {...state.context, toolOutputs: {...state.context.toolOutputs, [id]: result.contentRef}};
    }
    const results = { ...state.toolBatch.results, [index]: result.output };
    const end = state.toolBatch.end!;
    if (Object.keys(results).length < end - state.callIndex) {
        state.toolBatch.results = results;
        return waitForWindow(state, actions);
    }
    appendResults(state, results, end);
    return actions;
}

export function acceptTool(state: ToolState, event: TaskInputEvent): KernelAction[] | Step {
    const bad = { message: 'Unexpected tool effect result', code: 'TOOL_RESULT_INVALID' };
    if (event.type !== 'effect-failed' && event.type !== 'effect-completed') return failed(state, bad);
    const index = pendingIndex(state, event.effectId);
    if (index < 0) return failed(state, bad);
    if (event.type === 'effect-failed') return failure(state, index, event.error);
    return acceptResult(state, index, event.result as ToolInvokeResult);
}

function acceptResult(state: ToolState, index: number, result: ToolInvokeResult): KernelAction[] | Step {
    const bad = { message: 'Invalid tool result', code: 'TOOL_RESULT_INVALID' };
    if (typeof result?.success !== 'boolean' || typeof result.output !== 'string') return failure(state, index, bad);
    if (!result.success && result.recoverable !== true) return failure(state, index,
        { message: result.error ?? result.output, code: result.errorCode });
    if (result.skillContext && state.toolBatch.end! - state.callIndex > 1) return failure(state, index, bad);
    return complete(state, index, result);
}

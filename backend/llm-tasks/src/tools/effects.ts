import type { KernelAction } from '@nestos/durable-kernel';
import { resolveToolTimeoutMs, type ToolCallInfo } from '../contracts';
import { emit } from '../durable/program-helpers';
import { toolEffectId, toolName } from './calls';
import type { Step, ToolState } from './types';

export function callInfo(state: ToolState, index: number): ToolCallInfo {
    const call = state.pendingCalls[index];
    return { toolId: call.id, invocationId: toolEffectId(state.exchanges, call), name: toolName(call), input: state.toolBatch.args[index] };
}

export function toolEffect(state: ToolState, index: number, handleId: string): KernelAction {
    const call = state.pendingCalls[index];
    const { roundId, workingDirectory, toolTimeoutMs, contextCompaction } = state.input;
    const maxOutputBytes = state.context && contextCompaction?.maxToolOutputBytes;
    return {
        type: 'effect',
        effect: {
            id: toolEffectId(state.exchanges, call),
            kind: 'tool.call',
            version: state.context ? '2' : '1',
            request: {
                resourceHandleId: handleId,
                callId: call.id,
                toolId: toolName(call),
                args: state.toolBatch.args[index],
                ...(workingDirectory ? { cwd: workingDirectory } : {}),
                ...(maxOutputBytes ? { maxOutputBytes } : {}),
            },
            idempotencyKey: `${roundId}:${state.exchanges}:tool:${call.id}`,
            timeoutMs: resolveToolTimeoutMs(toolTimeoutMs),
            grants: [{ handleId, right: 'execute' }],
        },
    };
}

export function waitForWindow(state: ToolState, actions: KernelAction[]): Step {
    const waits = [];
    for (let i = state.callIndex; i < state.toolBatch.end!; i++) {
        if (state.toolBatch.results?.[i] !== undefined) continue;
        waits.push({ type: 'effect' as const, id: toolEffectId(state.exchanges, state.pendingCalls[i]) });
    }
    return { state, actions, next: { type: 'wait', on: waits.length === 1 ? waits[0] : { type: 'any', waits } } };
}

export function dispatchWindow(state: ToolState, actions: KernelAction[], handle: string, end: number): Step {
    state.phase = 'tool';
    state.toolBatch.end = end;
    for (let i = state.callIndex; i < end; i++) {
        actions.push(emit({ type: 'tool:running', call: callInfo(state, i) }), toolEffect(state, i, handle));
    }
    return waitForWindow(state, actions);
}

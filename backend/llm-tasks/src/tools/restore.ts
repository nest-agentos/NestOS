import { parseCalls, toolName } from './calls';
import type { State, ToolBatch, ToolState } from './types';

function restoreLegacy(state: State): ToolBatch | undefined {
    const parsed = parseCalls(state, state.pendingCalls);
    if ('error' in parsed) return;
    return { args: parsed.args, ...(state.phase === 'tool' ? { end: state.callIndex + 1 } : {}) };
}

function validWindow(state: State, { end, results }: ToolBatch): boolean {
    if (state.phase !== 'tool') return end === undefined && results === undefined;
    if (end === undefined || !Number.isSafeInteger(end) || end <= state.callIndex || end > state.pendingCalls.length) return false;
    return Object.entries(results ?? {}).every(([key, value]) =>
        Number.isSafeInteger(+key) && +key >= state.callIndex && +key < end && typeof value === 'string');
}

export function restoreBatch(state: State): ToolState | undefined {
    const { pendingCalls, callIndex } = state;
    if (!Array.isArray(pendingCalls) || !Number.isSafeInteger(callIndex) || !pendingCalls[callIndex]) return;
    const batch = state.toolBatch ?? restoreLegacy(state);
    if (!batch || !Array.isArray(batch.args) || batch.args.length !== pendingCalls.length) return;
    if (!validWindow(state, batch) || !validCalls(state, batch)) return;
    return Object.assign(state, { toolBatch: { ...batch } });
}

function validCalls({ callIndex, pendingCalls }: State, batch: ToolBatch): boolean {
    for (let i = callIndex; i < pendingCalls.length; i++) {
        const call = pendingCalls[i], args = batch.args[i];
        if (!call?.id || !toolName(call) || !args || typeof args !== 'object' || Array.isArray(args)) return false;
    }
    return true;
}

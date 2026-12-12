import type { Decision, KernelAction, SerializableError } from '@nestos/durable-kernel';
import type { DurableAgentOutput, DurableAgentState } from '../durable/types';

export type Args = Record<string, unknown>;
export interface ToolBatch {
    args: Args[];
    /** End-exclusive window. Results may arrive in any order, keyed by call index. */
    end?: number;
    results?: Record<number, string>;
}

export type State = DurableAgentState;
export type Step = Decision<State, DurableAgentOutput>;
export type RequestLlm = (state: State) => Step;
export type ToolState = State & { toolBatch: ToolBatch };

export function failed(state: State, error: SerializableError, actions?: KernelAction[]): Step {
    return { state, actions, next: { type: 'fail', error } };
}

import type {Decision, DurableTaskProgram} from '@nestos/durable-kernel';
import type {DagPlugin, DagRunSpec} from '@nestos/llm-flow';

export interface ChainStep {projectId: string; id: string; stage: number}
type State = ChainStep & {step: number; retryAt?: number; gate?: boolean};
type Board = {digest: string; bytes: number};
export type ChainStepResult = {board: Board} | {retryAt: number; gate?: boolean};
type StepDecision = Decision<State, {board: Board}>;
const plugin = 'nestos.room-chain-stage';
const version = '1.0.0';
const effect = 'room.chain.advance';
const manifest = {kind: 'room.chain.stage', version: '1'};
export const roomChainEffect = {kind: effect, version: '1'};
export const ROOM_CHAIN_CONTINUE = 'room-chain-continue';

export const roomChainProgram: DurableTaskProgram<State, ChainStep, {board: Board}> = {
    manifest,
    init: input => advance({...input, step: 0}),
    reduce(state, event) {
        if (event.type === 'timer-fired' || (state.gate && event.type === 'signal' && event.signal.type === ROOM_CHAIN_CONTINUE))
            return advance({...state, step: state.step + 1, retryAt: undefined, gate: undefined});
        if (event.type === 'effect-failed') return {state: {...state}, next: {type: 'fail', error: event.error}};
        if (event.type !== 'effect-completed' || event.effectId !== effectId(state)) return waiting({...state});
        const result = event.result as ChainStepResult;
        if ('board' in result) return {state: {...state}, next: {type: 'complete', output: result}};
        return waiting({...state, ...result});
    },
};
const effectId = (state: State) => 'advance-' + state.step;
function waiting(state: State): StepDecision {
    const timer = {type: 'timer' as const, id: effectId(state), at: state.retryAt ?? 0};
    const on = state.retryAt === undefined ? {type: 'effect' as const, id: effectId(state)}
        : state.gate ? {type: 'any' as const, waits: [timer, {type: 'signal' as const, id: ROOM_CHAIN_CONTINUE}]} : timer;
    return {state, next: {type: 'wait', on}};
}
function advance(state: State): StepDecision {
    const id = effectId(state), {projectId, id: runId, stage} = state;
    return {...waiting(state), actions: [{type: 'effect', effect: {...roomChainEffect, id, request: {projectId, id: runId, stage},
        idempotencyKey: runId + ':' + stage + ':' + id, timeoutMs: 30_000, retry: {maxAttempts: 3, backoffMs: 500}}}]};
}

export const roomChainPlugin: DagPlugin = {
    manifest: {id: plugin, version, kind: 'tool', title: 'Room discussion stage', category: 'Host',
        configSchema: {type: 'object'}, inputs: [], outputs: [{name: 'board', required: true, order: 0}]},
    runtime: async () => ({createTask: ({config}) => ({programKind: manifest.kind, programVersion: manifest.version, input: config})}),
};

export function roomChainGraph(projectId: string, id: string, titles: string[]): DagRunSpec {
    return {
        nodes: titles.map((name, stage) => ({id: 'stage-' + stage, name, plugin, pluginVersion: version, config: {projectId, id, stage}, inputs: {}})),
        edges: titles.slice(1).map((_, index) => ({id: 'next-' + index, from: 'stage-' + index, to: 'stage-' + (index + 1),
            input: '', output: '', kind: 'control', onFailure: 'fail'})),
        maxConcurrency: 1,
    };
}

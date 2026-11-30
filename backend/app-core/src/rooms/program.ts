import type {Decision, DurableTaskProgram} from '@nestos/durable-kernel';
import type {RoomScope} from '@nestos/app-contracts/services';

export interface RoomDiscussion extends RoomScope {step: number; turn?: number}
interface State extends RoomDiscussion {retryAt?: number}
export type RoomStep = {kind: 'turn'; turn: number} | {kind: 'waiting'; retryAt: number} | {kind: 'next' | 'done'};

export const roomProgram: DurableTaskProgram<State, RoomScope, null> = {
    manifest: {kind: 'room.discussion', version: '1'},
    init: input => advance({...input, step: 0}),
    reduce(state, event) {
        if (event.type === 'timer-fired' && state.retryAt !== undefined)
            return advance({...state, step: state.step + 1, retryAt: undefined});
        if (event.type === 'effect-failed') return {state: {...state}, next: {type: 'fail', error: event.error}};
        if (event.type !== 'effect-completed' || event.effectId !== effectId(state)) return wait({...state});
        const result = event.result as RoomStep;
        if (result.kind === 'done') return {state: {...state}, next: {type: 'complete', output: null}};
        if (result.kind === 'waiting') return wait({...state, retryAt: result.retryAt});
        return advance({...state, step: state.step + 1, turn: result.kind === 'turn' ? result.turn : undefined});
    },
};

const effectId = (state: State): string => 'step-' + state.step;

function wait(state: State): Decision<State, null> {
    return {state, next: {type: 'wait', on: state.retryAt === undefined ? {type: 'effect', id: effectId(state)}
        : {type: 'timer', id: 'admission', at: state.retryAt}}};
}

function advance(state: State): Decision<State, null> {
    const id = effectId(state);
    const request = {projectId: state.projectId, roomId: state.roomId, operationId: state.operationId, step: state.step,
        ...(state.turn === undefined ? {} : {turn: state.turn})};
    const effect = {id, kind: 'room.advance', version: '1', request,
        idempotencyKey: state.operationId + ':' + id, timeoutMs: null, retry: {maxAttempts: 3, backoffMs: 250}};
    return {...wait(state), actions: [{type: 'effect', effect}]};
}

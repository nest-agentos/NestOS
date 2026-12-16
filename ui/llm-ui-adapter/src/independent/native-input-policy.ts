import type {ConversationControls, ConversationSnapshot, ConversationModelSelection} from '../contracts';

export type NativeInputRoute = 'steer' | 'queue' | 'send' | 'blocked';
export interface NativeInputPolicy {
    readonly route: NativeInputRoute;
    readonly mode: 'steer' | 'queue' | 'send';
    readonly turnId?: string;
    readonly automatic?: boolean;
}

export function matchesTurn(state: ConversationSnapshot, selected: ConversationModelSelection | undefined,
    current?: ConversationModelSelection): boolean {
    if (!selected) return true;
    const head = state.instructionQueue?.items[0];
    const active = state.observation?.activeTurnId;
    if (active && head?.receipt?.turnId && active !== head.receipt.turnId) return false;
    const target = head?.selection ?? (state.active || active ? state.executedModel : undefined) ?? current;
    return !!target && target.modelId === selected.modelId
        && (!selected.reasoningEffort || selected.reasoningEffort === target.reasoningEffort);
}

function allowsSupplement(state: ConversationSnapshot): boolean {
    const queue = state.instructionQueue;
    if (!queue) return true;
    if (queue.paused) return false;
    return queue.items.every((item, index) => {
        if (item.commandKind || item.state === 'failed' || item.state === 'uncertain') return false;
        if (index === 0 && !state.observation?.activeTurnId && !state.active) return true;
        return item.state === 'dispatching' || !!item.allowSteer;
    });
}

function queuePolicy(state: ConversationSnapshot, eligible: boolean): NativeInputPolicy {
    const busy = !!(state.active || state.pending || state.observation?.activeTurnId
        || state.instructionQueue?.items.length || state.observation?.execution === 'running');
    if (eligible && state.supportsSteer && state.observation?.scope !== 'external')
        return {route: 'queue', mode: busy ? 'steer' : 'send', automatic: true};
    return {route: 'queue', mode: !state.canSend || busy ? 'queue' : 'send'};
}

/** Only omit a redundant model selection when inheriting a running or already admitted task. */
export function enqueueNative(controls: ConversationControls, policy: NativeInputPolicy, text: string,
    files: NonNullable<Parameters<ConversationControls['send']>[1]>, selection: ConversationModelSelection | undefined, id: string) {
    const model = policy.mode === 'steer' ? undefined : selection;
    return controls.enqueue!(text, files, model, id, ...(policy.automatic && !model ? ['auto' as const] : []));
}

function canPassQueue(state: ConversationSnapshot, turnId: string): boolean {
    return !state.instructionQueue || state.instructionQueue.items.every(item =>
        item.state === 'dispatching' && !item.steerTurnId && item.receipt?.turnId === turnId);
}

/** One decision for availability, presentation and dispatch; execution is not admission. */
export function nativeInputPolicy(state: ConversationSnapshot, controls: ConversationControls,
    steerSelection = true): NativeInputPolicy {
    const turnId = state.observation?.activeTurnId;
    const eligible = steerSelection && allowsSupplement(state);
    if (state.canSteer && controls.steer && eligible && turnId && canPassQueue(state, turnId))
        return {route: 'steer', mode: 'steer', turnId};
    if (state.canQueue && controls.enqueue) return queuePolicy(state, eligible);
    if (state.canSend && !state.pending) return {route: 'send', mode: 'send'};
    return {route: 'blocked', mode: 'send'};
}

export function nativeCommandAvailable(state: ConversationSnapshot, controls: ConversationControls,
    execution?: 'query' | 'serial'): boolean {
    if (execution === 'query') return !!(state.canQueryCommand && controls.queryCommand)
        || !!((state.canCommand ?? state.canSend) && !state.pending && controls.command);
    return !!(state.canQueue && controls.enqueue || state.canSend && !state.pending && controls.command);
}

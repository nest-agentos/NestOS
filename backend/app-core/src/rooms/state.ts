import type {RoomChange, RoomReferencePreview, RoomScope, RoomTarget, RoomView} from '@nestos/app-contracts/services';
import {
    artifact, canConclude, conclusionPolicyOf, fail, findMember, findModerator,
    humanSpeakers, key, normalizeSettings, putArtifact, readReply, recoverReplyText, roomContext, roomModelUnavailable, roomSynthesisContext, speakingModeOf,
} from './rules';
import type {RoomRecord, RoomRun} from './store';
import type {RoomTurnResult} from './turn-result';

export const turnDeadline = (): number => Date.now() + 150_000;

export function view(room: RoomRecord, operationId?: string): RoomView {
    const {active, next: _next, receipts: _receipts, nativeReceipt: _nativeReceipt,
        nativeDispatch: _nativeDispatch, modelTask: _modelTask, ...result} = room;
    const messages = result.messages.map(message => {
        const text = message.speaker === 'user' ? undefined : recoverReplyText(message.text);
        return text ? {...message, text: text.slice(0, 6000)} : message;
    });
    return {...result, messages, reason: active && active.deadline <= Date.now() ? 'unverified' : result.reason,
        activeOperationId: active?.id, ...(operationId ? {operationAccepted: room.receipts.includes(operationId)} : {})};
}

export function changeRoomRecord(request: RoomChange, current?: RoomRecord, targets: RoomTarget[] = [], references?: RoomReferencePreview): RoomRecord {
    if (current?.receipts.includes(request.operationId)) return current;
    if (!current && request.kind !== 'save') return fail('ROOM_NOT_FOUND');
    const result = request.kind === 'save' ? saveRoom(request, current) : applyCommand(request, current!, targets, references);
    return {...result, receipts: [...result.receipts.slice(-127), request.operationId]};
}

function saveRoom(request: Extract<RoomChange, {kind: 'save'}>, room?: RoomRecord): RoomRecord {
    const settings = normalizeSettings(request.settings);
    if (request.revision !== (room?.revision ?? 0)) return fail('ROOM_CONFLICT');
    if (room?.active) return fail('ROOM_BUSY');
    if (room && room.usedTokens > settings.tokenBudget) return fail('ROOM_BUDGET_BELOW_USAGE');
    return {...(room ?? {id: request.roomId, revision: 0, messages: [], artifacts: [],
        usedTokens: 0, turns: 0, reason: 'ready', receipts: []}), settings};
}

function applyCommand(request: Exclude<RoomChange, {kind: 'save'}>, room: RoomRecord, targets: RoomTarget[], references?: RoomReferencePreview): RoomRecord {
    if (request.kind === 'artifact') {
        if (room.revision !== request.revision) return fail('ROOM_CONFLICT');
        return {...room, artifacts: putArtifact(room.artifacts, artifact(request.name, request.content, 'user'))};
    }
    if (view(room).reason === 'unverified' || request.kind === 'verify') return fail('ROOM_UNVERIFIED');
    if (request.kind === 'pause') {
        if (request.expectedExecutionRef !== undefined && request.expectedExecutionRef !== room.active?.id) return fail('ROOM_CONFLICT');
        return {...room, next: undefined, reason: room.active ? 'stopping' : 'paused'};
    }
    return admitMessage(request, room, targets, references);
}

function admitMessage(request: Extract<RoomChange, {kind: 'send'}>, room: RoomRecord, targets: RoomTarget[], references?: RoomReferencePreview): RoomRecord {
    const {members: speakers, explicit, synthesizer} = humanSpeakers(room.settings, request.text, request.speaker);
    const required = synthesizer ? [...speakers, synthesizer] : speakers;
    for (const member of required) {
        const target = targets.find(item => item.kind === member.target.kind && item.id === member.target.id);
        if (!target) return fail('ROOM_TARGET_UNAVAILABLE');
        if (roomModelUnavailable(target, member.modelId)) return fail('ROOM_MODEL_UNAVAILABLE');
    }
    const [speaker, ...remaining] = speakers.map(item => item.alias);
    const updated = addMessage(room, request.operationId, 'user', request.text.trim());
    const useBatch = explicit || speakingModeOf(room.settings) === 'parallel';
    const batch = useBatch ? {remaining, context: roomContext(updated, references?.items), synthesizer: synthesizer?.alias} : undefined;
    const next = {id: request.operationId, speaker, visited: [], deadline: 0, batch, references: batch ? undefined : references?.items};
    if (room.active) return {...updated, next, reason: 'stopping'};
    return start(updated, next, 0);
}

function addMessage(room: RoomRecord, id: string, speaker: string, text: string): RoomRecord {
    return {...room, messages: [...room.messages.slice(-79), {id, speaker, text}]};
}

function start(room: RoomRecord, active: RoomRun, turns: number): RoomRecord {
    const reset = {...room, turns, next: undefined, nativeSession: undefined, nativeReceipt: undefined,
        nativeDispatch: undefined, modelTask: undefined, errorCode: undefined};
    if (room.usedTokens >= room.settings.tokenBudget) return stop(reset, 'budget');
    return {...reset, reason: 'running', active: {...active, deadline: turnDeadline()}, speaker: active.speaker};
}

function stop(room: RoomRecord, reason: RoomView['reason']): RoomRecord {
    return {...room, active: undefined, next: undefined, speaker: undefined, modelTask: undefined, nativeDispatch: undefined, reason};
}

export function settle(room: RoomRecord, scope: RoomScope, result: RoomTurnResult): RoomRecord {
    const run = room.active;
    if (!run || run.id !== scope.operationId) return room;
    const updated = {...room, usedTokens: room.usedTokens + result.tokens, turns: room.turns + 1, nativeSession: result.nativeSession ?? room.nativeSession, errorCode: result.code};
    if (result.reason === 'unverified') return stop(updated, 'unverified');
    if (room.reason === 'stopping') return room.next ? start(updated, room.next, 0) : stop(updated, 'paused');
    const reply = result.text && readReply(result.text, run.speaker);
    const published = reply && (reply.text || reply.artifact) ? publish(updated, run.speaker, reply) : updated;
    if (result.reason) return stop(published, result.reason);
    if (published.usedTokens >= room.settings.tokenBudget) return stop(published, 'budget');
    if (run.batch) return continueBatch(published, run, run.batch);
    if (reply && reply.done && canConclude(room.settings, run.speaker)) return stop(published, 'concluded');
    if (published.turns >= room.settings.maxTurns) return stop(published, 'turn-limit');
    if (run.synthesizing && !(reply && reply.next) && conclusionPolicyOf(room.settings) !== 'turn-limit-only') return stop(published, 'concluded');
    const visited = [...new Set([...run.visited, key(run.speaker)])];
    const next = nextSpeaker(room, run.speaker, reply ? reply.next : undefined, visited);
    return next ? start(published, {...run, speaker: next, visited, synthesizing: false}, published.turns) : stop(published, 'concluded');
}

function continueBatch(room: RoomRecord, run: RoomRun, batch: NonNullable<RoomRun['batch']>): RoomRecord {
    const [speaker, ...remaining] = batch.remaining;
    if (!speaker) {
        if (!batch.synthesizer) return stop(room, 'concluded');
        if (room.turns >= room.settings.maxTurns) return stop(room, 'turn-limit');
        const context = roomSynthesisContext(room, batch.context, run.id);
        return start(room, {...run, speaker: batch.synthesizer, batch: {remaining: [], context}, synthesizing: true}, room.turns);
    }
    if (room.turns >= room.settings.maxTurns) return stop(room, 'turn-limit');
    return start(room, {...run, speaker, batch: {...batch, remaining}}, room.turns);
}

function nextSpeaker(room: RoomRecord, current: string, requested: string | undefined, visited: string[]): string | undefined {
    const mode = speakingModeOf(room.settings);
    if (mode === 'round-robin') return nextRoundRobin(room, current, visited);
    if (mode === 'moderator') return nextModerator(room, current, requested, visited);
    const explicit = requested && findMember(room.settings, requested);
    if (explicit && key(explicit.alias) !== key(current)) return explicit.alias;
    return room.settings.members.find(member => !visited.includes(key(member.alias)))?.alias;
}

function nextRoundRobin(room: RoomRecord, current: string, visited: string[]): string | undefined {
    const unvisited = room.settings.members.find(member => !visited.includes(key(member.alias)));
    if (unvisited) return unvisited.alias;
    if (conclusionPolicyOf(room.settings) !== 'turn-limit-only') return undefined;
    const index = room.settings.members.findIndex(member => key(member.alias) === key(current));
    return room.settings.members[(index + 1) % room.settings.members.length]?.alias;
}

function nextModerator(room: RoomRecord, current: string, requested: string | undefined, visited: string[]): string | undefined {
    const moderator = findModerator(room.settings);
    if (!moderator) return room.settings.members.find(member => !visited.includes(key(member.alias)))?.alias;
    if (key(current) !== key(moderator.alias)) return moderator.alias;
    const explicit = requested && findMember(room.settings, requested);
    if (explicit && key(explicit.alias) !== key(current)) return explicit.alias;
    const unvisited = room.settings.members.find(member => key(member.alias) !== key(moderator.alias) && !visited.includes(key(member.alias)));
    return unvisited?.alias;
}

function publish(room: RoomRecord, speaker: string, reply: ReturnType<typeof readReply>): RoomRecord {
    const updated = reply.text ? addMessage(room, `${room.active!.id}-${room.turns}`, speaker, reply.text) : room;
    if (!reply.artifact) return updated;
    if (updated.artifacts.length >= 12 && !updated.artifacts.some(item => item.name === reply.artifact!.name)) return updated;
    return {...updated, artifacts: putArtifact(updated.artifacts, reply.artifact)};
}

export function recordVerified(room: RoomRecord, operationId: string, tokens?: number): RoomRecord {
    const charge = room.active ? tokens ?? Math.max(0, room.settings.tokenBudget - room.usedTokens) : 0;
    return {...stop(room, 'paused'), usedTokens: room.usedTokens + charge, errorCode: undefined,
        receipts: [...room.receipts.slice(-127), operationId]};
}

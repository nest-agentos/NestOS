import type {RoomChange, RoomMember, RoomProgress, RoomReason, RoomReferencePreview, RoomScope, RoomTarget, RoomView} from '@nestos/app-contracts/services';
import {
    artifact, canConclude, conclusionPolicyOf, discussionTranscript, fail, findMember, findModerator,
    humanSpeakers, key, normalizeSettings, putArtifact, readReply, recoverReplyText, roomContext, roomModelUnavailable, roomSynthesisContext, speakingModeOf,
} from './rules';
import {DEFAULT_BRANCH_ID, normalizeBranches} from './branches';
import type {RoomBatchEntry, RoomRecord, RoomRun} from './store';
import type {RoomTurnResult} from './turn-result';

export const turnDeadline = (startedAt=Date.now()): number => startedAt + 150_000;

export function effectiveReason(room: RoomRecord): RoomReason {
    const run=room.active;
    if (!run) return room.reason;
    if (!room.workflowBranchId || room.nativeDispatch) return run.deadline<=Date.now()?'unverified':room.reason;
    const pending=Object.entries(room.modelTasks ?? {}).filter(([id])=>!run.batch?.results?.[id]).map(([,task])=>task);
    if (room.modelTask) pending.push(room.modelTask);
    const expired=pending.some(task=>(task.startedAt===undefined?run.deadline:turnDeadline(task.startedAt))<=Date.now());
    return expired?'unverified':room.reason;
}

export function view(room: RoomRecord, operationId?: string): RoomView {
    const {active, next: _next, receipts: _receipts, nativeReceipt: _nativeReceipt,
        archive, archivePurging: _archivePurging, nativeDispatch: _nativeDispatch, modelTask: _modelTask, modelTasks: _modelTasks,
        chainId, workflowBranchId: _workflowBranch, handoff: _handoff, ...result} = room;
    const messages = discussionTranscript(room).map(message => {
        const text = message.speaker === 'user' ? undefined : recoverReplyText(message.text);
        return text ? {...message, text: text.slice(0, 6000)} : message;
    });
    const reason = effectiveReason(room);
    const {activeBranchId, branches} = normalizeBranches(room, reason);
    const progress = reason === 'running' || reason === 'stopping' ? computeProgress(room) : undefined;
    const activeSpeakers = progress ? active?.batch?.active ?? (active ? [active.speaker] : []) : [];
    return {...result, ...(archive ? {archivedAt: archive.at} : {}), messages, reason, activeBranchId, branches,
        ...(progress ? {progress} : {}),
        speaker: activeSpeakers[0] ?? result.speaker,
        ...(activeSpeakers.length ? {activeSpeakers} : {}),
        ...(chainId ? {chainManaged: true} : {}), activeOperationId: active?.id,
        ...(operationId ? {operationAccepted: room.receipts.includes(operationId)} : {})};
}

function computeProgress(room: RoomRecord): RoomProgress | undefined {
    const run = room.active;
    if (!run) return undefined;
    const visited = [...run.visited];
    if (run.batch) {
        const active = new Set((run.batch.active ?? [run.speaker]).map(key));
        const completed = new Set((run.batch.plan?.entries ?? [])
            .filter(entry => run.batch?.results?.[entry.id]).map(entry => key(entry.speaker)));
        const queued = [run.speaker, ...run.batch.remaining]
            .filter(alias => !active.has(key(alias)) && !completed.has(key(alias)));
        return {
            visited: [...visited, ...(run.batch.plan?.entries ?? [])
                .filter(entry => completed.has(key(entry.speaker))).map(entry => entry.speaker)],
            queued,
            ...(run.batch.synthesizer ? {synthesizer: run.batch.synthesizer} : {}),
            ...(run.synthesizing ? {synthesizing: true} : {}),
        };
    }
    const mode = speakingModeOf(room.settings);
    const seen = new Set([...run.visited.map(key), key(run.speaker)]);
    if (mode === 'moderator') {
        const moderator = findModerator(room.settings);
        const unvisited = room.settings.members
            .filter(member => (!moderator || key(member.alias) !== key(moderator.alias)) && !seen.has(key(member.alias)))
            .map(member => member.alias);
        const queued = moderator && key(run.speaker) !== key(moderator.alias)
            ? [moderator.alias, ...unvisited] : unvisited;
        return {visited, queued};
    }
    const queued = room.settings.members.filter(member => !seen.has(key(member.alias))).map(member => member.alias);
    return {visited, queued};
}

export function changeRoomRecord(request: RoomChange, current?: RoomRecord, targets: RoomTarget[] = [], references?: RoomReferencePreview): RoomRecord {
    if (request.kind === 'archive' || request.kind === 'unarchive') return fail('ROOM_REQUEST_INVALID');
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
    const now = Date.now();
    return {...(room ?? {id: request.roomId, createdAt: now, revision: 0, messages: [], artifacts: [],
        usedTokens: 0, turns: 0, reason: 'ready', receipts: [], activeBranchId: DEFAULT_BRANCH_ID,
        branches: [{id: DEFAULT_BRANCH_ID, name: DEFAULT_BRANCH_ID, createdAt: now, updatedAt: now,
            messageCount: 0, artifactCount: 0, usedTokens: 0, reason: 'ready'}]}), settings};
}

function applyCommand(request: Exclude<RoomChange, {kind: 'save'}>, room: RoomRecord, targets: RoomTarget[], references?: RoomReferencePreview): RoomRecord {
    if (request.kind === 'artifact') {
        if (room.revision !== request.revision) return fail('ROOM_CONFLICT');
        return {...room, artifacts: putArtifact(room.artifacts, artifact(request.name, request.content, 'user'))};
    }
    if (effectiveReason(room) === 'unverified' || request.kind === 'verify') return fail('ROOM_UNVERIFIED');
    if (request.kind === 'pause') {
        if (request.expectedExecutionRef !== undefined && request.expectedExecutionRef !== room.active?.id) return fail('ROOM_CONFLICT');
        return {...room, next: undefined, reason: room.active ? 'stopping' : 'paused'};
    }
    if (request.kind === 'continue') return continueRoom(request, room, targets);
    if (request.kind === 'summarize') return summarizeRoom(request, room, targets);
    if (request.kind !== 'send') return fail('ROOM_REQUEST_INVALID');
    return admitMessage(request, room, targets, references);
}

function verifySpeakers(members: RoomMember[], targets: RoomTarget[]): void {
    for (const member of members) {
        const target = targets.find(item => item.kind === member.target.kind && item.id === member.target.id);
        if (!target) return fail('ROOM_TARGET_UNAVAILABLE');
        if (roomModelUnavailable(target, member.modelId)) return fail('ROOM_MODEL_UNAVAILABLE');
    }
}

function admitMessage(request: Extract<RoomChange, {kind: 'send'}>, room: RoomRecord, targets: RoomTarget[], references?: RoomReferencePreview): RoomRecord {
    const {members: speakers, explicit, synthesizer} = humanSpeakers(room.settings, request.text, request.speaker);
    verifySpeakers(synthesizer ? [...speakers, synthesizer] : speakers, targets);
    const [speaker, ...remaining] = speakers.map(item => item.alias);
    const updated = addMessage(room, request.operationId, 'user', request.text.trim());
    const useBatch = explicit || speakingModeOf(room.settings) === 'parallel';
    const batch = useBatch ? {remaining, context: roomContext(updated, references?.items), synthesizer: synthesizer?.alias} : undefined;
    const next = {id: request.operationId, speaker, visited: [], deadline: 0, batch, references: batch ? undefined : references?.items};
    if (room.active) return {...updated, next, reason: 'stopping'};
    return start(updated, next, 0);
}

function continueRoom(request: Extract<RoomChange, {kind: 'continue'}>, room: RoomRecord, targets: RoomTarget[]): RoomRecord {
    if (room.active) return fail('ROOM_BUSY');
    if (!room.messages.length) return fail('ROOM_MESSAGE_INVALID');
    let member = request.speaker ? findMember(room.settings, request.speaker) : undefined;
    if (request.speaker && !member) return fail('ROOM_MENTION_UNKNOWN');
    if (!member) {
        const lastAi = [...room.messages].reverse().find(item => item.speaker !== 'user')?.speaker;
        const candidate = lastAi ? nextSpeaker(room, lastAi, undefined, [key(lastAi)]) : undefined;
        member = (candidate ? findMember(room.settings, candidate) : undefined)
            ?? findModerator(room.settings)
            ?? room.settings.members[0];
    }
    if (!member) return fail('ROOM_TARGET_UNAVAILABLE');
    verifySpeakers([member], targets);
    return start(room, {id: request.operationId, speaker: member.alias, visited: [], deadline: 0}, 0);
}

function summarizeRoom(request: Extract<RoomChange, {kind: 'summarize'}>, room: RoomRecord, targets: RoomTarget[]): RoomRecord {
    if (room.active) return fail('ROOM_BUSY');
    if (!room.messages.length) return fail('ROOM_MESSAGE_INVALID');
    const member = request.speaker
        ? (findMember(room.settings, request.speaker) ?? fail('ROOM_MENTION_UNKNOWN'))
        : (findModerator(room.settings) ?? room.settings.members[0]);
    if (!member) return fail('ROOM_TARGET_UNAVAILABLE');
    verifySpeakers([member], targets);
    const context = roomContext(room);
    return start(room, {
        id: request.operationId,
        speaker: member.alias,
        visited: [],
        deadline: 0,
        batch: {remaining: [], context},
        synthesizing: true,
    }, 0);
}

function addMessage(room: RoomRecord, id: string, speaker: string, text: string,
    metrics?: Pick<RoomTurnResult, 'durationMs' | 'tokens'>): RoomRecord {
    const message = {id, speaker, text, createdAt: Date.now(),
        ...(metrics?.durationMs !== undefined ? {durationMs: metrics.durationMs} : {}),
        ...(metrics?.tokens !== undefined ? {tokens: metrics.tokens} : {})};
    return {...room, messages: [...room.messages.slice(-79), message]};
}

function start(room: RoomRecord, active: RoomRun, turns: number): RoomRecord {
    const reset = {...room, turns, next: undefined, nativeSession: undefined, nativeReceipt: undefined,
        nativeDispatch: undefined, modelTask: undefined, modelTasks: undefined, errorCode: undefined};
    if (!room.workflowBranchId && room.usedTokens >= room.settings.tokenBudget) return stop(reset, 'budget');
    return {...reset, reason: 'running', active: {...active, deadline: turnDeadline()}, speaker: active.speaker};
}

function stop(room: RoomRecord, reason: RoomView['reason']): RoomRecord {
    return {...room, active: undefined, next: undefined, speaker: undefined, modelTask: undefined,
        modelTasks: undefined, nativeDispatch: undefined, reason};
}

export function settle(room: RoomRecord, scope: RoomScope, result: RoomTurnResult): RoomRecord {
    const run = room.active;
    if (!run || run.id !== scope.operationId) return room;
    const updated = {...room, usedTokens: room.usedTokens + result.tokens, turns: room.turns + 1, nativeSession: result.nativeSession ?? room.nativeSession, errorCode: result.code};
    if (result.reason === 'unverified') return stop(updated, 'unverified');
    if (room.reason === 'stopping') return room.next ? start(updated, room.next, 0) : stop(updated, 'paused');
    const reply = result.text && readReply(result.text, run.speaker);
    const published = reply && (reply.text || reply.artifact) ? publish(updated, run.speaker, reply, result) : updated;
    if (room.workflowBranchId && result.handoff) return stop({...published,handoff:result.handoff},'concluded');
    if (result.reason) return stop(published, result.reason);
    if (!room.workflowBranchId && published.usedTokens >= room.settings.tokenBudget) return stop(published, 'budget');
    if (run.batch) return continueBatch(published, run, run.batch);
    if (reply && reply.done && canConclude(room.settings, run.speaker)) return stop(published, 'concluded');
    if (published.turns >= room.settings.maxTurns) return stop(published, 'turn-limit');
    if (run.synthesizing && !(reply && reply.next) && conclusionPolicyOf(room.settings) !== 'turn-limit-only') return stop(published, 'concluded');
    const visited = [...new Set([...run.visited, key(run.speaker)])];
    const next = nextSpeaker(room, run.speaker, reply ? reply.next : undefined, visited);
    return next ? start(published, {...run, speaker: next, visited, synthesizing: false}, published.turns) : stop(published, 'concluded');
}

export function settleBatch(room: RoomRecord): RoomRecord {
    const run = room.active, batch = run?.batch, plan = batch?.plan;
    if (!run || !batch || !plan) return room;
    const results = plan.entries.map(entry => batch.results?.[entry.id]).filter((item): item is RoomTurnResult => !!item);
    if (results.length !== plan.entries.length) return room;
    const charged = chargeBatch(room, results);
    const terminal = results.find(result => result.reason)?.reason;
    if (terminal === 'unverified') return stop(charged, 'unverified');
    if (room.reason === 'stopping') return room.next ? start(charged, room.next, 0) : stop(charged, 'paused');
    const published = publishBatch(charged, plan.entries, results);
    if (terminal) return stop(published, terminal);
    if (!room.workflowBranchId && published.usedTokens >= room.settings.tokenBudget) return stop(published, 'budget');
    if (plan.terminal) return stop(published, plan.terminal);
    return finishBatch(published, run, batch);
}

function chargeBatch(room: RoomRecord, results: RoomTurnResult[]): RoomRecord {
    const native = [...results].reverse().find(result => result.nativeSession)?.nativeSession;
    const failed = results.find(result => result.reason);
    return {...room,
        usedTokens: room.usedTokens + results.reduce((total, result) => total + result.tokens, 0),
        turns: room.turns + results.length,
        nativeSession: native ?? room.nativeSession,
        errorCode: failed?.code,
    };
}

function publishBatch(room: RoomRecord, entries: RoomBatchEntry[], results: RoomTurnResult[]): RoomRecord {
    let published = room;
    entries.forEach((entry, index) => {
        const result = results[index], reply = result.text && readReply(result.text, entry.speaker);
        if (reply && (reply.text || reply.artifact)) {
            const turn = room.turns - entries.length + index + 1;
            published = publish(published, entry.speaker, reply, result, `${room.active!.id}-${turn}`);
        }
    });
    return published;
}

function finishBatch(room: RoomRecord, run: RoomRun, batch: NonNullable<RoomRun['batch']>): RoomRecord {
    if (!batch.synthesizer) return stop(room, 'concluded');
    if (room.turns >= room.settings.maxTurns) return stop(room, 'turn-limit');
    const context = roomSynthesisContext(room, batch.context, run.id);
    return start(room, {...run, speaker: batch.synthesizer, batch: {remaining: [], context}, synthesizing: true}, room.turns);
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

function publish(room: RoomRecord, speaker: string, reply: ReturnType<typeof readReply>, result: RoomTurnResult,
    messageId?: string): RoomRecord {
    const updated = reply.text
        ? addMessage(room, messageId ?? `${room.active!.id}-${room.turns}`, speaker, reply.text, result)
        : room;
    if (!reply.artifact) return updated;
    if (updated.artifacts.length >= 12 && !updated.artifacts.some(item => item.name === reply.artifact!.name)) return updated;
    return {...updated, artifacts: putArtifact(updated.artifacts, reply.artifact)};
}

export function recordVerified(room: RoomRecord, operationId: string, tokens?: number): RoomRecord {
    const charge = room.active ? tokens ?? Math.max(0, room.settings.tokenBudget - room.usedTokens) : 0;
    return {...stop(room, 'paused'), usedTokens: room.usedTokens + charge, errorCode: undefined,
        receipts: [...room.receipts.slice(-127), operationId]};
}

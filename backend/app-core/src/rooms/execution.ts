import {createModuleLogger} from '@nestos/common';
import {KernelError, KernelErrorCode, type EffectAdapter, type EffectExecutionContext, type Kernel, type SessionHandle} from '@nestos/durable-kernel';
import {sessionDirectoryStorage} from '@nestos/llm-session';
import type {LocalApplicationServices, RoomScope} from '@nestos/app-contracts/services';
import {roomExecutionSession} from './execution-session';
import type {RoomTurnGuard} from './workflow-turn';
import {participantReadTools,workflowTools} from './workflow-tools';
import {roomModelExecution, type RoomModelResult} from './model-execution';
import {roomProgram, type RoomDiscussion, type RoomStep} from './program';
import {fail, findMember} from './rules';
import {settle, settleBatch, turnDeadline} from './state';
import {RoomStore, type NativeReceipt, type RoomBatch, type RoomBatchEntry, type RoomBatchPlan, type RoomRecord} from './store';
import {executeTurn, roomTurnBudget} from './targets';
import {roomErrorCode, setRoomFailure, type RoomTurnResult} from './turn-result';
import type {WorkflowRepositoryFactory} from './workflow-repository';
import type {RoomSpeech} from './speech';

type Services = Parameters<typeof executeTurn>[0] & Pick<LocalApplicationServices, 'vfs'>;
const log = createModuleLogger('room');

export class RoomExecution {
    constructor(private readonly kernel: Kernel, private readonly services: Services,
        private readonly lease: {acquireMetadataLease(id: string): Promise<boolean>; acquireLater(id: string): Promise<boolean>},
        private readonly turnGuard?: (scope:RoomScope,room:RoomRecord,turn:string)=>Promise<RoomTurnGuard>,
        private readonly workflows?:WorkflowRepositoryFactory,private readonly speech?:RoomSpeech) {
        kernel.registerProgram(roomProgram);
        const effect: EffectAdapter<RoomDiscussion, RoomStep> = {
            kind: 'room.advance', version: '1', recoveryPolicy: 'idempotent-retry',
            execute: (request, context) => this.runStep(request, context),
        };
        kernel.registerEffect(effect);
    }

    async admit(scope: RoomScope): Promise<void> {
        const started = performance.now(), id = roomExecutionSession(scope);
        let stage = 'lease';
        try {
            if (!await this.lease.acquireMetadataLease(id)) fail('ROOM_EXECUTION_OWNED');
            stage = 'session';
            const session = await this.session(id);
            if (!await this.lease.acquireLater(id)) fail('ROOM_EXECUTION_OWNED');
            stage = 'submit';
            await this.arm(session, scope);
            log.info('room.discussion', {operationId: scope.operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            log.warn('room.discussion', {operationId: scope.operationId, stage, result: 'failure',
                code: roomErrorCode(error), durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private async arm(session: SessionHandle, scope: RoomScope): Promise<void> {
        let requestId = 'room-discussion-' + scope.operationId;
        for (;;) {
            const task = await session.submit({program: roomProgram.manifest, input: scope, requestId});
            if (!(await task.status()).task.exit) return;
            const room = await (await this.roomStore()).read(scope);
            if (room.receipts.includes(scope.operationId)) return;
            requestId = 'room-discussion-retry-' + task.id;
        }
    }

    private async roomStore(): Promise<RoomStore> {
        return new RoomStore(await this.services.vfs.openFileSystem('/'),this.workflows);
    }

    private async runStep(request: RoomDiscussion, context: EffectExecutionContext): Promise<RoomStep> {
        const started = performance.now();
        try {return await this.advance(request, context);}
        catch (error) {
            log.warn('room.discussion.step', {operationId: request.operationId, stage: request.turn === undefined ? 'read' : 'turn',
                result: 'failure', code: roomErrorCode(error), durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private async session(id: string) {
        const storage = sessionDirectoryStorage(id);
        try {return await this.kernel.openSession(id, storage);}
        catch (error) {
            if (!(error instanceof KernelError) || error.code !== KernelErrorCode.SESSION_NOT_FOUND) throw error;
            try {return await this.kernel.createSession({id, storage});}
            catch {return this.kernel.openSession(id, storage);}
        }
    }

    private async advance(request: RoomDiscussion, context: EffectExecutionContext): Promise<RoomStep> {
        if (context.sessionId !== roomExecutionSession(request)) fail('ROOM_EXECUTION_SCOPE');
        await this.services.projects.get(request.projectId);
        const store = await this.roomStore();
        const room = await store.read(request);
        // The Kernel task can be armed before the room transaction commits.
        if (room.active?.id !== request.operationId) {
            if (room.next?.id === request.operationId || (!room.receipts.includes(request.operationId) && request.step < 80))
                return {kind: 'waiting', retryAt: Date.now() + 250};
            this.speech?.discard(request);
            return {kind: 'done'};
        }
        if (room.reason === 'unverified') {this.speech?.discard(request);return {kind: 'done'};}
        if (request.turn === undefined) return {kind: 'turn', turn: room.turns};
        if (request.turn !== room.turns) return {kind: 'next'};
        return this.runTurn(store, request, room, context.abortSignal);
    }

    private async runTurn(store: RoomStore, request: RoomDiscussion, room: RoomRecord, signal: AbortSignal): Promise<RoomStep> {
        if (room.active?.batch && !room.active.synthesizing) return this.runBatchTurn(store, request, room, signal);
        const started = performance.now(), id = request.operationId + '-' + room.turns;
        const result = await this.executeTurn(store, request, room, id, signal);
        signal.throwIfAborted();
        // Let the child effect use the Kernel's execution slots while this program waits.
        if (result === 'pending') return {kind: 'waiting', retryAt: Date.now() + 500};
        const measured = measureTurn(result, started);
        const settled=await store.update(request, current => {
            if (!current) return fail('ROOM_NOT_FOUND');
            if (current.turns !== request.turn || current.active?.id !== request.operationId) return current;
            if (measured.code === 'ROOM_NATIVE_UNVERIFIED' && current.nativeReceipt)
                return {...current, reason: 'unverified', next: undefined, errorCode: measured.code};
            return settle(current, request, measured);
        });
        this.speech?.settled(request,room.turns,settled.revision);
        log.info('room.turn', {operationId: id, stage: 'settle', result: measured.reason ?? 'success',
            phase: room.active?.synthesizing ? 'synthesis' : 'member',
            code: measured.code, tokens: measured.tokens, durationMs: measured.durationMs});
        return {kind: 'next'};
    }

    private async runBatchTurn(store: RoomStore, request: RoomDiscussion, room: RoomRecord, signal: AbortSignal): Promise<RoomStep> {
        const started = performance.now();
        const complete = await this.executeBatch(store, request, room, signal);
        signal.throwIfAborted();
        if (!complete) return {kind: 'waiting', retryAt: Date.now() + 500};
        const settled = await store.update(request, current => {
            if (!current) return fail('ROOM_NOT_FOUND');
            if (current.turns !== request.turn || current.active?.id !== request.operationId) return current;
            return settleBatch(current);
        });
        this.speech?.settled(request,room.turns,settled.revision);
        log.info('room.batch', {operationId: request.operationId, stage: 'settle', result: settled.reason,
            turns: settled.turns - room.turns, durationMs: Math.round(performance.now() - started)});
        return {kind: 'next'};
    }

    private async executeBatch(store: RoomStore, request: RoomDiscussion, room: RoomRecord, signal: AbortSignal): Promise<boolean> {
        const planned = await this.ensureBatchPlan(store, request, room);
        const stop = new AbortController(), turnSignal = AbortSignal.any([signal, stop.signal]);
        const check = async () => {
            try {if ((await store.read(request)).reason === 'stopping') stop.abort();}
            catch {stop.abort();}
        };
        const timer = setInterval(() => void check(), 250);
        try {
            await check();
            return await this.executeBatchMembers(store, request, planned, turnSignal, signal);
        } finally {clearInterval(timer);}
    }

    private async ensureBatchPlan(store: RoomStore, request: RoomDiscussion, room: RoomRecord): Promise<RoomRecord> {
        if (room.active?.batch?.plan) return room;
        const plan = createBatchPlan(room);
        return store.update(request, current => {
            if (!current?.active?.batch || current.active.id !== request.operationId || current.turns !== room.turns)
                return current ?? fail('ROOM_NOT_FOUND');
            if (current.active.batch.plan) return current;
            const batch = {...current.active.batch, plan};
            batch.active = activeBatchSpeakers(current, batch);
            return {...current, active: {...current.active, batch}};
        });
    }

    private async executeBatchMembers(store: RoomStore, request: RoomDiscussion, room: RoomRecord,
        turnSignal: AbortSignal, lifetime: AbortSignal): Promise<boolean> {
        const batch = room.active!.batch!, plan = batch.plan!;
        const pending = plan.entries.filter(entry => !batch.results?.[entry.id]);
        const connections = pending.filter(entry => findMember(room.settings, entry.speaker)?.target.kind === 'connection');
        if (connections.length) {
            await Promise.all(connections.map(entry => this.executeBatchConnection(store, request, room, entry, turnSignal, lifetime)));
            return false;
        }
        const harness = pending[0];
        if (!harness) return true;
        await this.executeBatchHarness(store, request, room, harness, turnSignal, lifetime);
        return false;
    }

    private async executeBatchConnection(store: RoomStore, request: RoomDiscussion, room: RoomRecord,
        entry: RoomBatchEntry, turnSignal: AbortSignal, lifetime: AbortSignal): Promise<void> {
        const started = performance.now();
        const member = findMember(room.settings, entry.speaker);
        const result = member
            ? await this.executeMember(store, request, room, member, entry.id, turnSignal, lifetime, entry.budget, entry.id)
            : {reason: 'target-unavailable' as const, tokens: 0};
        if (result !== 'pending') await this.recordBatchResult(store, request, room.turns, entry, result, 'connection', started);
    }

    private async executeBatchHarness(store: RoomStore, request: RoomDiscussion, room: RoomRecord,
        entry: RoomBatchEntry, turnSignal: AbortSignal, lifetime: AbortSignal): Promise<void> {
        const started = performance.now();
        const member = findMember(room.settings, entry.speaker);
        const result = member
            ? await this.executeMember(store, request, room, member, entry.id, turnSignal, lifetime, entry.budget)
            : {reason: 'target-unavailable' as const, tokens: 0};
        if (result !== 'pending') await this.recordBatchResult(store, request, room.turns, entry, result, 'harness', started);
    }

    private async recordBatchResult(store: RoomStore, request: RoomDiscussion, turn: number,
        entry: RoomBatchEntry, result: RoomTurnResult, target: 'connection' | 'harness', started: number): Promise<void> {
        const measured = measureTurn(result, started);
        const settled=await store.update(request, current => {
            if (!current) return fail('ROOM_NOT_FOUND');
            if (!current.active?.batch || current.active.id !== request.operationId || current.turns !== turn) return current;
            const batch = current.active.batch;
            if (batch.results?.[entry.id]) return current;
            const next = {...batch, results: {...batch.results, [entry.id]: measured}};
            next.active = activeBatchSpeakers(current, next);
            return {...current, nativeDispatch: current.nativeDispatch === entry.id ? undefined : current.nativeDispatch,
                active: {...current.active, deadline: turnDeadline(), batch: next}};
        });
        this.speech?.settled(request,turn,settled.revision,false);
        log.info('room.batch.member', {operationId: request.operationId, childId: entry.id, stage: 'result',
            result: measured.reason ?? 'success', target, code: measured.code, tokens: measured.tokens,
            durationMs: measured.durationMs});
    }

    private async executeTurn(store: RoomStore, request: RoomDiscussion, room: RoomRecord, id: string, signal: AbortSignal): Promise<RoomModelResult> {
        const member = findMember(room.settings, room.active!.speaker);
        if (!member) return {reason: 'target-unavailable', tokens: 0};
        const stop = new AbortController(), turnSignal = AbortSignal.any([signal, stop.signal]);
        const check = async () => {
            try {if ((await store.read(request)).reason === 'stopping') stop.abort();}
            catch {stop.abort();}
        };
        const timer = setInterval(() => void check(), 1000);
        try {
            await check();
            return await this.executeMember(store, request, room, member, id, turnSignal, signal);
        } finally {clearInterval(timer);}
    }

    private async executeMember(store: RoomStore, request: RoomDiscussion, room: RoomRecord, member: NonNullable<ReturnType<typeof findMember>>,
        id: string, turnSignal: AbortSignal, lifetime: AbortSignal, budgetLimit?: number, childId?: string): Promise<RoomModelResult> {
        const available = Math.min(Math.max(0, room.settings.tokenBudget - room.usedTokens), budgetLimit ?? Number.MAX_SAFE_INTEGER);
        try {
            lifetime.throwIfAborted();
            const guard=room.workflowBranchId ? await this.turnGuard?.(request,room,childId ?? id) : undefined;
            const readOnly=(room.settings.members.find(m=>m.role==='moderator') ?? room.settings.members.at(-1))?.alias!==member.alias && member.role!=='moderator' && !!room.workflowTools;
            const live=room.lifecycleMode==='interactive' && member.target.kind==='connection';
            const tools=live?workflowTools(false,['read_entries','search_blackboard','fetch_blob_lines','commit_blackboard_snapshot']):
                readOnly?discussionReadTools(room):closingTools(room,member.alias,childId);
            const reader=live || readOnly?member.alias:undefined;
            const replyGuard=reader && guard && this.turnGuard?()=>this.turnGuard!(request,room,(childId ?? id)+'-reply'):undefined;
            const index=childId?(room.active?.batch?.plan?.entries.findIndex(entry=>entry.id===childId) ?? 0):0;
            const speechId=`${request.operationId}-${room.turns+index+1}`;
            const watch=this.speech && ((task:Parameters<RoomSpeech['capture']>[3])=>this.speech!.capture(request,room.turns,speechId,task));
            const model = member.target.kind === 'connection'
                ? roomModelExecution(this.kernel, store, request, room.turns, lifetime, childId,tools,guard,reader,replyGuard,watch) : undefined;
            const resumed = await model?.resume(turnSignal);
            if (resumed) return !guard && resumed !== 'pending' && resumed.tokens > available && !resumed.reason ? {...resumed, reason: 'budget'} : resumed;
            if (room.nativeDispatch === id)
                return {reason: 'unverified', tokens: room.nativeReceipt ? 0 : available, code: 'ROOM_NATIVE_UNVERIFIED'};
            await guard?.authorize();
            if (turnSignal.aborted) return {reason: 'paused', tokens: 0};
            let nativeReserved=false;
            const native = {prepare: async (prompt:string,maximum:number) => {
                await guard?.reserve({messages:[{role:'user',content:prompt}],connectionId:member.target.id,model:member.modelId},maximum);
                nativeReserved=!!guard;
                await this.markNative(store, request, room.turns, id);
            },
                record: (receipt: NativeReceipt) => this.recordNative(store, request, room.turns, receipt)};
            const run = room.active!;
            const result=await executeTurn(this.services, request.projectId, room, member, id, turnSignal,
                native, run.batch?.context, run.references, run.synthesizing, model, budgetLimit, guard?.allowance,guard?.discussionContext?.());
            if (nativeReserved && result!=='pending') {
                if (result.reason==='unverified') guard!.uncertain(result);
                else guard!.finish(result.tokens,result);
            }
            return result;
        } catch (error) {
            lifetime.throwIfAborted();
            const code=roomErrorCode(error);
            if (code==='WORKFLOW_RATE_QUEUED') return 'pending';
            const latest = await store.read(request);
            const marker = childId ? latest.modelTasks?.[childId] : latest.modelTask;
            if (marker || latest.nativeDispatch === id)
                return setRoomFailure(error, 'unverified', marker?.reserve ?? 0);
            if (code==='BUDGET_EXCEEDED') return {reason:'budget',tokens:0,code};
            return setRoomFailure(error, turnSignal.aborted ? 'paused' : 'failed', 0);
        }
    }

    private async markNative(store: RoomStore, request: RoomScope, turn: number, id: string): Promise<void> {
        await store.update(request, current => {
            if (!current || current.active?.id !== request.operationId || current.turns !== turn || current.nativeDispatch)
                return fail('ROOM_CONFLICT');
            return {...current, active:{...current.active,deadline:turnDeadline()}, nativeDispatch: id, nativeReceipt: undefined, nativeSession: undefined};
        });
    }

    private async recordNative(store: RoomStore, request: RoomScope, turn: number, receipt: NativeReceipt): Promise<void> {
        await store.update(request, current => {
            if (!current || current.active?.id !== request.operationId || current.turns !== turn) return fail('ROOM_CONFLICT');
            return {...current, nativeReceipt: receipt, nativeSession: {profileId: receipt.profileId, sessionId: receipt.sessionId}};
        });
    }
}

function closingTools(room: RoomRecord, alias: string, childId?: string) {
    if (!room.workflowBranchId || room.lifecycleMode==='interactive' || childId || room.active?.batch && !room.active.synthesizing) return;
    const closer=room.settings.members.find(member=>member.role==='moderator') ?? room.settings.members.at(-1);
    if (alias!==closer?.alias) return;
    return workflowTools(false,room.workflowTools);
}

function discussionReadTools(room: RoomRecord) {
    if (room.workflowParticipantReads===false) return undefined;
    return workflowTools(false,room.workflowTools).filter(tool=>participantReadTools.has(tool.function!.name));
}

function measureTurn(result: RoomTurnResult, started: number): RoomTurnResult {
    return {...result, durationMs: result.durationMs ?? Math.max(0, Math.round(performance.now() - started))};
}

interface PlannedEntry extends RoomBatchEntry {desired: number}

function createBatchPlan(room: RoomRecord): RoomBatchPlan {
    const run = room.active!, batch = run.batch!;
    const aliases = [run.speaker, ...batch.remaining];
    const limited = aliases.slice(0, Math.max(0, room.settings.maxTurns - room.turns));
    let available = room.workflowBranchId ? Number.MAX_SAFE_INTEGER : Math.max(0, room.settings.tokenBudget - room.usedTokens);
    const entries: PlannedEntry[] = [];
    for (const [index, speaker] of limited.entries()) {
        const member = findMember(room.settings, speaker) ?? fail('ROOM_TARGET_UNAVAILABLE');
        const budget = roomTurnBudget(room, member, batch.context);
        if (budget.minimum > available) break;
        entries.push({id: `${run.id}-batch-${index}`, speaker, budget: budget.minimum, desired: budget.desired});
        available -= budget.minimum;
    }
    distributeBatchBudget(entries, available);
    const terminal = entries.length < limited.length ? 'budget'
        : limited.length < aliases.length ? 'turn-limit' : undefined;
    return {entries: entries.map(({desired: _desired, ...entry}) => entry), ...(terminal ? {terminal} : {})};
}

function distributeBatchBudget(entries: PlannedEntry[], available: number): void {
    const ordered=[...entries].sort((a,b)=>(a.desired-a.budget)-(b.desired-b.budget));
    for (const [index,entry] of ordered.entries()) {
        if (available <= 0) return;
        const share=Math.floor(available/(ordered.length-index));
        const extra = Math.min(share, Math.max(0, entry.desired - entry.budget));
        entry.budget += extra;
        available -= extra;
    }
}

function activeBatchSpeakers(room: RoomRecord, batch: RoomBatch): string[] {
    const pending = (batch.plan?.entries ?? []).filter(entry => !batch.results?.[entry.id]);
    const connections = pending.filter(entry => findMember(room.settings, entry.speaker)?.target.kind === 'connection');
    return (connections.length ? connections : pending.slice(0, 1)).map(entry => entry.speaker);
}

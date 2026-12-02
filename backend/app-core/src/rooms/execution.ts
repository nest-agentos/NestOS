import {createModuleLogger} from '@nestos/common';
import {KernelError, KernelErrorCode, type EffectAdapter, type EffectExecutionContext, type Kernel, type SessionHandle} from '@nestos/durable-kernel';
import {sessionDirectoryStorage} from '@nestos/llm-session';
import type {LocalApplicationServices, RoomScope} from '@nestos/app-contracts/services';
import {roomExecutionSession} from './execution-session';
import {roomModelExecution, type RoomModelResult} from './model-execution';
import {roomProgram, type RoomDiscussion, type RoomStep} from './program';
import {fail, findMember} from './rules';
import {settle} from './state';
import {RoomStore, type NativeReceipt, type RoomRecord} from './store';
import {executeTurn} from './targets';
import {roomErrorCode, setRoomFailure} from './turn-result';

type Services = Parameters<typeof executeTurn>[0] & Pick<LocalApplicationServices, 'vfs'>;
const log = createModuleLogger('room');

export class RoomExecution {
    constructor(private readonly kernel: Kernel, private readonly services: Services,
        private readonly lease: {acquireMetadataLease(id: string): Promise<boolean>; acquireLater(id: string): Promise<boolean>}) {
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
        return new RoomStore(await this.services.vfs.openFileSystem('/'));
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
            return {kind: 'done'};
        }
        if (room.reason === 'unverified') return {kind: 'done'};
        if (request.turn === undefined) return {kind: 'turn', turn: room.turns};
        if (request.turn !== room.turns) return {kind: 'next'};
        return this.runTurn(store, request, room, context.abortSignal);
    }

    private async runTurn(store: RoomStore, request: RoomDiscussion, room: RoomRecord, signal: AbortSignal): Promise<RoomStep> {
        const started = performance.now(), id = request.operationId + '-' + room.turns;
        const result = await this.executeTurn(store, request, room, id, signal);
        signal.throwIfAborted();
        // Let the child effect use the Kernel's execution slots while this program waits.
        if (result === 'pending') return {kind: 'waiting', retryAt: Date.now() + 500};
        await store.update(request, current => {
            if (!current) return fail('ROOM_NOT_FOUND');
            if (current.turns !== request.turn || current.active?.id !== request.operationId) return current;
            if (result.code === 'ROOM_NATIVE_UNVERIFIED' && current.nativeReceipt)
                return {...current, reason: 'unverified', next: undefined, errorCode: result.code};
            return settle(current, request, result);
        });
        log.info('room.turn', {operationId: id, stage: 'settle', result: result.reason ?? 'success',
            phase: room.active?.synthesizing ? 'synthesis' : 'member',
            code: result.code, tokens: result.tokens, durationMs: Math.round(performance.now() - started)});
        return {kind: 'next'};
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
        id: string, turnSignal: AbortSignal, lifetime: AbortSignal): Promise<RoomModelResult> {
        const available = Math.max(0, room.settings.tokenBudget - room.usedTokens);
        try {
            lifetime.throwIfAborted();
            const model = member.target.kind === 'connection' ? roomModelExecution(this.kernel, store, request, room.turns, lifetime) : undefined;
            const resumed = await model?.resume(turnSignal);
            if (resumed) return resumed !== 'pending' && resumed.tokens > available && !resumed.reason ? {...resumed, reason: 'budget'} : resumed;
            if (room.nativeDispatch === id)
                return {reason: 'unverified', tokens: room.nativeReceipt ? 0 : available, code: 'ROOM_NATIVE_UNVERIFIED'};
            if (turnSignal.aborted) return {reason: 'paused', tokens: 0};
            const native = {prepare: () => this.markNative(store, request, room.turns, id),
                record: (receipt: NativeReceipt) => this.recordNative(store, request, room.turns, receipt)};
            const run = room.active!;
            return await executeTurn(this.services, request.projectId, room, member, id, turnSignal,
                native, run.batch?.context, run.references, run.synthesizing, model);
        } catch (error) {
            lifetime.throwIfAborted();
            const latest = await store.read(request);
            if (latest.modelTask || latest.nativeDispatch === id)
                return setRoomFailure(error, 'unverified', latest.modelTask?.reserve ?? 0);
            return setRoomFailure(error, turnSignal.aborted ? 'paused' : 'failed', 0);
        }
    }

    private async markNative(store: RoomStore, request: RoomScope, turn: number, id: string): Promise<void> {
        await store.update(request, current => {
            if (!current || current.active?.id !== request.operationId || current.turns !== turn || current.nativeDispatch)
                return fail('ROOM_CONFLICT');
            return {...current, nativeDispatch: id};
        });
    }

    private async recordNative(store: RoomStore, request: RoomScope, turn: number, receipt: NativeReceipt): Promise<void> {
        await store.update(request, current => {
            if (!current || current.active?.id !== request.operationId || current.turns !== turn) return fail('ROOM_CONFLICT');
            return {...current, nativeReceipt: receipt, nativeSession: {profileId: receipt.profileId, sessionId: receipt.sessionId}};
        });
    }
}

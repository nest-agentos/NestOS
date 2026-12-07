import {createModuleLogger} from '@nestos/common';
import {KernelError, KernelErrorCode, type EffectAdapter, type EffectExecutionContext, type Kernel} from '@nestos/durable-kernel';
import {prepareFlowCallTask, submitRun, type DagPluginRegistry} from '@nestos/llm-flow';
import {sessionDirectoryStorage} from '@nestos/llm-session';
import type {LocalApplicationServices, RoomReferencePreview, RoomScope} from '@nestos/app-contracts/services';
import {chainProject, chainUUID, RoomChainStore, type ChainRecord, type ChainStageRecord} from './chain-store';
import {ROOM_CHAIN_CONTINUE, roomChainEffect, roomChainGraph, roomChainPlugin, roomChainProgram, type ChainStep, type ChainStepResult} from './chain-program';
import {roomExecutionSession} from './execution-session';
import type {RoomExecution} from './execution';
import {fail} from './rules';
import {RoomStore, type RoomRecord} from './store';
import {changeRoomRecord, effectiveReason} from './state';
import {listTargets} from './targets';
import {roomErrorCode} from './turn-result';
import {pinRoomChainMember} from './chain-plan';

type Services = Pick<LocalApplicationServices, 'vfs' | 'projects' | 'agentService'>;
type Lease = {acquireMetadataLease(id: string): Promise<boolean>; acquireLater(id: string): Promise<boolean>};
const logger = createModuleLogger('room-chain');
const executionId = (projectId: string, id: string) => roomExecutionSession({projectId, roomId: 'chain:' + id});

export class RoomChainExecution {
    constructor(private readonly kernel: Kernel, private readonly plugins: DagPluginRegistry,
        private readonly services: Services, private readonly rooms: Pick<RoomExecution, 'admit'>, private readonly lease: Lease) {
        plugins.register(roomChainPlugin);
        kernel.registerProgram(roomChainProgram);
        const adapter: EffectAdapter<ChainStep, ChainStepResult> = {...roomChainEffect, recoveryPolicy: 'idempotent-retry',
            execute: (request, context) => this.runStep(request, context)};
        kernel.registerEffect(adapter);
    }
    async submit(projectId: string, record: ChainRecord) {
        const id = executionId(projectId, record.id);
        if (!await this.lease.acquireMetadataLease(id)) return fail('ROOM_EXECUTION_OWNED');
        await this.ensureSession(id);
        if (!await this.lease.acquireLater(id)) return fail('ROOM_EXECUTION_OWNED');
        const spec = roomChainGraph(projectId, record.id, record.plan.map(row => row.title));
        const task = prepareFlowCallTask(spec, undefined, {sessionId: id, roundId: record.id, plugins: this.plugins, contextProgramVersion: '1'});
        task.task.requestId = 'room-chain-' + record.id;
        return {sessionId: id, taskId: (await submitRun(task, {kernel: this.kernel})).root.id};
    }
    async signal(projectId: string, id: string, taskId: string, operationId: string) {
        const sessionId = executionId(projectId, id);
        if (!await this.lease.acquireLater(sessionId)) return fail('ROOM_EXECUTION_OWNED');
        const session = await this.kernel.openSession(sessionId);
        await (await session.attachTask(taskId)).signal({type: ROOM_CHAIN_CONTINUE}, {requestId: operationId});
    }
    async terminalError(projectId: string, run: ChainRecord): Promise<string | undefined> {
        if (!run.rootTaskId || run.stages.every(stage => stage.board) || run.stages.some(stage => stage.status === 'blocked')) return;
        const root = await this.kernel.task(executionId(projectId, run.id), run.rootTaskId);
        if (root.exit && root.exit.status !== 'succeeded') {
            const code = roomErrorCode(root.exit.error);
            return code === 'ROOM_FAILED' ? 'ROOM_CHAIN_FLOW_STOPPED' : code;
        }
    }
    private async ensureSession(id: string) {
        const storage = sessionDirectoryStorage(id);
        try {await this.kernel.openSession(id, storage);}
        catch (error) {
            if (!(error instanceof KernelError) || error.code !== KernelErrorCode.SESSION_NOT_FOUND) throw error;
            try {await this.kernel.createSession({id, storage});}
            catch {await this.kernel.openSession(id, storage);}
        }
    }
    private async runStep(request: ChainStep, context: EffectExecutionContext): Promise<ChainStepResult> {
        const {projectId, id, stage} = request, started = performance.now();
        try {
            if (typeof projectId !== 'string' || typeof id !== 'string' || !chainProject.test(projectId) || !chainUUID.test(id)
                || !Number.isSafeInteger(stage) || stage < 0 || context.sessionId !== executionId(projectId, id))
                return fail('ROOM_CHAIN_SCOPE');
            await this.services.projects.get(projectId);
            const fs = await this.services.vfs.openFileSystem('/');
            return await this.advance(new RoomChainStore(fs, projectId), new RoomStore(fs), request, context.taskId);
        } catch (error) {
            logger.warn('room-chain.stage', {operationId: typeof id === 'string' && chainUUID.test(id) ? id : undefined,
                stage: Number.isSafeInteger(stage) && stage >= 0 && stage < 8 ? stage : undefined, result: 'failure', code: roomErrorCode(error),
                durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
    private async advance(store: RoomChainStore, rooms: RoomStore, {id, projectId, stage}: ChainStep, taskId: string): Promise<ChainStepResult> {
        const run = await store.read(id), current = run.stages[stage];
        if (!current || run.stages.slice(0, stage).some(row => !row.board)) return fail('ROOM_CHAIN_STAGE_ORDER');
        if (current.taskId && current.taskId !== taskId) return fail('ROOM_CHAIN_STAGE_OWNER');
        if (current.board) return {board: current.board};
        if (current.status === 'blocked') return fail(current.errorCode ?? 'ROOM_CHAIN_BLOCKED');
        if (run.plan[stage]!.checkpoint && !current.approved) {
            await patchStage(store, id, stage, row => row.status === 'waiting' ? row : {...row, taskId, status: 'waiting'});
            return {retryAt: Date.now() + 30_000, gate: true};
        }
        await patchStage(store, id, stage, row => row.status === 'running' ? row : {...row, taskId, status: 'running'});
        const scope = {projectId, roomId: current.roomId, operationId: current.operationId};
        const room = await this.discuss(store, rooms, run, stage, scope).catch(error => {
            const code = roomErrorCode(error);
            if (['ROOM_TARGET_UNAVAILABLE', 'ROOM_CHAIN_MODEL_UNAVAILABLE', 'ROOM_CHAIN_BINDING_CHANGED'].includes(code))
                return this.block(store, run, stage, code);
            throw error;
        });
        const reason = effectiveReason(room);
        if (reason === 'running' || reason === 'stopping') return {retryAt: Date.now() + 750};
        if (reason === 'concluded' || reason === 'turn-limit') return this.publish(store, run, stage, room);
        return this.block(store, run, stage, room.errorCode ?? 'ROOM_CHAIN_' + reason.toUpperCase().replaceAll('-', '_'));
    }
    private async discuss(store: RoomChainStore, rooms: RoomStore, run: ChainRecord, stage: number, scope: RoomScope) {
        const save = {...scope, operationId: run.stages[stage]!.roomId, kind: 'save' as const, revision: 0, settings: run.plan[stage]!.settings};
        const room = await rooms.find(scope) ?? await rooms.update(scope, before => {
            if (before && before.chainId !== run.id) return fail('ROOM_CHAIN_SCOPE');
            return before ?? {...changeRoomRecord(save), chainId: run.id};
        }, true);
        if (room.chainId !== run.id) return fail('ROOM_CHAIN_SCOPE');
        if (room.receipts.includes(scope.operationId)) return room;
        const [targets, references] = await Promise.all([listTargets(this.services, scope.projectId), stageReferences(store, run, stage)]);
        for (const [index, member] of room.settings.members.entries()) {
            const {display} = pinRoomChainMember(member, targets);
            if (display.providerId !== run.plan[stage]!.targets[index]?.providerId) return fail('ROOM_CHAIN_BINDING_CHANGED');
        }
        const send = {...scope, kind: 'send' as const, text: 'Answer the original request supplied in references. If there are previous blackboards, use them as evidence. Publish the handoff as a blackboard artifact.'};
        changeRoomRecord(send, room, targets, references);
        await this.rooms.admit(scope);
        return rooms.update(scope, before => {
            if (before?.chainId !== run.id) return fail('ROOM_CHAIN_SCOPE');
            return changeRoomRecord(send, before, targets, references);
        });
    }
    private async publish(store: RoomChainStore, run: ChainRecord, stage: number, room: RoomRecord): Promise<ChainStepResult> {
        const answer = room.messages.filter(row => row.speaker !== 'user').at(-1)?.text;
        const text = room.artifacts.length ? room.artifacts.map(row => `## ${row.name}\n\n${row.content}`).join('\n\n') : answer;
        if (!text?.trim()) return this.block(store, run, stage, 'ROOM_CHAIN_BOARD_REQUIRED');
        const digest = await store.writeArtifact(run.id, text);
        const board = {digest, bytes: new TextEncoder().encode(text).byteLength};
        await patchStage(store, run.id, stage, row => row.board ? row : {...row, board, status: 'completed'});
        logger.info('room-chain.stage', {operationId: run.id, stage, result: 'published', artifactBytes: board.bytes,
            durationMs: Date.now() - (room.createdAt ?? Date.now())});
        return {board};
    }
    private async block(store: RoomChainStore, run: ChainRecord, stage: number, code: string): Promise<never> {
        await patchStage(store, run.id, stage, row => ({...row, status: 'blocked', errorCode: code}));
        return fail(code);
    }
}

export async function patchStage(store: RoomChainStore, id: string, index: number, patch: (row: ChainStageRecord) => ChainStageRecord) {
    return store.update(id, run => {
        const row = run?.stages[index];
        if (!run || !row) return fail('ROOM_CHAIN_STAGE_INVALID');
        const next = patch(row);
        if (next === row) return run;
        const stages = [...run.stages]; stages[index] = next;
        return {...run, stages};
    });
}

async function stageReferences(store: RoomChainStore, run: ChainRecord, stage: number): Promise<RoomReferencePreview> {
    const prior = run.stages.slice(0, stage).map(row => ({digest: row.board!.digest, title: row.title, limit: 1600}));
    const files = [{digest: run.inputDigest, title: 'Original request', limit: 4500}, ...prior];
    const items = await Promise.all(files.map(async ({digest, title, limit}) => {
        const markdown = await store.artifact(run.id, digest);
        return {reference: {kind: 'artifact' as const, id: digest}, title,
            markdown: markdown.slice(0, limit), truncated: markdown.length > limit};
    }));
    return {digest: run.digest, items};
}

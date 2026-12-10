import {createModuleLogger} from '@nestos/common';
import {FlowCommand} from '@nestos/llm-flow/contracts';
import type {LocalApplicationServices, RoomChainChange, RoomChainRead, RoomChainReadResult, RoomChainScope, RoomChainSummary} from '@nestos/app-contracts/services';
import {chainIdFor, chainProject, chainSummary, chainUUID, RoomChainStore, type ChainRecord} from './chain-store';
import {confirmRoomChain} from './chain-plan';
import {patchStage, type RoomChainExecution} from './chain-execution';
import {fail} from './rules';
import {roomErrorCode} from './turn-result';

type Services = Pick<LocalApplicationServices, 'vfs' | 'projects' | 'agentService' | 'commandBus'>;
const log = createModuleLogger('room-chain');

export class RoomChains {
    constructor(private readonly services: Services, private readonly execution: Pick<RoomChainExecution, 'submit' | 'signal' | 'terminalError'>, private readonly requireAccess?: () => void) {}

    read(request: RoomChainRead): Promise<RoomChainReadResult> {
        return this.logged(request, async store => {
            if (request.kind === 'list') return {kind: 'list', runs: await store.list()};
            if (request.kind === 'preview') return {kind: 'preview', confirmation: await confirmRoomChain(this.services, request, request.plan)};
            if (request.kind === 'read') return {kind: 'read', run: await this.readRun(store, request.projectId, request.id)};
            if (request.kind !== 'artifact') return fail('ROOM_CHAIN_INVALID');
            const run = await store.read(request.id);
            const digest = request.stage === undefined ? run.inputDigest : run.stages[request.stage]?.board?.digest;
            const offset = request.offset ?? 0;
            if (!digest || !Number.isSafeInteger(offset) || offset < 0) return fail('ROOM_CHAIN_ARTIFACT_NOT_FOUND');
            const text = await store.artifact(run.id, digest), end = offset + 16_000;
            return {kind: 'artifact', text: text.slice(offset, end), ...(end < text.length ? {nextOffset: end} : {})};
        });
    }
    private async readRun(store: RoomChainStore, projectId: string, id: string): Promise<RoomChainSummary> {
        const run = await store.read(id), summary = chainSummary(run);
        const failure = await this.execution.terminalError(projectId, run);
        const unfinished = failure && summary.stages.find(stage => stage.status !== 'completed');
        if (unfinished && failure) Object.assign(unfinished, {status: 'blocked', errorCode: failure});
        return summary;
    }
    change(request: RoomChainChange): Promise<RoomChainSummary> {
        return this.logged(request, async store => {
            if (request.kind === 'start') return this.start(store, request);
            if (request.kind !== 'continue' || !Number.isSafeInteger(request.stage) || request.stage < 0) return fail('ROOM_CHAIN_INVALID');
            const run = await store.read(request.id), stage = run.stages[request.stage];
            if (!run.rootTaskId && request.stage === 0) return this.launch(store, request.projectId, run);
            if (!stage?.taskId || (!stage.approved && stage.status !== 'waiting')) return fail('ROOM_CHAIN_NOT_WAITING');
            if (stage.status !== 'waiting') return chainSummary(run);
            await patchStage(store, run.id, request.stage, row => row.approved ? row : {...row, approved: true});
            await this.execution.signal(request.projectId, run.id, stage.taskId, request.operationId).catch(error => {
                if (roomErrorCode(error) !== 'TASK_TERMINAL') throw error;
            });
            return chainSummary(await store.read(run.id));
        });
    }
    private async start(store: RoomChainStore, request: Extract<RoomChainChange, {kind: 'start'}>): Promise<RoomChainSummary> {
        if (typeof request.digest !== 'string' || !/^[a-f0-9]{64}$/.test(request.digest)) return fail('ROOM_CHAIN_INVALID');
        const {id, projectId} = request;
        const existing = await store.find(id);
        if (existing) {
            if (existing.digest !== request.digest) return fail('ROOM_CHAIN_CONFIRMATION_CHANGED');
            return this.launch(store, projectId, existing);
        }
        const confirmation = await confirmRoomChain(this.services, request, request.plan);
        if (confirmation.digest !== request.digest) return fail('ROOM_CHAIN_CONFIRMATION_CHANGED');
        const inputDigest = await store.writeArtifact(id, request.plan.input);
        const record = await store.update(id, before => {
            if (before && before.digest !== request.digest) return fail('ROOM_CHAIN_CONFIRMATION_CHANGED');
            return before ?? {id, title: request.plan.title.trim(), digest: confirmation.digest, inputDigest,
                updatedAt: Date.now(), plan: confirmation.stages, stages: confirmation.stages.map(({title}, stage) =>
                    ({title, status: 'pending', roomId: chainIdFor(id, 'room:' + stage), operationId: chainIdFor(id, 'send:' + stage)}))};
        }, true);
        return this.launch(store, projectId, record);
    }
    private async launch(store: RoomChainStore, projectId: string, record: ChainRecord): Promise<RoomChainSummary> {
        if (record.stages.some(row => row.status === 'blocked') || record.stages.every(row => row.board)) return chainSummary(record);
        const {sessionId, taskId} = await this.execution.submit(projectId, record);
        await this.services.commandBus.execute(FlowCommand.RunResume, {sessionId, taskId});
        return chainSummary(await store.update(record.id, current => {
            if (!current) return fail('ROOM_CHAIN_NOT_FOUND');
            return current.rootTaskId === taskId ? current : {...current, rootTaskId: taskId};
        }));
    }
    private async logged<T>(request: RoomChainScope & {kind: string}, run: (store: RoomChainStore) => Promise<T>): Promise<T> {
        const started = performance.now(), operationId = request?.operationId;
        const fields = () => ({operationId: typeof operationId === 'string' && chainUUID.test(operationId) ? operationId : undefined,
            stage: typeof request?.kind === 'string' && /^(list|read|preview|artifact|start|continue)$/.test(request.kind) ? request.kind : 'validate',
            durationMs: Math.round(performance.now() - started)});
        try {
            if (!request || typeof request.projectId !== 'string' || !chainProject.test(request.projectId)
                || typeof operationId !== 'string' || !chainUUID.test(operationId)) return fail('ROOM_CHAIN_INVALID');
            this.requireAccess?.();
            await this.services.projects.get(request.projectId);
            const result = await run(new RoomChainStore(await this.services.vfs.openFileSystem('/'), request.projectId));
            log.debug('room-chain.request', {...fields(), result: 'success'});
            return result;
        } catch (error) {
            log.warn('room-chain.request', {...fields(), result: 'failure', code: roomErrorCode(error)});
            throw error;
        }
    }
}

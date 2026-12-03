import {bindCapabilities, type Kernel, type TaskHandle} from '@nestos/durable-kernel';
import type {DurableChatOutput, DurableProgramInput} from '@nestos/llm-tasks';
import type {RoomScope} from '@nestos/app-contracts/services';
import type {RoomStore} from './store';
import type {RoomTurnResult} from './turn-result';
import {roomExecutionSession} from './execution-session';

type Prompt = Pick<DurableProgramInput, 'connectionId' | 'model' | 'messages' | 'maxTokens' | 'thinking' | 'reasoningEffort'>;
type Task = TaskHandle<DurableChatOutput>;
export type RoomModelResult = RoomTurnResult | 'pending';

export interface RoomModelExecution {
    resume(signal: AbortSignal): Promise<RoomModelResult | undefined>;
    run(prompt: Prompt, reserve: number, signal: AbortSignal): Promise<RoomModelResult>;
}

export function roomModelExecution(kernel: Kernel, store: RoomStore, scope: RoomScope, turn: number,
    lifetime: AbortSignal, childId?: string): RoomModelExecution {
    const sessionId = roomExecutionSession(scope), roundId = childId ?? scope.operationId + '-' + turn;
    const marker = () => store.read(scope).then(room => {
        if (room.active?.id !== scope.operationId || room.turns !== turn) return undefined;
        return childId ? room.modelTasks?.[childId] : room.modelTask;
    });
    return {
        async resume(signal) {
            const saved = await marker();
            if (!saved) return undefined;
            const task = await kernel.attachTask<DurableChatOutput>(sessionId, saved.id);
            return execute(task, saved.connectionId, saved.reserve, saved.startedAt, signal, lifetime);
        },
        async run(prompt, reserve, signal) {
            signal.throwIfAborted();
            const session = await kernel.openSession(sessionId);
            const input: DurableProgramInput = {...prompt, sessionId, roundId, timeoutMs: 120_000, stream: false,
                webSearch: false, llmRetry: {retries: 0, backoffMs: 0}};
            const startedAt = Date.now();
            const task = await session.submit<DurableProgramInput, DurableChatOutput>({
                program: {kind: 'llm.chat', version: '1'}, requestId: 'room-model-' + roundId, deferStart: true, input,
            });
            // Persist the task identity before granting the model capability.
            await store.update(scope, current => {
                if (!current || current.active?.id !== scope.operationId || current.turns !== turn) throw new Error('ROOM_CONFLICT');
                const saved = {id: task.id, connectionId: prompt.connectionId, reserve, startedAt};
                if (!childId) return current.modelTask ? current : {...current, modelTask: saved};
                if (current.modelTasks?.[childId]) return current;
                return {...current, modelTasks: {...current.modelTasks, [childId]: saved}};
            });
            return execute(task, prompt.connectionId, reserve, startedAt, signal, lifetime);
        },
    };
}

async function execute(task: Task, connectionId: string, reserve: number, startedAt: number | undefined,
    signal: AbortSignal, lifetime: AbortSignal): Promise<RoomModelResult> {
    lifetime.throwIfAborted();
    const {task: snapshot} = await task.status();
    const effects = Object.values(snapshot.effects);
    if (effects.some(effect => effect.status === 'indeterminate'))
        return withMetrics({reason: 'unverified', code: 'ROOM_MODEL_UNVERIFIED', tokens: reserve}, startedAt);
    if (snapshot.exit) {
        if (effects.some(effect => effect.cleanupPending || effect.status === 'leased')) return 'pending';
        if (snapshot.exit.status === 'cancelled')
            return withMetrics({reason: 'paused', tokens: effects.length ? reserve : 0}, startedAt);
        if (snapshot.exit.status === 'succeeded' && snapshot.exit.output)
            return withMetrics(modelResult(snapshot.exit.output as DurableChatOutput, reserve), startedAt);
        return withMetrics({reason: 'failed', code: snapshot.exit.error?.code ?? 'ROOM_MODEL_FAILED',
            tokens: effects.length ? reserve : 0}, startedAt);
    }
    if (signal.aborted) await task.cancel(undefined, {requestId: 'room-pause'});
    else if (snapshot.status === 'created')
        await bindCapabilities(task, [{kind: 'llm', uri: 'llm://' + connectionId, rights: ['execute', 'write'], signalKey: 'llmHandleId'}],
            async () => signal.throwIfAborted());
    return 'pending';
}

function withMetrics(result: RoomTurnResult, startedAt = Date.now()): RoomTurnResult {
    return {...result, durationMs: Math.max(0, Date.now() - startedAt)};
}

function modelResult(output: DurableChatOutput, reserve: number): RoomTurnResult {
    const text = typeof output.message.content === 'string' ? output.message.content.trim() : undefined;
    const {total_tokens: total, prompt_tokens: input, completion_tokens: completion} = output.usage;
    const count = total ?? (input !== undefined && completion !== undefined ? input + completion : 0);
    const measured = Number.isSafeInteger(count) && count > 0;
    if (output.finishReason === 'length') return {reason: 'failed', code: 'ROOM_OUTPUT_LIMIT', tokens: measured ? count : reserve};
    if (!measured) return {text, reason: 'usage-unavailable', tokens: reserve};
    return text ? {text, tokens: count} : {reason: 'failed', code: 'ROOM_OUTPUT_EMPTY', tokens: count};
}

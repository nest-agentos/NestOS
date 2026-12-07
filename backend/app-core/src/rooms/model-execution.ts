import {bindCapabilities, type Kernel, type TaskHandle} from '@nestos/durable-kernel';
import type {DurableChatOutput, DurableProgramInput} from '@nestos/llm-tasks';
import type {RoomScope} from '@nestos/app-contracts/services';
import type {RoomStore} from './store';
import {roomErrorCode,workflowAuthorizationErrors,type RoomTurnResult} from './turn-result';
import type {RoomTurnGuard} from './workflow-turn';
import {roomExecutionSession} from './execution-session';

type Prompt = Pick<DurableProgramInput, 'connectionId' | 'model' | 'messages' | 'temperature' | 'maxTokens' | 'thinking' | 'reasoningEffort'>;
type Task = TaskHandle<DurableChatOutput>;
export type RoomModelResult = RoomTurnResult | 'pending';

export interface RoomModelExecution {
    responseTools?: DurableProgramInput['responseTools'];
    resume(signal: AbortSignal): Promise<RoomModelResult | undefined>;
    run(prompt: Prompt, reserve: number, signal: AbortSignal): Promise<RoomModelResult>;
}

export function roomModelExecution(kernel: Kernel, store: RoomStore, scope: RoomScope, turn: number,
    lifetime: AbortSignal, childId?: string, responseTools?: DurableProgramInput['responseTools'],guard?:RoomTurnGuard,reader?:string): RoomModelExecution {
    const sessionId = roomExecutionSession(scope), roundId = childId ?? scope.operationId + '-' + turn;
    const marker = () => store.read(scope).then(room => {
        if (room.active?.id !== scope.operationId || room.turns !== turn) return undefined;
        return childId ? room.modelTasks?.[childId] : room.modelTask;
    });
    return {responseTools,
        async resume(signal) {
            const saved = await marker();
            if (!saved) return undefined;
            const task = await kernel.attachTask<DurableChatOutput>(sessionId, saved.id);
            return execute(task, saved.connectionId, saved.reserve, saved.startedAt, signal, lifetime,guard,reader);
        },
        async run(prompt, reserve, signal) {
            signal.throwIfAborted();
            const session = await kernel.openSession(sessionId);
            const overhead=reserve-(prompt.maxTokens ?? 0);
            reserve=guard?.allowance(overhead+1,reserve) ?? reserve;
            const input: DurableProgramInput = {...prompt,maxTokens:reserve-overhead, ...(responseTools ? {responseTools} : {}), sessionId, roundId, timeoutMs: 120_000, stream: false,
                webSearch: false, llmRetry: {retries: 0, backoffMs: 0}};
            await guard?.reserve(input,reserve);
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
            return execute(task, prompt.connectionId, reserve, startedAt, signal, lifetime,guard,reader);
        },
    };
}

async function execute(task: Task, connectionId: string, reserve: number, startedAt: number | undefined,
    signal: AbortSignal, lifetime: AbortSignal,guard?:RoomTurnGuard,reader?:string): Promise<RoomModelResult> {
    lifetime.throwIfAborted();
    const {task: snapshot} = await task.status();
    const effects = Object.values(snapshot.effects);
    const finish=(result:RoomTurnResult)=>{
        const output=snapshot.exit?.output ?? result;
        if (result.reason==='unverified') guard?.uncertain(output);
        else guard?.finish(result.tokens,output);
        return withMetrics(result,startedAt);
    };
    if (effects.some(effect=>effect.status==='indeterminate')) return finish({reason:'unverified',code:'ROOM_MODEL_UNVERIFIED',tokens:reserve});
    if (snapshot.exit) {
        if (effects.some(effect => effect.cleanupPending || effect.status === 'leased')) return 'pending';
        if (snapshot.exit.status==='cancelled') {
            const denied=snapshot.exit.error?.message?.match(/^workflow admission: ([A-Z][A-Z_0-9]{0,79})$/)?.[1];
            return finish({reason:denied ? 'failed' : 'paused',code:denied,tokens:effects.length ? reserve : 0});
        }
        if (snapshot.exit.status==='succeeded' && snapshot.exit.output) {
            const result=finish(modelResult(snapshot.exit.output as DurableChatOutput,reserve,!!(snapshot.input as DurableProgramInput).responseTools?.length));
            if (reader && guard && result.handoff) return {tokens:result.tokens,text:await guard.memberReads(reader,result.handoff)};
            return result;
        }
        const code=snapshot.exit.error?.code ?? 'ROOM_MODEL_FAILED';
        return finish({reason:'failed',code,tokens:effects.length && !workflowAuthorizationErrors.has(code) ? reserve : 0});
    }
    if (signal.aborted) await task.cancel(undefined,{requestId:'room-pause'});
    else if (snapshot.status==='created') {
        let denied:string|undefined;
        try {
            await bindCapabilities(task,[{kind:'llm',uri:'llm://'+connectionId,rights:['execute','write'],signalKey:'llmHandleId'}],
                async()=>{
                    signal.throwIfAborted();
                    try {await guard?.authorize();} catch (error) {denied=roomErrorCode(error);throw error;}
                });
        } catch (error) {
            if (!denied) throw error;
            await task.cancel('workflow admission: '+denied,{requestId:'workflow-admission-stopped'});
            return 'pending';
        }
    }
    return 'pending';
}

function withMetrics(result: RoomTurnResult, startedAt = Date.now()): RoomTurnResult {
    return {...result, durationMs: Math.max(0, Date.now() - startedAt)};
}

function modelResult(output: DurableChatOutput, reserve: number, acceptsTools:boolean): RoomTurnResult {
    const text = typeof output.message.content === 'string' ? output.message.content.trim() : undefined;
    const {total_tokens: total, prompt_tokens: input, completion_tokens: completion} = output.usage;
    const count = total ?? (input !== undefined && completion !== undefined ? input + completion : 0);
    const measured = Number.isSafeInteger(count) && count > 0;
    if (output.finishReason === 'length') return {reason: 'failed', code: 'ROOM_OUTPUT_LIMIT', tokens: measured ? count : reserve};
    if (!measured) return {text, reason: 'usage-unavailable', tokens: reserve};
    if (acceptsTools && output.message.tool_calls?.length) return {handoff:output.message,tokens:count,reason:'concluded'};
    return text ? {text, tokens: count} : {reason: 'failed', code: 'ROOM_OUTPUT_EMPTY', tokens: count};
}

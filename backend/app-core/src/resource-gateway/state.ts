import {sha256HexSync, randomUUID} from '@nestos/common';
import {KernelErrorCode, type EffectSessionState, type JsonValue} from '@nestos/durable-kernel';
import {deny, type ResourceContext} from './contracts';

export type Input = Record<string, unknown>;

/** Reuse the Session metadata lease and prepare storage before recovery of a new draft. */
export async function prepareJournal(context:ResourceContext) {
    const {runtime,sessionId,userId,branch}=context;
    if (!runtime.superadmin) deny();
    await runtime.superadmin.prepareResourceJournal(userId,sessionId,branch);
    if (!await runtime.prepareSession?.(sessionId)) deny('RESOURCE_SESSION_READ_ONLY');
    await context.verify();
}
export function operationKey(context: ResourceContext, supplied?: unknown) {
    const key = supplied ?? randomUUID();
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(key)) deny('INVALID_OPERATION_ID');
    const {userId, grantId, sessionId, branch} = context;
    return 'mcp-' + sha256HexSync(JSON.stringify([userId, grantId, sessionId, branch, key])).slice(0, 32);
}

/** Only host-generated mail intents are shared with the confirmation service. */
export function scopedState(context: ResourceContext): EffectSessionState {
    const kernel = context.runtime.kernel.kernel, {sessionId, grantId} = context;
    const keyFor = (key: string) => /^mail\.(?:google|archive)\.intent\.[a-f0-9]{32}$/.test(key)
        ? key : 'mcp.' + grantId + '.' + key;
    return {
        async get<T extends JsonValue>(key: string) {
            context.signal.throwIfAborted();
            return (await kernel.inspectSession(sessionId)).getShared<T>(keyFor(key));
        },
        async set(key, value, expectedVersion, history) {
            await context.verify();
            return kernel.setShared(sessionId, keyFor(key), value, {expectedVersion, history});
        },
    };
}

export function immutableState(context: ResourceContext) {
    const state = scopedState(context);
    const load = async (key: string) => (await state.get<string>(key))?.value;
    async function create(key: string, value: string) {
        try {return (await state.set(key, value, null, 'latest')).value;}
        catch (error) {
            if ((error as {code?: string}).code !== KernelErrorCode.CONFLICT) throw error;
            const existing = await load(key);
            if (existing === undefined) throw error;
            return existing;
        }
    }
    return {load, create, authorize: context.verify};
}

type Tracking=import('../session/analysis-batch').AnalysisTracking;
export function trackAnalysis(context: ResourceContext & Tracking): Tracking {
    return {
        onBatchProgress:context.onBatchProgress,
        async onPlan(plan) {
            const {taskId,batchId}=plan;
            const saved = await immutableState(context).create('batch.index.' + taskId, batchId);
            if (saved !== batchId) deny('SESSION_BATCH_CONFLICT');
            await context.onPlan?.(plan);
        },
        async onChild({taskId, batchId}, child) {
            await context.auditChild?.(taskId, batchId, child);
        },
    };
}

export async function claim(context: ResourceContext, operationId: string, name: string, args: Input) {
    const digest = sha256HexSync(JSON.stringify([name, Object.entries(args).sort(([a], [b]) => a.localeCompare(b))]));
    const stored = await immutableState(context).create('operation.' + operationId, digest);
    if (stored !== digest) deny('RESOURCE_OPERATION_CONFLICT');
}

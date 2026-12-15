import type { LLMLogSink } from '@nestos/driver-llm/contracts';
import { silentAdapterLog } from '../ports/diagnostics';
import { assertEffectGrant } from '@nestos/durable-kernel';
import type { ISkillService } from '@nestos/tools/contracts';
import type { IToolService, ToolInvokeResult } from '@nestos/tools/contracts';
import type { EffectAdapter, EffectExecutionContext, EffectReconcileResult } from '@nestos/durable-kernel';
import { forgetLoadedSkill, rollbackFailedLoad } from '../skill/loaded-state';
import { InFlightEffects } from './in-flight';

type ToolSource = IToolService | ((context: EffectExecutionContext, request: ToolCallEffectRequest) => IToolService | Promise<IToolService>);
/** Live Skill state used to undo a load whose identity write failed. */
export type SkillLoadTracker = Pick<ISkillService, 'getLoadedSkills' | 'unloadSkill'>;

/** Host tools requiring Kernel-owned execution identity rather than model arguments. */
export interface EffectToolBinding {
    /** The binding journals each sub-operation and reattaches by durable effect identity. */
    replaySafe?: boolean;
    meta: import('@nestos/tools/contracts').ToolMeta;
    definition: import('@nestos/tools/contracts').ToolDefinition;
    invoke(args: Record<string, unknown>, context: EffectExecutionContext & Pick<import('@nestos/tools/contracts').ToolInvokeRequest, 'onProgress'>): Promise<string>;
}

export interface ToolCallEffectRequest {
    toolVersion?: string;
    resultMode?: 'structured';
    callId?: string;
    resourceHandleId: string;
    toolId: string;
    args: Record<string, unknown>;
    cwd?: string;
    timeoutMs?: number;
}

export class ToolCallEffectAdapter implements EffectAdapter<ToolCallEffectRequest, ToolInvokeResult> {
    readonly kind = 'tool.call';
    readonly version = '1';
    failureOutcome(error: unknown): 'indeterminate' | 'failed' {
        return /^TOOL_WORKER_(EXITED|DISCONNECTED|START_FAILED)$/.test(String((error as {code?: unknown})?.code)) ? 'indeterminate' : 'failed';
    }
    private readonly inFlight = new InFlightEffects();

    constructor(
        private readonly service: ToolSource,
        private readonly onSkillLoaded?: (skillId: string, context: EffectExecutionContext) => void | ToolInvokeResult['skillContext'] | Promise<void | ToolInvokeResult['skillContext']>,
        private readonly resolveSkillTracker?: (context: EffectExecutionContext) => Promise<SkillLoadTracker | undefined>,
        private readonly effectTools: EffectToolBinding[] = [],
        private readonly log: LLMLogSink = silentAdapterLog,
    ) {}

    async execute(request: ToolCallEffectRequest, context: EffectExecutionContext): Promise<ToolInvokeResult> {
        return this.inFlight.track(context, this.run(request, context));
    }

    executeWithOutputAdmission(request: ToolCallEffectRequest, context: EffectExecutionContext,
        admit: import('@nestos/tools/contracts').ToolInvokeRequest['admitOutput']): Promise<ToolInvokeResult> {
        return this.inFlight.track(context, this.run(request, context, admit));
    }

    /** The Kernel aborts the signal first; waiting for the invoke confirms the tool stopped. */
    async cancel(_request: ToolCallEffectRequest, context: EffectExecutionContext): Promise<void> {
        await this.inFlight.confirmStopped(context);
    }

    private async run(request: ToolCallEffectRequest, context: EffectExecutionContext,
        admitOutput?: import('@nestos/tools/contracts').ToolInvokeRequest['admitOutput']): Promise<ToolInvokeResult> {
        const started = Date.now();
        try {
            const result = await this.invoke(request, context, admitOutput);
            this.diagnostic(request, context, started, result.success ? 'success' : 'failure',
                result.success ? undefined : result.errorCode ?? 'TOOL_RESULT_FAILED');
            return result;
        }
        catch (error) {
            this.diagnostic(request, context, started, 'failure', context.abortSignal.aborted ? 'CANCELLED' : toolErrorCode(error));
            throw error;
        }
    }

    private diagnostic(request: ToolCallEffectRequest, context: EffectExecutionContext, started: number,
        result: 'success' | 'failure', errorCategory?: string): void {
        const data = {...toolIdentity(context), operation: 'tool.call', stage: 'execute', result,
            toolId: request.toolId, cancelled: context.abortSignal.aborted, errorCategory, elapsedMs: Date.now() - started};
        try {if (result === 'success') this.log.info('Tool execution settled', data); else this.log.error('Tool execution failed', data);}
        catch { /* Diagnostics cannot change the outcome of an external side effect. */ }
    }

    private progress(request: ToolCallEffectRequest, context: EffectExecutionContext):
        import('@nestos/tools/contracts').ToolInvokeRequest['onProgress'] {
        return request.callId ? async progress => {
            context.abortSignal.throwIfAborted();
            await context.emit?.({ type: 'agent.event', payload: { type: 'tool:progress', call: {
                toolId: request.callId!, invocationId: context.effectId, name: request.toolId,
                progress: { message: progress.message.slice(0, 2048), output: progress.output?.slice(0, 8192) },
            } } });
        } : undefined;
    }

    private async invoke(request: ToolCallEffectRequest, context: EffectExecutionContext,
        admitOutput?: import('@nestos/tools/contracts').ToolInvokeRequest['admitOutput']): Promise<ToolInvokeResult> {
        assertEffectGrant(context, request.resourceHandleId, 'tool');
        const service = await (typeof this.service === 'function' ? this.service(context, request) : this.service);
        const onProgress = this.progress(request, context);
        const bound = this.effectTools.find(tool => tool.meta.id === request.toolId);
        if (bound) {
            if (service.getToolMeta(request.toolId)?.enabled !== true) throw new Error('Effect tool is disabled');
            context.abortSignal.throwIfAborted();
            const started = Date.now();
            if (request.toolVersion && request.toolVersion !== (bound.meta.version ?? '1')) throw new Error('Required tool version is unavailable');
            const output = await bound.invoke(request.args, onProgress ? {...context,onProgress} : context);
            return { toolId: request.toolId, success: true, output, ...(request.resultMode === 'structured' ? { data: JSON.parse(output) } : {}), durationMs: Date.now() - started };
        }
        const unloadKey = service.getToolMeta(request.toolId)?.skillUnloaderArgKey;
        if (unloadKey) {
            const id = request.args[unloadKey];
            if (typeof id !== 'string' || !id.trim()) throw new Error('skill_id argument is required');
            if (service.getToolMeta(request.toolId)?.enabled !== true) throw new Error('Skill unload tool is disabled');
            await forgetLoadedSkill(id, context.sessionState);
        }
        const key = service.getToolMeta(request.toolId)?.skillLoaderArgKey;
        const skillId = key ? request.args[key] : undefined;
        const loadsSkill = typeof skillId === 'string' && Boolean(skillId);
        // Capture the live state before the tool runs: only a load this call
        // introduced may be undone when identity persistence fails.
        const tracker = loadsSkill ? await this.resolveSkillTracker?.(context) : undefined;
        const wasLoaded = tracker ? tracker.getLoadedSkills().some(item => item.id === skillId) : true;
        const isolated = service.getToolMeta(request.toolId)?.executionIsolation === 'process';
        const invoke = async (signal: AbortSignal) => {
            try {return await service.invoke({ ...request, executionIdentity: toolIdentity(context), signal, admitOutput, onProgress });}
            finally {if (isolated && signal.aborted) throw signal.reason;}
        };
        const result = isolated && context.waitForObservation ? await context.waitForObservation(invoke, {confirmLocalStop: true}) : await invoke(context.abortSignal);
        // Unload has already changed persistent state; its cleanup must still settle as an Effect.
        if (result.recoverable !== true || unloadKey) requireToolSuccess(result);
        let skillContext: ToolInvokeResult['skillContext'];
        if (loadsSkill && result.success) {
            try {
                const loaded = await this.onSkillLoaded?.(skillId as string, context);
                skillContext = loaded ? loaded : undefined;
            } catch (error) {
                if (tracker && !wasLoaded) await rollbackFailedLoad(tracker, skillId as string, error);
                throw error;
            }
        }
        // Tool/provider output cannot manufacture persistent policy context.
        const { skillContext: _untrusted, ...output } = result;
        return skillContext ? { ...output, skillContext } : output;
    }

    reconcile(
        request: ToolCallEffectRequest,
        context: EffectExecutionContext,
    ): Promise<EffectReconcileResult<ToolInvokeResult>> {
        return this.inFlight.track(context, this.recover(request, context));
    }

    private async recover(request: ToolCallEffectRequest, context: EffectExecutionContext): Promise<EffectReconcileResult<ToolInvokeResult>> {
        assertEffectGrant(context, request.resourceHandleId, 'tool');
        context.abortSignal.throwIfAborted();
        const service = await (typeof this.service === 'function' ? this.service(context, request) : this.service);
        context.abortSignal.throwIfAborted();
        const binding = this.effectTools.find(tool=>tool.meta.id===request.toolId);
        if (binding?.replaySafe && service.getToolMeta(request.toolId)?.enabled === true
            && (!request.toolVersion || request.toolVersion === (binding.meta.version ?? '1'))) return {status:'retry'};
        if (service.reconcile) {
            if (service.getToolMeta(request.toolId)?.executionIsolation !== 'process' || !context.waitForObservation)
                return service.reconcile({...request, ...toolIdentity(context), signal: context.abortSignal});
            const reconcile = async (signal: AbortSignal) => {
                try {return await service.reconcile!({...request, ...toolIdentity(context), signal});}
                finally {if (signal.aborted) throw signal.reason;}
            };
            return context.waitForObservation(reconcile, {confirmLocalStop: true});
        }
        if (service.getToolMeta(request.toolId)?.sideEffect === 'none') return { status: 'retry' };
        return {
            status: 'indeterminate',
            error: { message: `Tool outcome cannot be reconciled: ${request.toolId}`, code: 'TOOL_INDETERMINATE' },
        };
    }
}

export function requireToolSuccess(result: ToolInvokeResult): ToolInvokeResult {
    if (result.success) return result;
    throw Object.assign(new Error(result.error ?? result.output ?? `Tool failed: ${result.toolId}`), {code: result.errorCode ?? 'TOOL_RESULT_FAILED'});
}

function toolErrorCode(error: unknown): string {
    const code = (error as {code?: unknown})?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)) return code;
    if (error instanceof SyntaxError) return 'TOOL_OUTPUT_JSON_INVALID';
    return 'TOOL_INVOCATION_ERROR';
}

function toolIdentity(context: EffectExecutionContext) {
    const { sessionId, taskId, effectId } = context;
    return { sessionId, taskId, effectId, operationId: JSON.stringify([sessionId, taskId, effectId]) };
}

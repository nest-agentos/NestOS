import {collectWithTool, type ToolCollectorOptions} from './tool-collector';
import {TwinSafePoint} from './analysis-lifecycle';
import {waitCollection} from './collection-wait';
import {collectionTools, describeCollectionTarget, presentCollectionTools, validateCollectionTool} from './collection-tools';
import type {TwinCollectionExecutor} from '@nestos/app-contracts';
import type {IndependentCallService, SessionRepository} from '@nestos/llm-session';
import {KernelError, KernelErrorCode, type Kernel, type TaskCallResult} from '@nestos/durable-kernel';
import type {DagRunSpec} from '@nestos/llm-flow/contracts';
import {traceAnalysis, TwinDiagnosticError} from './diagnostics';
import {collectionProgress} from './collection-progress';
import {t} from '@nestos/common';
import {archiveTwinExecution, type ArchivePermit} from './execution-archive';
type Progress = import('@nestos/app-contracts').TwinCollectionProgress;

export interface TwinCollectionRequest {runId: string; sessionId: string; executor: TwinCollectionExecutor; signal?: AbortSignal}
export interface TwinCollectionPort {
    tools?(): import('@nestos/app-contracts').TwinScannerTool[] | Promise<import('@nestos/app-contracts').TwinScannerTool[]>;
    validate?(executor: TwinCollectionExecutor): void;
    collect(request: TwinCollectionRequest, attached: (taskId: string) => Promise<void>, bind: (sessionId: string) => Promise<void>): Promise<Progress | void>;
    cancelCollection(sessionId: string, taskId?: string): Promise<void>;
    archiveCollection?(sessionId: string, kind: TwinCollectionExecutor['target']['kind'], archivedAt: number, active: ArchivePermit): Promise<boolean>;
}
interface Options {tools?: ToolCollectorOptions; packages?: Pick<import('@nestos/app-contracts/services').ToolDependencyResolver, 'list'>; kernel: Kernel; repository: SessionRepository; ready(): {calls: IndependentCallService}}

/** Collection runs a fixed Tool or a published static Tool Flow, without model access. */
export class PublishedScannerCollector implements TwinCollectionPort {
    constructor(private readonly options: Options) {}
    async tools() {
        const tools = this.options.tools ? collectionTools(this.options.tools.tools) : [];
        return presentCollectionTools(tools, await this.options.packages?.list?.() ?? []);
    }
    validate(executor: TwinCollectionExecutor): void {
        if (executor.target.kind === 'tool') {
            if (!this.options.tools) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
            validateCollectionTool(this.options.tools.tools, executor);
        }
    }
    async collect(request: TwinCollectionRequest, attached: (taskId: string) => Promise<void>, bind: (sessionId: string) => Promise<void>): Promise<Progress | undefined> {
        const started = Date.now(), identity = {sessionId: request.sessionId, connectionId: ''}, target = request.executor.target;
        traceAnalysis(identity, 'collection.prepare', {operationId: request.runId, targetKind: target.kind, targetId: target.id,
            targetVersion: target.version, targetDigest: target.digest.slice(0, 16)});
        try {
            let progress: Progress | undefined;
            if (request.executor.target.kind === 'tool') {
                if (!this.options.tools) throw new Error('TWIN_SCANNER_EXECUTOR_UNAVAILABLE');
                progress = await collectWithTool(this.options.tools, request, attached, bind);
            } else progress = await this.execute(request, attached, bind);
            traceAnalysis(identity, 'collection.completed', {operationId: request.runId, complete: progress?.complete, processed: progress?.processed, durationMs: Date.now() - started});
            return progress;
        } catch (error) {
            if (request.signal?.aborted && request.signal.reason instanceof TwinSafePoint) throw request.signal.reason;
            if (error instanceof TwinSafePoint) throw error;
            try {await this.cancelCollection(request.sessionId);} catch {
                traceAnalysis(identity, 'failed', {operationId: request.runId, category: 'collection-cancel-unconfirmed', durationMs: Date.now() - started});
            }
            const code = error instanceof Error ? error.message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/)?.[0] : undefined;
            traceAnalysis(identity, 'failed', {operationId: request.runId, category: 'collection-execution',
                phase: collectionFailurePhase(code), errorCode: code ?? 'TWIN_COLLECTION_FAILED',
                ...describeCollectionTarget(this.options.tools?.tools, request.executor), durationMs: Date.now() - started});
            throw error;
        }
    }
    private async execute(request: TwinCollectionRequest, attached: (taskId: string) => Promise<void>, bind: (sessionId: string) => Promise<void>): Promise<Progress | undefined> {
        if (request.executor.target.kind !== 'flow') throw new Error('TWIN_COLLECTION_TARGET_INVALID');
        const {repository, kernel} = this.options, calls = this.options.ready().calls;
        const title = t('twin.sourceCollectionSession');
        await repository.ensureSession(request.sessionId, title);
        const input = {title, request: {expectedSessionId: request.sessionId, expectedBranch: 'main', expectedTarget: request.executor.target,
            target: {kind: request.executor.target.kind, id: request.executor.target.id, version: request.executor.target.version},
            source: {kind: 'composer' as const, text: '', attachments: [], values: request.executor.values ?? {}},
            submission: {id: 'collect', source: {kind: 'conversation' as const, ownerId: request.sessionId, id: 'collect'}}}};
        const ready = await calls.prepareTaskCall(input, {maxDepth: 1, timeoutMs: 150000});
        assertCollectionPlan(ready.plan.task);
        await bind(ready.executionSessionId);
        request.signal?.throwIfAborted();
        const result = await calls.submitPreparedTaskCall(input), taskId = result.submission.task.taskId;
        const task = await kernel.attachTask(request.sessionId, taskId);
        try {await attached(taskId);} catch (error) {if (!(error instanceof TwinSafePoint)) await task.cancel(undefined, {requestId: 'collection-cancel'}); throw error;}
        const exit = await waitCollection(task, request.signal), output = exit.output as TaskCallResult | undefined;
        if (exit.status !== 'succeeded' || output?.exit.status !== 'succeeded') {
            const message = output?.exit.error?.message ?? exit.error?.message ?? '';
            const code = message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/)?.[0];
            throw new TwinDiagnosticError('TWIN_COLLECTION_FAILED', {message: code ?? 'Collection task did not succeed'});
        }
        return collectionProgress(output.exit.output);
    }
    async cancelCollection(sessionId: string, taskId?: string): Promise<void> {
        const tasks = await this.options.kernel.listSessionTasks(sessionId).catch(error => {
            if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return [];
            throw error;
        });
        const task = taskId ? tasks.find(task => task.id === taskId) : tasks.find(task => task.program.kind === 'kernel.call');
        if (task) {
            const handle = await this.options.kernel.attachTask(sessionId, task.id);
            await handle.cancel(undefined, {requestId: 'collection-cancel'}); await handle.wait({until: 'settled', timeoutMs: 180000});
        }
    }
    archiveCollection(sessionId: string, kind: TwinCollectionExecutor['target']['kind'], archivedAt: number, active: ArchivePermit) {
        return archiveTwinExecution(this.options, sessionId, kind === 'tool' ? 'tool' : 'collect', archivedAt, active);
    }
}
export function assertCollectionPlan(value: unknown, expected?: TwinCollectionExecutor): void {
    const task = value as {program?: {kind?: string}; input?: {initialScheduler?: {spec?: DagRunSpec}}};
    if (expected?.target.kind === 'tool') {
        const input = (task as {input?: {toolId?: string; toolVersion?: string; args?: unknown}}).input;
        if (task.program?.kind !== 'kernel-adapters.tool' || input?.toolId !== expected.target.id || input?.toolVersion !== expected.target.version
            || JSON.stringify(input?.args) !== JSON.stringify(expected.values ?? {})) throw new Error('TWIN_COLLECTION_TARGET_INVALID');
        return;
    }
    const graph = task.input?.initialScheduler?.spec;
    if (task.program?.kind !== 'flow.aggregate' || !graph || Object.keys(graph.functionCalls ?? {}).length
        || graph.nodes.some(node => !['builtin.tool', 'builtin.transform', 'builtin.return'].includes(node.plugin)))
        throw new Error('TWIN_COLLECTION_STATIC_TOOLS_REQUIRED');
}
/** Separate a rejected frozen target from a failing execution so operators pick the right remedy. */
const TARGET_VALIDATION_CODES = new Set(['TWIN_SCANNER_TARGET_CHANGED', 'TWIN_SCANNER_TARGET_INVALID', 'TWIN_SCANNER_ARGUMENTS_INVALID',
    'TWIN_SCANNER_EXECUTOR_UNAVAILABLE', 'TWIN_SCANNER_PLAN_LIMIT', 'TWIN_COLLECTION_TARGET_INVALID', 'TWIN_COLLECTION_STATIC_TOOLS_REQUIRED']);
function collectionFailurePhase(code: string | undefined): string {
    return code && TARGET_VALIDATION_CODES.has(code) ? 'target-validation' : 'execution';
}

import {ulid} from '../persistence/ulid';
import {WorkPool} from '../utils/work-pool';
import {submitPreparedTaskCall, readTaskCallSubmission, readTaskCallExecution} from '@nestos/llm-flow';
import {snapshotIndependentTaskCallPolicy, newIndependentKernelPreparation, assertIndependentPreparationMode, freezeIndependentTaskCall, readIndependentTaskCall, independentPreparationError, type IndependentKernelPreparation, type IndependentTaskCallPolicy, type IndependentTaskCallPreparation, type PreparedIndependentTaskCall, type IndependentTaskCallAdmission, type PreparationScope} from './independent-call-preparation';
import {committedIndependentKernelHistory} from './independent-call-history';
import {independentCallResult} from './independent-call-result';
import {RoundLog} from '../persistence/round-log';
import {IndependentCallDescendants} from './independent-call-descendants';
import {independentCallTaskState, supportsCallCancellation} from './independent-call-task-state';
import {readIndependentCallTree} from './independent-call-tree';
import {IndependentCallResponses} from './independent-call-responses';
import {IndependentCallControls} from './independent-call-controls';
import {taskStat, KernelError, KernelErrorCode, type Kernel, type JsonValue} from '@nestos/durable-kernel';
import {sha256Hex} from '@nestos/llm-context';
import {IndependentCallCommand, type IndependentCallExecutionQuery, type IndependentCallInput, type IndependentCallView, type IndependentCallListQuery, type IndependentCallReceipt} from '../contracts/independent-calls';
import type {ICommandBus} from '../contracts/command-bus';
import type {SubmissionRequest} from '../contracts/submission';
import type {Round} from '../contracts/conversation';
import type {ISessionRepository} from '../persistence/types';
import type {ContentTransferService} from './content-transfers';
import {assertSubmissionBinding, submissionInstruction} from './submission-input';
import {instructionDigest, prepareInstruction} from './instruction-queue-rules';
import {readSubmissionReceipt} from './submission-receipt';
import {AttachmentProcessor} from './attachment-processor';
import {freezeAttachments, readVerifiedAttachment} from './attachment-integrity';
import {createSessionHost, type SessionHostPorts} from '../utils/host-ports';

interface CallRoute {createdAt?: number; head?: string | null; digest: string; input: IndependentCallInput; childRequest: SubmissionRequest; executionSessionId?: string; kernelPreparation?: IndependentKernelPreparation}
interface Options {
    kernel: Kernel; repository: ISessionRepository; transfers: Pick<ContentTransferService, 'createChild'>;
    prepareExecution?(sessionId: string): Promise<void>; canWrite?(sessionId: string): Promise<boolean>; hostPorts?: SessionHostPorts;
    prepareTaskCall?: IndependentTaskCallPreparation['prepare'];
    taskCallPolicy?(request: SubmissionRequest): Promise<IndependentTaskCallPolicy | undefined>;
    scopedAgentName?(agentId: string, sessionId: string): Promise<string | undefined>;
    resumeExecution?(target: import('@nestos/durable-kernel').TaskRef): Promise<void>;
}
interface ObservedCall {receipt: IndependentCallReceipt; round?: Round; callerState?: import('../contracts/independent-calls').IndependentCallExecutionState; historyPending?: boolean}
const prefix = 'conversation/call/';
const RECOVERY_SCOPE = 'session.call.history';
interface PreparationProgress {stage: string; executionSessionId?: string}

/** An organizational parent alone cannot authorize using a managed execution target. */
export async function ownsIndependentAgentExecution(kernel: Pick<Kernel, 'listShared'>, caller: string, child: string, agentId: string): Promise<boolean> {
    const entries = await kernel.listShared(caller, prefix).catch(error => {
        if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return [];
        throw error;
    });
    return entries.some(entry => {
        const route = entry.value as unknown as CallRoute, target = route.childRequest?.expectedTarget;
        return route.input?.request.expectedSessionId === caller && route.executionSessionId === child
            && route.childRequest.expectedSessionId === child && target?.kind === 'agent' && target.id === agentId;
    });
}
/** Session routes project the single prepared Kernel call protocol. */
export class IndependentCallService {
    private readonly legacyCallers = new WeakSet<PreparedIndependentTaskCall>();
    private readonly host;
    private historyEnabled = false;
    private readonly recoveryWork = new WorkPool(8);
    private readonly stopping = new AbortController();
    private readonly observers = new Map<string, Promise<void>>();
    private readonly historyListeners = new Set<(sessionId: string) => Promise<void>>();
    constructor(private readonly options: Options) {this.host = createSessionHost(options.hostPorts);}
    register(commands: ICommandBus): void {
        this.historyEnabled = true;
        commands.register(IndependentCallCommand.Submit, value => this.submit(value as IndependentCallInput));
        commands.register(IndependentCallCommand.Inspect, value => this.inspect(value as IndependentCallInput));
        commands.register(IndependentCallCommand.List, value => this.list(value as IndependentCallListQuery));
        new IndependentCallDescendants(this.options.kernel, this.host.logger, query => this.controlTarget(query)).register(commands);
        new IndependentCallControls({kernel: this.options.kernel, commands, logger: this.host.logger,
            canWrite: this.options.canWrite, resolve: query => this.controlTarget(query)}).register();
        new IndependentCallResponses({kernel: this.options.kernel, commands, logger: this.host.logger,
            canWrite: this.options.canWrite, resolve: query => this.controlTarget(query)}).register();
    }
    async submit(supplied: IndependentCallInput): Promise<IndependentCallReceipt> {
        const input = structuredClone(supplied);
        return this.tracePreparation(input, 'call.submit', async progress => {
            const identity = await this.identity(input); progress.stage = 'route';
            const saved = await this.readRoute(identity.sessionId, identity.id);
            const route = saved && this.match(saved.value, identity.digest);
            progress.stage = 'policy';
            const policy = await this.options.taskCallPolicy?.(input.request);
            if (route) assertIndependentPreparationMode(route.kernelPreparation, policy);
            if (!policy) throw independentPreparationError('CALL_PREPARATION_UNAVAILABLE');
            progress.stage = 'prepare'; await this.prepareTaskCall(input, policy);
            progress.stage = 'kernel-submit';
            try {await this.submitPreparedTaskCall(input);}
            catch (error) {
                progress.stage = 'reconcile-admission';
                if (!(await this.inspectTaskCallSubmission(input))) throw error;
                this.observeHistory(input);
            }
            progress.stage = 'receipt'; return this.inspect(input);
        });
    }
    async prepareTaskCall(supplied: IndependentCallInput, options: IndependentTaskCallPreparation | IndependentTaskCallPolicy): Promise<PreparedIndependentTaskCall> {
        const input = structuredClone(supplied), prepare = options && typeof options === 'object' && 'prepare' in options ? options.prepare : this.options.prepareTaskCall;
        return this.tracePreparation(input, 'call.prepare', async progress => {
            const policy = snapshotIndependentTaskCallPolicy(options);
            if (typeof prepare !== 'function') throw independentPreparationError('CALL_PREPARATION_UNAVAILABLE');
            return this.prepareCallRoute(input, policy, prepare, progress);
        });
    }
    private async prepareCallRoute(input: IndependentCallInput, policy: IndependentTaskCallPolicy,
        prepare: IndependentTaskCallPreparation['prepare'], progress: PreparationProgress): Promise<PreparedIndependentTaskCall> {
        const identity = await this.identity(input);
        if (!input.request.expectedTarget?.version) throw independentPreparationError('CALL_PUBLISHED_TARGET_REQUIRED');
        await this.options.repository.getManifest(identity.sessionId);
        await this.options.prepareExecution?.(identity.sessionId); await this.writable(identity.sessionId);
        progress.stage = 'route'; let route = await this.route(input, identity.digest, policy);
        if (!route.executionSessionId) {
            const child = await this.options.transfers.createChild({sessionId: identity.sessionId,
                requestId: `call-${await sha256Hex(identity.id)}`, title: input.title, transfer: input.transfer});
            route = await this.bindRoute(route, child.sessionId);
        }
        this.assertPreparationRoute(route, identity);
        progress.executionSessionId = route.executionSessionId;
        await this.writable(route.executionSessionId!);
        const previous = this.preparedCall(route); if (previous) return this.compatiblePreparedCaller(previous);
        progress.stage = 'attachments'; await this.copyAttachments(route);
        progress.stage = 'prepare';
        const ready = await prepare(structuredClone(route.childRequest), structuredClone(route.kernelPreparation!.invocation));
        const data = freezeIndependentTaskCall(route.kernelPreparation!, this.preparationScope(route), ready);
        progress.stage = 'persist'; route = await this.savePreparation(route, data);
        return this.preparedCall(route)!;
    }
    async inspectPreparedTaskCall(supplied: IndependentCallInput): Promise<PreparedIndependentTaskCall | undefined> {
        const input = structuredClone(supplied);
        return this.tracePreparation(input, 'call.prepare.inspect', async progress => {
            const identity = await this.identity(input); progress.stage = 'lookup';
            const stored = await this.readRoute(identity.sessionId, identity.id); progress.stage = 'plan';
            const route = stored && this.match(stored.value, identity.digest);
            if (route) this.assertPreparationRoute(route, identity);
            const ready = route && this.preparedCall(route);
            progress.executionSessionId = ready?.executionSessionId; return ready && this.compatiblePreparedCaller(ready);
        });
    }
    /** Trusted host dispatch consumes only the persisted Kernel plan. */
    async submitPreparedTaskCall(supplied: IndependentCallInput): Promise<IndependentTaskCallAdmission> {
        const input = structuredClone(supplied);
        return this.tracePreparation(input, 'call.submit.prepared', async progress => {
            const ready = await this.requirePreparedTaskCall(input); progress.executionSessionId = ready.executionSessionId;
            await this.writable(ready.caller.sessionId); await this.writable(ready.executionSessionId);
            progress.stage = 'caller';
            const run = await submitPreparedTaskCall(ready.plan, {kernel: this.options.kernel, caller: ready.caller,
                beforeBind: () => this.lockPreparedExecutionMode(input, ready),
                onDiagnostic: event => this.host.logger.debug('Prepared Kernel call', event)});
            progress.stage = 'receipt'; const observed = await this.taskCallAdmission(ready);
            if (!observed || observed.submission.task.taskId !== run.root.id) throw independentPreparationError('CALL_EXECUTION_CONFLICT');
            this.observeHistory(input);
            return observed;
        });
    }
    private async lockPreparedExecutionMode(input: IndependentCallInput, ready: PreparedIndependentTaskCall): Promise<void> {
        const mode = ready.plan.task.labels?.executionMode;
        if (mode !== 'chat' && mode !== 'agent') return;
        await this.tracePreparation(input, 'call.execution-mode.lock', async progress => {
            progress.executionSessionId = ready.executionSessionId; progress.stage = 'settings';
            const current = await this.options.repository.getSessionSettings(ready.executionSessionId);
            if (current.executionModeLocked && current.executionMode === mode) return;
            if (current.executionModeLocked) throw failure('CALL_EXECUTION_MODE_CONFLICT');
            progress.stage = 'permission'; await this.writable(ready.caller.sessionId); await this.writable(ready.executionSessionId);
            progress.stage = 'persist';
            await this.options.repository.saveSessionSettings(ready.executionSessionId, {executionMode: mode, executionModeLocked: true});
        });
    }
    /** Read only durable, unacknowledged caller responsibilities. */
    async recover(): Promise<void> {
        this.historyEnabled = true;
        const started = Date.now(), operationId = ulid(), candidates = await this.options.kernel.listRecoveryTasks(RECOVERY_SCOPE);
        const results = await Promise.allSettled(candidates.map(ref => this.recoveryWork.run(async () => {
            if (this.stopping.signal.aborted) return;
            const stored = ref.key && await this.readRoute(ref.sessionId, ref.key);
            if (!stored) throw failure('CALL_RECOVERY_ROUTE_MISSING');
            const route = stored.value as unknown as CallRoute;
            if (route.input.request.expectedSessionId !== ref.sessionId || route.input.request.submission?.id !== ref.key)
                throw failure('CALL_RECOVERY_SCOPE_MISMATCH');
            const ready = this.preparedCall(route), admitted = ready && await this.taskCallAdmission(ready);
            if (!admitted || admitted.submission.task.sessionId !== ref.sessionId || admitted.submission.task.taskId !== ref.taskId)
                throw failure('CALL_RECOVERY_ADMISSION_MISMATCH');
            this.observeHistory(route.input);
        })));
        const failed = results.find(row => row.status === 'rejected');
        const code = failed?.status === 'rejected' ? (failed.reason as {code?: unknown})?.code : undefined;
        console.info('[CallRecovery]', {operation: 'call.history.recover', operationId, stage: 'indexed',
            outcome: failed ? 'failure' : 'success', errorCode: failed ? typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'CALL_RECOVERY_FAILED' : undefined, candidates: candidates.length, concurrency: 8, durationMs: Date.now() - started});
        if (failed?.status === 'rejected') throw failed.reason;
    }
    async dispose(): Promise<void> {
        this.stopping.abort(); await Promise.allSettled(this.observers.values()); this.historyListeners.clear();
    }
    onHistoryCommitted(listener: (sessionId: string) => Promise<void>): () => void {
        this.historyListeners.add(listener); return () => {this.historyListeners.delete(listener);};
    }
    /** Exact route receipts identify background callers; arbitrary Task labels grant no exemption. */
    async readBackgroundCallers(sessionId: string): Promise<Set<string>> {
        const ids = new Set<string>();
        for (const entry of await this.options.kernel.listShared(sessionId, prefix)) {
            const route = entry.value as unknown as CallRoute;
            if (!route.kernelPreparation || route.input?.request.expectedSessionId !== sessionId) continue;
            const ready = this.preparedCall(route); if (!ready) continue;
            const admitted = await this.taskCallAdmission(ready);
            if (admitted?.submission.task.sessionId === sessionId) ids.add(admitted.submission.task.taskId);
        }
        return ids;
    }
    /** A child may queue input while running, but its next execution must see the committed first Round. */
    async canStartSessionInput(sessionId: string): Promise<boolean> {
        const parent = (await this.options.repository.getManifest(sessionId)).parentSessionId;
        if (!parent) return true;
        for (const entry of await this.options.kernel.listShared(parent, prefix)) {
            const route = entry.value as unknown as CallRoute;
            if (!route.kernelPreparation || route.executionSessionId !== sessionId) continue;
            return this.tracePreparation(route.input, 'call.input.ready', async progress => {
                this.assertPreparationRoute(route, {sessionId: parent, id: route.input.request.submission!.id});
                const ready = this.preparedCall(route); progress.executionSessionId = sessionId; progress.stage = 'admission';
                if (!ready) return true;
                const observed = await this.taskCallExecution(ready); if (!observed) return true;
                if (!observed.target) {
                    const ref = observed.submission.task, caller = await this.options.kernel.task(ref.sessionId, ref.taskId);
                    progress.stage = 'target-pending'; return independentCallTaskState(caller).settled;
                }
                const committed = await committedIndependentKernelHistory(this.options.repository, route.childRequest,
                    ready.invocation, observed.target, await this.round(route));
                progress.stage = committed ? 'history-committed' : 'history-pending'; return !!committed;
            });
        }
        return true;
    }
    private async publishHistory(sessionId: string): Promise<void> {
        await Promise.allSettled([...this.historyListeners].map(listener => Promise.resolve().then(() => listener(sessionId))));
    }
    private observeHistory(input: IndependentCallInput): void {
        if (!this.historyEnabled || this.stopping.signal.aborted) return;
        const key = JSON.stringify([input.request.expectedSessionId, input.request.submission!.id]);
        if (this.observers.has(key)) return;
        const work = Promise.resolve().then(() => this.followHistory(structuredClone(input)))
            .catch(() => { /* tracePreparation records the stage and safe error code; restart retries the same route. */ })
            .finally(() => {this.observers.delete(key);});
        this.observers.set(key, work);
    }
    private async followHistory(input: IndependentCallInput): Promise<void> {
        await this.tracePreparation(input, 'call.history.recover', async progress => {
            const recovered = await this.recoveryWork.run(() => this.prepareHistoryRecovery(input, progress));
            if (!recovered || this.stopping.signal.aborted) return;
            if (!recovered.paused) {progress.stage = 'target'; await this.resumeTarget(input);}
            const ref = recovered.receipt.submission.task, caller = await this.options.kernel.attachTask(ref.sessionId, ref.taskId);
            progress.stage = 'wait'; await caller.wait({until: 'settled', signal: this.stopping.signal});
            if (this.stopping.signal.aborted) return;
            progress.stage = 'history'; await this.recoveryWork.run(() => this.reconcileTaskCallHistory(input));
        });
    }
    private async prepareHistoryRecovery(input: IndependentCallInput, progress: PreparationProgress) {
        if (this.stopping.signal.aborted) return;
        progress.stage = 'receipt'; const receipt = await this.inspectTaskCallSubmission(input);
        if (!receipt) throw failure('CALL_RECOVERY_ADMISSION_MISSING');
        progress.executionSessionId = receipt.executionSessionId;
        const caller = await this.options.kernel.task(receipt.submission.task.sessionId, receipt.submission.task.taskId);
        if (taskStat(caller).settled) {
            progress.stage = 'history'; await this.reconcileTaskCallHistory(input); return;
        }
        if (caller.sessionPaused) return {receipt, paused: true};
        await this.writable(receipt.submission.task.sessionId); await this.writable(receipt.executionSessionId);
        progress.stage = 'resume-admitted'; await this.submitPreparedTaskCall(input);
        return {receipt, paused: false};
    }
    private async resumeTarget(input: IndependentCallInput): Promise<void> {
        if (!this.options.resumeExecution) return;
        const ready = await this.requirePreparedTaskCall(input);
        while (!this.stopping.signal.aborted) {
            if (await this.recoveryWork.run(() => this.resumeAdmittedTarget(input, ready))) return;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }
    private async resumeAdmittedTarget(input: IndependentCallInput, ready: PreparedIndependentTaskCall): Promise<boolean> {
        const execution = await this.taskCallExecution(ready);
        if (!execution) return true;
        const caller = await this.options.kernel.task(execution.submission.task.sessionId, execution.submission.task.taskId);
        if (!execution.target) return !!caller.exit;
        const target = execution.target, task = await this.options.kernel.task(target.sessionId, target.taskId);
        if (task.status === 'created') return !!caller.exit;
        if (task.exit) return true;
        try {await this.tracePreparation(input, 'call.target.resume', async progress => {
            progress.executionSessionId = target.sessionId; progress.stage = 'scheduler';
            await this.options.resumeExecution!(target);
        });}
        catch (error) {if (!(await this.options.kernel.task(target.sessionId, target.taskId)).exit) throw error;}
        return true;
    }
    async inspectTaskCallSubmission(supplied: IndependentCallInput): Promise<IndependentTaskCallAdmission | undefined> {
        const input = structuredClone(supplied);
        return this.tracePreparation(input, 'call.submit.inspect', async progress => {
            const ready = await this.inspectPreparedTaskCall(input); if (!ready) return;
            progress.executionSessionId = ready.executionSessionId; progress.stage = 'receipt'; return this.taskCallAdmission(ready);
        });
    }
    /** Repair history from existing Kernel facts; never submit, bind, or restart execution. */
    async reconcileTaskCallHistory(supplied: IndependentCallInput): Promise<boolean> {
        const input = structuredClone(supplied);
        return this.tracePreparation(input, 'call.history.reconcile', async progress => {
            const identity = await this.identity(input); progress.stage = 'route';
            const stored = await this.readRoute(identity.sessionId, identity.id);
            if (!stored) return false;
            const route = this.match(stored.value, identity.digest), ready = this.preparedCall(route);
            if (!ready) return false;
            this.assertPreparationRoute(route, identity); progress.executionSessionId = ready.executionSessionId;
            progress.stage = 'target'; const observed = await this.taskCallExecution(ready);
            if (!observed?.target) {progress.stage = 'target-unavailable'; return false;}
            const committed = await committedIndependentKernelHistory(this.options.repository, route.childRequest,
                ready.invocation, observed.target, await this.round(route));
            if (committed) {await this.acknowledgeHistory(observed.submission.task); return true;}
            const task = await this.options.kernel.task(observed.target.sessionId, observed.target.taskId);
            progress.stage = 'result'; const round = await independentCallResult(route.childRequest, ready, task);
            if (!round) {progress.stage = 'target-unsettled'; return false;}
            progress.stage = 'history';
            await this.writable(identity.sessionId); await this.writable(ready.executionSessionId);
            await new RoundLog(this.options.repository, ready.executionSessionId).commitExpected(route.childRequest.expectedBranch!, round, null);
            progress.stage = 'publish-history'; await this.publishHistory(ready.executionSessionId);
            await this.acknowledgeHistory(observed.submission.task);
            return true;
        });
    }
    private async acknowledgeHistory(ref: import('@nestos/durable-kernel').TaskRef): Promise<void> {
        const task = await this.options.kernel.task(ref.sessionId, ref.taskId);
        if (!taskStat(task).settled) return;
        await this.writable(ref.sessionId);
        await this.options.kernel.acknowledgeTaskRecovery(ref.sessionId, ref.taskId, RECOVERY_SCOPE);
    }
    /** Inspect both historical recovery schemas; only an exact admitted receipt can select the legacy variant. */
    private async compatiblePreparedCaller(ready: PreparedIndependentTaskCall): Promise<PreparedIndependentTaskCall> {
        if (!this.legacyCallers.has(ready)) return ready;
        const started = Date.now();
        const onDiagnostic = (event: import('@nestos/durable-kernel').KernelDiagnostic) => this.host.logger.debug('Legacy caller receipt inspection', event);
        try {await readTaskCallSubmission(ready.plan, {kernel: this.options.kernel, caller: ready.caller, onDiagnostic}); return ready;}
        catch (error) {
            if ((error as {code?: string})?.code !== 'CONFLICT') throw error;
            const {recovery: _recovery, ...caller} = ready.caller;
            const receipt = await readTaskCallSubmission(ready.plan, {kernel: this.options.kernel, caller, onDiagnostic});
            if (!receipt) throw error;
            this.host.logger.info('Historical caller receipt confirmed', {operation: 'call.prepare.inspect', stage: 'legacy-recovery-metadata', outcome: 'success',
                operationId: ready.operationId, sessionId: caller.sessionId, durationMs: Date.now() - started});
            return {...ready, caller};
        }
    }
    private async taskCallExecution(ready: PreparedIndependentTaskCall) {
        ready = await this.compatiblePreparedCaller(ready);
        const observed = await readTaskCallExecution(ready.plan, {kernel: this.options.kernel, caller: ready.caller,
            onDiagnostic: event => this.host.logger.debug('Prepared Kernel execution', event)});
        return observed && {...callAdmission(ready, observed.submission), ...(observed.target ? {target: observed.target} : {})};
    }
    private async requirePreparedTaskCall(input: IndependentCallInput): Promise<PreparedIndependentTaskCall> {
        const ready = await this.inspectPreparedTaskCall(input);
        if (!ready) throw independentPreparationError('CALL_PREPARATION_REQUIRED'); return ready;
    }
    private async taskCallAdmission(ready: PreparedIndependentTaskCall): Promise<IndependentTaskCallAdmission | undefined> {
        ready = await this.compatiblePreparedCaller(ready);
        const submission = await readTaskCallSubmission(ready.plan, {kernel: this.options.kernel, caller: ready.caller,
            onDiagnostic: event => this.host.logger.debug('Prepared Kernel call receipt', event)});
        return submission && callAdmission(ready, submission);
    }
    private async tracePreparation<T>(input: IndependentCallInput, operation: string, work: (progress: PreparationProgress) => Promise<T>): Promise<T> {
        const started = Date.now(), progress: PreparationProgress = {stage: 'validate'}, supplied = input?.request?.submission?.id;
        const source = input?.request?.expectedSessionId, sessionId = typeof source === 'string' && /^[\w:-]{1,256}$/.test(source) ? source : undefined;
        const operationId = typeof supplied === 'string' && /^[\w-]{1,128}$/.test(supplied) ? supplied : undefined;
        let errorCode: string | undefined;
        try {return await work(progress);}
        catch (error) {const code = (error as {code?: unknown})?.code;
            errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'CALL_PREPARATION_FAILED'; throw error;}
        finally {const child = progress.executionSessionId, executionSessionId = typeof child === 'string' && /^[\w:-]{1,256}$/.test(child) ? child : undefined;
            const detail = {operation, stage: progress.stage, outcome: errorCode ? 'failure' : 'success', errorCode, operationId, sessionId, executionSessionId, durationMs: Date.now() - started};
            try {if (errorCode) this.host.logger.warn('Independent call preparation', detail); else this.host.logger.info('Independent call preparation', detail);}
            catch { /* Diagnostics cannot change the persisted plan or the original failure. */ }}
    }
    private preparationScope(route: CallRoute): PreparationScope {
        return {operationId: route.input.request.submission!.id, sessionId: route.executionSessionId!, roundId: route.childRequest.submission!.id,
            target: route.childRequest.expectedTarget!, branch: route.childRequest.expectedBranch!};
    }
    private preparedCall(route: CallRoute): PreparedIndependentTaskCall | undefined {
        if (!route.kernelPreparation) return;
        const data = readIndependentTaskCall(route.kernelPreparation, this.preparationScope(route)); if (!data) return;
        const ready: PreparedIndependentTaskCall = {operationId: route.input.request.submission!.id,
            caller: {sessionId: route.input.request.expectedSessionId!, requestId: route.kernelPreparation.callerRequestId,
                recovery: route.kernelPreparation.callerRecovery ?? {scope: RECOVERY_SCOPE, key: route.input.request.submission!.id, until: 'acknowledged'}}, executionSessionId: route.executionSessionId!, invocation: structuredClone(route.kernelPreparation.invocation), ...data};
        if (!route.kernelPreparation.callerRecovery) this.legacyCallers.add(ready);
        return ready;
    }
    private async savePreparation(route: CallRoute, prepared: NonNullable<IndependentKernelPreparation['prepared']>): Promise<CallRoute> {
        const caller = route.input.request.expectedSessionId!, session = await this.options.kernel.openSession(caller);
        const key = prefix + route.input.request.submission!.id, stored = (await session.getShared(key))!;
        const current = this.match(stored.value, route.digest);
        this.assertPreparationOwner(current, route);
        if (this.preparedCall(current)) return current;
        const next = {...current, kernelPreparation: {...current.kernelPreparation!, prepared}};
        await this.writable(caller); await this.writable(next.executionSessionId!);
        try {await session.setShared(key, json(next), {expectedVersion: stored.version}); return next;}
        catch (error) {const observed = await session.getShared(key); if (!observed) throw error;
            const found = this.match(observed.value, route.digest);
            this.assertPreparationOwner(found, route);
            if (!this.preparedCall(found)) throw error; return found;}
    }
    private assertPreparationOwner(current: CallRoute, expected: CallRoute): void {
        assertIndependentPreparationMode(current.kernelPreparation, expected.kernelPreparation?.policy);
        this.assertPreparationRoute(current, {sessionId: expected.input.request.expectedSessionId!, id: expected.input.request.submission!.id});
        if (current.kernelPreparation!.callerRequestId !== expected.kernelPreparation!.callerRequestId || current.executionSessionId !== expected.executionSessionId
            || JSON.stringify(current.kernelPreparation!.invocation) !== JSON.stringify(expected.kernelPreparation!.invocation))
            throw independentPreparationError('CALL_PREPARATION_SCOPE_MISMATCH');
    }
    private assertPreparationRoute(route: CallRoute, expected: {sessionId: string; id: string}): void {
        if (route.input?.request?.expectedSessionId !== expected.sessionId || route.input.request.submission?.id !== expected.id)
            throw independentPreparationError('CALL_PREPARATION_SCOPE_MISMATCH');
    }
    async inspect(supplied: IndependentCallInput): Promise<IndependentCallReceipt> {
        const input = structuredClone(supplied), identity = await this.identity(input);
        const stored = await this.readRoute(identity.sessionId, identity.id);
        if (!stored) return {operationId: identity.id, callerSessionId: identity.sessionId, status: 'unknown'};
        return this.receipt(this.match(stored.value, identity.digest));
    }
    async list(query: IndependentCallListQuery): Promise<IndependentCallView[]> {
        const started = Date.now();
        try {return await this.readViews(query);}
        catch (error) {
            const code = (error as {code?: unknown})?.code;
            this.host.logger.warn('Independent call query failed', {operation: 'call.list', stage: 'read', outcome: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'CALL_QUERY_FAILED', durationMs: Date.now() - started});
            throw error;
        }
    }
    private async readViews(query: IndependentCallListQuery): Promise<IndependentCallView[]> {
        if (!query || typeof query.sessionId !== 'string' || query.branchId !== undefined && typeof query.branchId !== 'string'
            || Object.keys(query).some(key => !['sessionId', 'branchId'].includes(key))) throw failure('CALL_QUERY_INVALID');
        query = structuredClone(query);
        const manifest = await this.options.repository.getManifest(query.sessionId);
        if (query.branchId !== undefined && !Object.hasOwn(manifest.branches, query.branchId)) throw failure('CALL_BRANCH_CHANGED');
        const entries = await this.options.kernel.listShared(query.sessionId, prefix).catch(error => {
            if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return []; throw error;
        });
        const views: IndependentCallView[] = [];
        for (const entry of entries) {
            const route = entry.value as unknown as CallRoute;
            if (route.input.request.expectedSessionId !== query.sessionId) throw failure('CALL_ROUTE_CONFLICT');
            if (query.branchId !== undefined && route.input.request.expectedBranch !== query.branchId) continue;
            const {receipt, round, ...observation} = await this.observe(route);
            const executionView = await this.executionProjection(receipt);
            const target = route.childRequest.expectedTarget;
            const scopedAgentName = target?.kind === 'agent' ? await this.options.scopedAgentName?.(target.id, query.sessionId) : undefined;
            views.push({input: structuredClone(route.input), receipt, createdAt: route.createdAt ?? 0, head: route.head ?? null, ...observation, ...executionView,
                ...(scopedAgentName ? {scopedAgentName} : {}), ...(round ? {status: round.status, summary: outputSummary(round)} : {})});
        }
        return views.sort((a, b) => a.createdAt - b.createdAt || a.receipt.operationId.localeCompare(b.receipt.operationId));
    }
    private async controlTarget(query: IndependentCallExecutionQuery) {
        const saved = await this.readRoute(query.sessionId, query.callId);
        if (!saved) throw failure('CALL_ROUTE_NOT_FOUND');
        const route = saved.value as unknown as CallRoute, request = route.input.request;
        if (request.expectedSessionId !== query.sessionId || request.expectedBranch !== query.branchId
            || request.submission?.id !== query.callId || route.executionSessionId !== query.executionSessionId
            || query.executionSessionId === query.sessionId) throw failure('CALL_CONTROL_SCOPE_MISMATCH');
        const receipt = await this.kernelExecutionReceipt(route);
        if (receipt.status !== 'accepted' || !receipt.execution) throw failure('CALL_EXECUTION_UNAVAILABLE');
        if (receipt.execution.role !== 'primary' || receipt.execution.taskId !== query.taskId) throw failure('CALL_CONTROL_SCOPE_MISMATCH');
        return (await this.executionTask(receipt))!;
    }
    private async executionTask(receipt: IndependentCallReceipt) {
        const execution = receipt.execution;
        if (!execution || !receipt.executionSessionId) return;
        const task = await this.options.kernel.task(receipt.executionSessionId, execution.taskId);
        if (task.id !== execution.taskId || task.sessionId !== receipt.executionSessionId
            || execution.invocation && task.labels?.invocationId && execution.invocation.invocationId !== task.labels.invocationId)
            throw failure('CALL_EXECUTION_CONFLICT');
        return task;
    }
    private async executionProjection(receipt: IndependentCallReceipt): Promise<Pick<IndependentCallView, 'executionState' | 'executionTree' | 'controlCapabilities' | 'interactions' | 'descendants'>> {
        const expected = await this.executionTask(receipt); if (!expected) return {};
        const {task, tree: executionTree, interactions, descendants} = await this.readExecutionTree(receipt, expected);
        const executionState = independentCallTaskState(task), supported = supportsCallCancellation(task);
        return {executionState, executionTree, interactions, descendants, controlCapabilities: {cancel: supported, cancelRemaining: supported, respond: true, pause: supported ? 'boundary' : 'none', resume: supported, withdrawPause: supported}};
    }
    private async readExecutionTree(receipt: IndependentCallReceipt, expected: import('@nestos/durable-kernel').TaskRecord) {
        const started = Date.now(); let outcome = 'failure', code: string | undefined, tasks: number | undefined;
        try {const result = await readIndependentCallTree(this.options.kernel, expected); outcome = 'observed'; tasks = result.tree.tasks; return result;}
        catch (error) {const supplied = (error as {code?: unknown})?.code;
            code = typeof supplied === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(supplied) ? supplied : 'CALL_EXECUTION_TREE_READ_FAILED'; throw error;}
        finally {
            const safe = (value: string) => /^[\w:-]{1,256}$/.test(value) ? value : undefined;
            const detail = {operation: 'call.list', operationId: safe(receipt.operationId), taskId: safe(expected.id), stage: 'execution-tree', outcome, code, tasks, durationMs: Date.now() - started};
            try {if (code) this.host.logger.warn('Independent execution tree', detail); else this.host.logger.debug('Independent execution tree', detail);}
            catch { /* Observation diagnostics never alter execution facts. */ }
        }
    }
    private async round(route: CallRoute): Promise<Round | undefined> {
        if (!route.executionSessionId) return;
        const raw = await this.options.repository.readDocument(route.executionSessionId, `round-${route.input.request.submission!.id}.json`);
        if (!raw) return;
        const round = JSON.parse(raw) as Round, submission = round.submission;
        if (round.sessionId !== route.executionSessionId || round.id !== route.input.request.submission!.id
            || submission?.source.kind !== 'independent-call' || submission.source.ownerId !== route.input.request.expectedSessionId
            || submission.id !== round.id || submission.source.id !== round.id) throw failure('CALL_EXECUTION_CONFLICT');
        return round;
    }
    private async readRoute(sessionId: string, id: string) {
        await this.options.repository.getManifest(sessionId);
        try {return await (await this.options.kernel.inspectSession(sessionId)).getShared(prefix + id);}
        catch (error) {if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return; throw error;}
    }
    private async identity(input: IndependentCallInput) {
        if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 4096
            || Object.keys(input).some(key => !['request', 'title', 'transfer'].includes(key))) throw failure('CALL_INPUT_INVALID');
        if (input.transfer && (Object.keys(input.transfer).some(key => !['sessionId', 'id'].includes(key))
            || typeof input.transfer.sessionId !== 'string' || typeof input.transfer.id !== 'string')) throw failure('CALL_INPUT_INVALID');
        const request = input.request, instruction = submissionInstruction(request);
        const sessionId = request.expectedSessionId, id = request.submission?.id;
        if (!sessionId || !id || !request.expectedBranch || !request.expectedTarget) throw failure('CALL_IDENTITY_REQUIRED');
        assertSubmissionBinding(request, sessionId);
        if (request.overrides?.baseRoundId || request.overrides?.newBranchName || request.overrides?.branchMode && request.overrides.branchMode !== 'continue')
            throw failure('CALL_CHILD_BRANCH_INVALID');
        const digest = await instructionDigest(prepareInstruction(instruction, sessionId, request.expectedBranch));
        return {sessionId, id, digest: await sha256Hex(JSON.stringify([digest, request.submission!.source.id, input.title, input.transfer?.sessionId, input.transfer?.id]))};
    }
    private async route(input: IndependentCallInput, digest: string, policy: IndependentTaskCallPolicy): Promise<CallRoute> {
        const request = input.request, session = await this.options.kernel.openSession(request.expectedSessionId!);
        const key = prefix + request.submission!.id, stored = await session.getShared(key);
        if (stored) return this.routeMode(this.match(stored.value, digest), policy);
        const manifest = await this.options.repository.getManifest(request.expectedSessionId!);
        if (manifest.currentBranch !== request.expectedBranch) throw failure('CALL_BRANCH_CHANGED');
        const childRequest = await this.freezeRequest(request);
        const route: CallRoute = {input, digest, childRequest, createdAt: Date.now(), head: manifest.currentHead,
            kernelPreparation: newIndependentKernelPreparation(policy, request.submission!.id)};
        await this.writable(request.expectedSessionId!);
        try {await session.setShared(key, json(route), {expectedVersion: null}); return route;}
        catch (error) {const observed = await session.getShared(key); if (!observed) throw error; return this.routeMode(this.match(observed.value, digest), policy);}
    }
    private routeMode(route: CallRoute, policy: IndependentTaskCallPolicy): CallRoute {
        assertIndependentPreparationMode(route.kernelPreparation, policy); return route;
    }
    private async freezeRequest(request: SubmissionRequest): Promise<SubmissionRequest> {
        const instruction = submissionInstruction(request), caller = request.expectedSessionId!, id = request.submission!.id;
        const files = await new AttachmentProcessor(this.options.repository, this.host.logger).resolveAttachments(caller, instruction.text, instruction.files);
        const frozen = await freezeAttachments(this.options.repository, caller, id, files, this.host.logger);
        const names = new Map(files.map((file, index) => [file.name, frozen[index].name]));
        const text = instruction.text.replace(/@asset\/([^\s)"']+)/g, (ref, name: string) => names.has(name) ? `@asset/${names.get(name)}` : ref);
        return {...structuredClone(request), expectedBranch: 'main', attachments: frozen,
            source: request.source.kind === 'composer' ? {...request.source, text} : request.source,
            ...(request.presentation ? {presentation: {text}} : {}),
            submission: {id, source: {kind: 'independent-call', ownerId: caller, id}}};
    }
    private async bindRoute(route: CallRoute, sessionId: string): Promise<CallRoute> {
        if (route.executionSessionId && route.executionSessionId !== sessionId) throw failure('CALL_ROUTE_CONFLICT');
        const caller = route.input.request.expectedSessionId!, key = prefix + route.input.request.submission!.id;
        const session = await this.options.kernel.openSession(caller), stored = (await session.getShared(key))!;
        const current = this.match(stored.value, route.digest);
        if (current.executionSessionId) {if (current.executionSessionId !== sessionId) throw failure('CALL_ROUTE_CONFLICT'); return current;}
        const bound = {...current, executionSessionId: sessionId, childRequest: {...current.childRequest, expectedSessionId: sessionId}};
        await this.writable(caller);
        try {await session.setShared(key, json(bound), {expectedVersion: stored.version}); return bound;}
        catch (error) {
            const observed = await session.getShared(key);
            if (!observed) throw error;
            const found = this.match(observed.value, route.digest);
            if (found.executionSessionId !== sessionId) throw error;
            return found;
        }
    }
    private async copyAttachments(route: CallRoute): Promise<void> {
        await this.writable(route.executionSessionId!);
        const files = [];
        for (const file of route.childRequest.attachments ?? []) {
            const fileRef = await readVerifiedAttachment(this.options.repository, route.input.request.expectedSessionId!, file);
            files.push({...file, fileRef});
        }
        await freezeAttachments(this.options.repository, route.executionSessionId!, route.childRequest.submission!.id, files, this.host.logger);
    }
    private async receipt(route: CallRoute): Promise<IndependentCallReceipt> {
        if (!route.kernelPreparation) return (await this.observe(route)).receipt;
        return this.tracePreparation(route.input, 'call.receipt.inspect', async progress => {
            progress.stage = 'plan'; const ready = this.preparedCall(route); progress.executionSessionId = ready?.executionSessionId;
            progress.stage = 'receipt'; const admitted = ready && await this.taskCallAdmission(ready);
            return admitted ? kernelReceipt(route, admitted) : {...callReceiptBase(route), status: 'unknown'};
        });
    }
    /** Control authority comes from the owning Kernel relation, never history availability. */
    private async kernelExecutionReceipt(route: CallRoute): Promise<IndependentCallReceipt> {
        const ready = this.preparedCall(route), observed = ready && await this.taskCallExecution(ready);
        return observed ? kernelReceipt(route, observed, observed.target) : {...callReceiptBase(route), status: 'unknown'};
    }
    private async observe(route: CallRoute): Promise<ObservedCall> {
        const base = callReceiptBase(route);
        if (!route.executionSessionId) return {receipt: {...base, status: 'unknown'}};
        if (!route.kernelPreparation) return this.observeLegacyCall(route, base);
        return this.observeKernelCall(route, base);
    }
    /** Historical queue routes remain readable without restoring their submission protocol. */
    private async observeLegacyCall(route: CallRoute, base: ReturnType<typeof callReceiptBase>): Promise<ObservedCall> {
        const receipt = await readSubmissionReceipt(this.options.kernel, this.options.repository, route.executionSessionId!, submissionInstruction(route.childRequest));
        const round = receipt.status === 'accepted' ? await this.round(route) : undefined;
        return {receipt: {...base, ...receipt, ...(round ? {execution: round.executions.find(execution => execution.role === 'primary')} : {})}, round};
    }
    private async observeKernelCall(route: CallRoute, base: Pick<IndependentCallReceipt, 'operationId' | 'callerSessionId' | 'executionSessionId'>): Promise<ObservedCall> {
        return this.tracePreparation(route.input, 'call.execution.observe', async progress => {
            progress.stage = 'plan';
            this.assertPreparationRoute(route, {sessionId: base.callerSessionId, id: base.operationId});
            const ready = this.preparedCall(route); progress.executionSessionId = ready?.executionSessionId; progress.stage = 'target';
            const observed = ready && await this.taskCallExecution(ready);
            if (!observed) return {receipt: {...base, status: 'unknown'}};
            progress.stage = 'caller';
            const ref = observed.submission.task, caller = await this.options.kernel.task(ref.sessionId, ref.taskId);
            if (caller.id !== ref.taskId || caller.sessionId !== ref.sessionId) throw failure('CALL_EXECUTION_CONFLICT');
            progress.stage = 'history'; const round = await committedIndependentKernelHistory(this.options.repository, route.childRequest,
                ready!.invocation, observed.target, await this.round(route));
            return {receipt: kernelReceipt(route, observed, observed.target),
                round, callerState: independentCallTaskState(caller), historyPending: !round};
        });
    }
    private match(value: JsonValue, digest: string): CallRoute {
        const route = value as unknown as CallRoute;
        if (route.digest !== digest) throw failure('CALL_REQUEST_CONFLICT');
        return structuredClone(route);
    }
    private async writable(id: string): Promise<void> {if (this.options.canWrite && !await this.options.canWrite(id)) throw failure('CALL_READ_ONLY');}
}
function json(value: unknown): JsonValue {return JSON.parse(JSON.stringify(value));}
function failure(code: string): Error {return Object.assign(new Error(code), {code});}

function outputSummary(round: Round): string {
    if (!['completed', 'failed', 'cancelled'].includes(round.status)) return '';
    const text = round.output.map(message => typeof message.content === 'string' ? message.content
        : message.content.filter(part => part.type === 'text').map(part => 'text' in part ? part.text : '').join('\n')).join('\n\n').slice(0, 2000);
    return text || round.error?.slice(0, 2000) || '';
}

function callAdmission(ready: PreparedIndependentTaskCall, submission: import('@nestos/durable-kernel').TaskSubmissionReceipt): IndependentTaskCallAdmission {
    return {operationId: ready.operationId, invocation: structuredClone(ready.invocation), executionSessionId: ready.executionSessionId, submission};
}

function callReceiptBase(route: CallRoute) {
    return {operationId: route.input.request.submission!.id, callerSessionId: route.input.request.expectedSessionId!, executionSessionId: route.executionSessionId};
}
function kernelReceipt(route: CallRoute, admitted: IndependentTaskCallAdmission, target?: import('@nestos/durable-kernel').TaskRef): IndependentCallReceipt {
    return {...callReceiptBase(route), status: 'accepted', evidence: 'kernel', callerExecution: admitted.submission.task,
        ...(target ? {execution: {taskId: target.taskId, role: 'primary', invocation: structuredClone(admitted.invocation)}} : {})};
}

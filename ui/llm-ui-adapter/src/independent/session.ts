import {contextUsageParts} from './context-usage';
import {flowNodeDocument} from './flow-node-document';
import {messageOutputs, outputRenderer} from './message-outputs';
import {SessionExecution} from './session-execution';
import {messageState, toolState} from './message-state';
import {verifyInputContext} from '../services/verify-input-context';
import {prepareInputContextDraft} from '../domain/context-draft';
import type {TargetRef} from '@nestos/llm-flow/contracts';
import type {ContextOptionsQuery, ContextOptionsPage} from '@nestos/llm-session/contracts';
import type {InteractionDraftStorage} from '../domain/interaction-draft';
import {CallControlOperations} from './call-control';
import {batchPart} from './session-batch';
import {SessionCallPresentation} from './session-calls';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {isDirectCommandInput} from '../commands/direct-command';
import {IndependentCallCommand, type IndependentCallReceipt} from '@nestos/llm-session/contracts';
import {InvocationOperations} from '../flows/invocation-operations';
import {ControlOperations} from '../flows/control-operations';
import type {ImageEditingHost} from './image-editing';
import { type ConversationActions, type MessagePart,
    type OperationContext, type OperationLedger, type OperationReceipt, type OperationRecord, type SelectorView, type ComposerCommand, type CommandSubmission } from '@nestos/llm-ui';
import {getOperationCallInput, isCommandInput, type ChatView, type ComposerDraft, type ComposerInputContract, type ChatSubmission} from '@nestos/llm-ui';
import { createAgentSendIntent, type SessionSubmission } from '@nestos/llm-flow/contracts';
import {isTargetRef, type FlowCallSource} from '@nestos/llm-flow/contracts';
import {SessionCallTargets} from './session-targets';
import { SessionCommand, type ExecutionNode, type ICommandBus, type SubmissionRequest,
    type SessionGroup, type SessionViewPort, type SessionSnapshot } from '@nestos/llm-session/contracts';
import { ChatProjection } from './projection';

const independentLog = createModuleLogger('independent-chat-admission');
const historyLog = createModuleLogger('session-chat-history');

export interface SessionChatBindingOptions {
    readonly initialSnapshot?: SessionSnapshot;
    readonly history?: Pick<ConversationActions, 'edit' | 'retry'>;
    readonly historyPageSize?: number;
    readonly prepareSend?: ConversationActions['prepareSend'];
    readonly resolveSubmission?: (operationId: string) => SessionSubmission | undefined;
    readonly openOutputs?: (taskId: string) => void | Promise<void>;
    readonly prepareRequest?: (request: SubmissionRequest, input: ChatSubmission) => Promise<SubmissionRequest>;
    readonly prepareAttachments?: (input: ChatSubmission, operationId: string) => Promise<NonNullable<SubmissionRequest['attachments']>>;
    readonly executionOverrides?: (input: ChatSubmission, draft?: import('@nestos/llm-ui').ComposerDraft) => SubmissionRequest['overrides'];
    readonly kernel?: import('@nestos/durable-kernel/contracts').EditorTaskControlPlane;
    readonly readExecution?: import('@nestos/app-contracts/services').ReadSessionExecution;
    readonly initialExecution?: import('@nestos/app-contracts/services').SessionExecutionTask[];
    readonly initialCommittedSubmissions?: readonly string[];
    readonly readOnly?: boolean;
    readonly reportClientDiagnostic?: (diagnostic: import('@nestos/app-contracts/services').ClientDiagnostic) => void | Promise<void>;
    readonly instructionQueue?: boolean;
    readonly structuredInputDialog?: boolean;
    readonly contextSelection?: boolean;
    readonly supportsContext?: (target: TargetRef | undefined) => boolean;
    readonly interactionDrafts?: InteractionDraftStorage;
    readonly images?: ImageEditingHost;
    readonly session: SessionViewPort;
    readonly commands: ICommandBus;
    /** Hosts query committed evidence through the backend's hasCommittedSubmission. */
    readonly hasCommittedSubmission: (submission: SessionSubmission) => Promise<boolean>;
    readonly operations: OperationLedger;
    readonly title?: string;
    readonly selectors?: () => readonly SelectorView[];
    /** The host resolves the selected Agent's published Flow signature. */
    readonly inputContract?: () => ComposerInputContract | undefined;
    /** Enable the published Agent/Flow selector through the existing Session command port. */
    readonly filterAgents?: (ids: string[]) => Promise<string[]>;
    readonly targetSelection?: boolean;
    readonly initialTargets?: import('@nestos/llm-session/contracts').RootTargetCatalog;
    readonly initialCalls?: import('@nestos/llm-session/contracts').IndependentCallView[];
    readonly initialQueue?: import('@nestos/llm-session/contracts').SessionInstructionQueue;
    readonly autoSelectFirstTarget?: boolean;
    readonly onTargetsChanged?: (catalog: import('@nestos/llm-ui').CallTargetCatalog) => void;
    /** Offer independent calls for published targets; the host keeps all execution state. */
    readonly independentCalls?: boolean;
    readonly openChild?: (sessionId: string) => void | Promise<void>;
    /** Current host-observed branch when the Session snapshot omits its loaded view. */
    readonly branch?: (snapshot?: SessionSnapshot) => string | undefined;
    readonly subscribeInput?: (listener: () => void) => () => void;
    readonly composerCommands?: {
        getSnapshot(): readonly ComposerCommand[];
        execute(input: CommandSubmission, context: OperationContext): Promise<OperationReceipt>;
        reconcile: NonNullable<ConversationActions['reconcile']>;
        subscribe?(listener: () => void): () => void;
    };
    readonly onError?: (error: unknown) => void;
}
/** Hosts own this binding; disposing it releases observation, never the Session or its tasks. */
export function createSessionChatBinding(options: SessionChatBindingOptions) {
    return new SessionChatBinding(options);
}
class SessionChatBinding {
    get images() {return this.options.images;}
    readonly source: ChatProjection;
    readonly actions: ConversationActions;
    readonly operations: OperationLedger;
    private readonly sessionId: string;
    private readonly branch?: string;
    private readonly releases: (() => void)[];
    private independentDraft?: ComposerDraft;
    private readonly independentInputs = new WeakSet<ChatSubmission>();
    private batch?: {callId:string;part:MessagePart;revision:number};
    private readonly confirmed = new Set<string>();
    private readonly queued = new Set<string>();
    private readonly checking = new Map<string, Promise<boolean>>();
    private readonly admissionChecks = new Map<string, Promise<boolean>>();
    private readonly requestingReceipt = new Set<string>();
    private historyRefresh?: Promise<void>;
    private observedCompletion = 0;
    private confirmedTitle?: {title: string; revision?: number; previous: string};
    private closed = false;
    private active = true;
    private presentation?: SessionCallPresentation;
    private presentationMounted = false;
    private execution?: SessionExecution;
    private admissionTimer?: ReturnType<typeof setTimeout>;
    private readonly targets?: SessionCallTargets;
    private historyLimit: number;
    private historySize = 0;
    private initialSnapshot?: SessionSnapshot;
    constructor(private readonly options: SessionChatBindingOptions) {
        this.initialSnapshot = options.initialSnapshot;
        this.sessionId = this.initialSnapshot?.sessionId ?? options.session.id;
        this.branch = this.currentBranch(this.initialSnapshot);
        this.operations = this.createLedger(options.operations);
        this.historyLimit = options.historyPageSize ?? Infinity;
        if (options.targetSelection) this.targets = new SessionCallTargets(options.commands, () => {options.onTargetsChanged?.(this.targets!.getSnapshot()); this.publish();}, options.autoSelectFirstTarget !== false, options.filterAgents, options.initialTargets);
        this.source = new ChatProjection(this.sessionId, options.onError,
            this.branch && options.session.refreshHistory ? () => this.refreshHistory() : undefined);
        this.actions = {...options.history, send: (input, context) => this.send(input, context), reconcile: id => this.reconcile(id) };
        if (options.historyPageSize) {
            this.actions.loadEarlier = async ({signal}) => {
                signal.throwIfAborted();
                if (this.current() && this.active) {this.historyLimit += options.historyPageSize!; this.publish();}
            };
            this.actions.loadHistoryForPrint = () => {
                if (this.current() && this.active) {this.historyLimit = Infinity; this.publish();}
            };
        }
        if (options.prepareSend || options.independentCalls) this.actions.prepareSend = (input, draft) => this.prepareSend(input, draft);
        if (options.kernel) {
            this.execution = new SessionExecution(options.kernel, this.sessionId, () => this.historyGroups(),
                () => this.current() && !options.readOnly, () => this.publish(), error => options.onError?.(error), options.structuredInputDialog, options.readExecution, options.initialExecution);
            const allowed = (context: OperationContext) => !options.readOnly && this.active && this.current() && context.viewId === this.source.getSnapshot().viewId;
            this.actions.cancel = (ref, context) => allowed(context) ? this.execution!.cancel(ref, context) : Promise.resolve(rejected(context, 'STALE_VIEW', 'Execution control unavailable'));
            this.actions.respond = (input, context) => allowed(context) ? this.execution!.respond(input, context) : Promise.resolve(rejected(context, 'STALE_VIEW', 'Interaction control unavailable'));
        }
        if (options.composerCommands) this.actions.command = (input, context) => this.command(input, context);
        this.releases = [options.session.onEvent(event => {
            if (this.current() && event?.type==='tool:progress' && event.payload.call.name==='session_batch') {
                const part=batchPart(event.payload.call.progress.output);
                if(part)this.batch={callId:event.payload.call.toolId,part,revision:(this.batch?.revision??0)+1};
                this.publish();
                return;
            }
            if ((event?.type==='tool:success'||event?.type==='tool:error') && this.batch?.callId===event.payload.call.toolId)
                this.batch=undefined;
            if(event?.type==='finished')this.batch=undefined;
            if (this.current() && event?.type === 'instructions:changed') this.observeQueue(event.payload);
            this.publish();
            if (event?.type === 'stream:content' || event?.type === 'stream:thinking'
                || event?.type === 'message:updated' && typeof event.payload.delta === 'string') return;
            void this.execution?.refresh();
        }), options.operations.subscribe(() => {this.publish(); this.scheduleIndependentAdmission();})];
        if (options.composerCommands?.subscribe) this.releases.push(options.composerCommands.subscribe(() => this.publish()));
        if (options.subscribeInput) this.releases.push(options.subscribeInput(() => this.publish()));
        for (const id of options.initialCommittedSubmissions ?? []) this.confirmed.add(id);
        this.publish();
        if (this.targets && !options.initialTargets) void this.targets.refresh();
        if (!options.initialExecution) void this.execution?.refresh();
        this.scheduleIndependentAdmission();
    }
    private createLedger(ledger: OperationLedger): OperationLedger {
        return {...ledger, getSnapshot: () => ledger.getSnapshot().filter(record => {
            const value = record.input as {sessionRequest?: SubmissionRequest; request?: SubmissionRequest} | null;
            const branch = value?.sessionRequest?.expectedBranch ?? value?.request?.expectedBranch;
            return record.conversationId !== this.sessionId || branch === undefined || branch === this.branch;
        }), register: async record => {
            const input = record.input as unknown as ChatSubmission;
            if (record.kind !== 'send') return ledger.register(record);
            if (!this.current() || this.options.readOnly) throw Object.assign(new Error('Session input is unavailable'), {code: 'SESSION_INPUT_UNAVAILABLE'});
            const independent = this.independentInputs.delete(input);
            if (independent && (!this.options.independentCalls || !input.target)) throw new Error('Independent calls require an enabled published target');
            if (independent && !this.branch) throw Object.assign(new Error('Independent calls require an observed branch'), {code: 'CALL_BRANCH_REQUIRED'});
            if (input.context !== undefined && (!this.options.contextSelection || !input.target))
                throw Object.assign(new Error('Context selection requires a published target and host support'), {code: 'CONTEXT_SELECTION_UNAVAILABLE'});
            if (!input?.target) return ledger.register(record);
            let request = this.targetRequest(input, record.context.operationId, record.draft);
            if (this.options.prepareRequest) request = await this.options.prepareRequest(request, input);
            if (request.expectedSessionId !== this.sessionId || request.expectedBranch !== this.branch || request.submission?.id !== record.context.operationId)
                throw new Error('Prepared submission identity differs from the frozen view');
            if (this.options.prepareAttachments) request.attachments = await this.options.prepareAttachments(input, record.context.operationId);
            if (!this.current() || this.options.readOnly) throw Object.assign(new Error('Session binding changed while preparing input'), {code: 'STALE_VIEW'});
            const frozen = {...input, ...(input.input && request.source.kind === 'arguments' ? {input: {...input.input, values: request.source.value}} : {}), sessionRequest: request,
                ...(independent ? {independentTitle: input.target.id} : {})};
            const captured = JSON.parse(JSON.stringify(frozen));
            if (!ledger.getSnapshot().some(item => item.context.operationId === record.context.operationId))
                await verifyInputContext(captured.context, query => this.readContextOptions(query), record.context.operationId);
            return ledger.register({...record, input: captured});
        }};
    }
    private currentBranch(snapshot = this.options.session.getSnapshot?.()): string | undefined {
        return this.options.branch?.(snapshot) ?? snapshot?.view?.manifest.currentBranch;
    }
    private current(snapshot = this.options.session.getSnapshot?.()): boolean {
        return !this.closed && this.options.session.id === this.sessionId
            && (snapshot?.sessionId === undefined || snapshot.sessionId === this.sessionId)
            && this.currentBranch(snapshot) === this.branch;
    }
    private historyGroups(): SessionGroup[] {
        const observed = this.options.session.getSnapshot?.();
        return this.presentationSnapshot(this.current(observed) ? observed : undefined)?.sessions
            ?? this.options.session.getSessions();
    }
    observeAttachedExecution(task: import('@nestos/durable-kernel/contracts').TaskRecord): boolean {
        return this.execution?.observeAttached(task) ?? false;
    }
    async refreshBoundExecution(snapshot: SessionSnapshot): Promise<void> {
        if (snapshot.sessionId !== this.sessionId || this.currentBranch(snapshot) !== this.branch) return;
        this.initialSnapshot = snapshot;
        this.publish();
        await this.execution?.refresh();
    }
    private executionState(snapshot: SessionSnapshot | undefined, running: boolean) {
        const started = Date.now(), queue = snapshot?.instructionQueue ?? this.options.initialQueue;
        const head = queue?.sessionId === this.sessionId ? queue.items[0] : undefined;
        const reason = this.execution?.interruption ?? head?.observation?.code;
        const code = reason && (/^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : 'QUEUE_EXECUTION_INDETERMINATE');
        if (code) {
            if (this.source.getSnapshot().error?.code !== code) historyLog.warn('chat.execution', {
                operation: 'chat.execution', sessionId: this.sessionId, operationId: head?.id ?? this.source.getSnapshot().viewId,
                stage: 'observe', result: 'blocked', code, durationMs: Date.now() - started});
            const message = t(code === 'LLM_INDETERMINATE' ? 'chat.execution.modelInterrupted' : 'chat.execution.unconfirmed');
            return {execution: 'unknown', error: {code, message}} as const;
        }
        return {execution: this.execution?.waiting ? 'waiting-input' : running ? 'running' : 'idle'} as const;
    }
    private publish(): void {
        if (this.closed) return;
        const observed = this.options.session.getSnapshot?.(), current = this.current(observed);
        const snapshot = this.presentationSnapshot(current ? observed : undefined);
        if (!current && !snapshot) {
            this.presentation?.setActive(false);
            if (!this.closed) this.source.publish({...this.source.getSnapshot(), allowed: [], interactions: [],
                error: {code: 'STALE_VIEW', message: t('callable.submission.unavailable')}});
            return;
        }
        this.observeQueue(snapshot?.instructionQueue);
        const records = this.operations.getSnapshot();
        const {messages, hasEarlier, earlierSubmissions} = this.projectHistory(snapshot?.sessions ?? this.options.session.getSessions(), records);
        const running = this.execution?.running || (current ? this.options.session.isGenerating() : snapshot?.isRunning);
        this.source.publish({ title: this.snapshotTitle(snapshot?.view?.manifest),
            messages, interactions: this.execution?.interactions ?? [], selectors: this.options.selectors?.(), commands: this.options.composerCommands?.getSnapshot(),
            inputContract: this.options.inputContract?.(), loading: false,
            ...(this.targets ? {callTargets: this.targets.getSnapshot()} : {}),
            operationReceipts: records.filter(record => record.conversationId === this.sessionId && record.kind === 'send'
                && this.queued.has(record.context.operationId)).map(record => ({status: 'accepted', operationId: record.context.operationId})),
            operationMessages: earlierSubmissions.map(record => ({operationId: record.context.operationId, message: null})),
            executionRef: this.execution?.executionRef,
            submissionMode: running ? 'queue' : 'send',
            ...this.executionState(snapshot, !!running), connection: 'online', hasEarlier,
            allowed: this.options.readOnly || !current ? [] : ['send', ...(this.execution?.executionRef ? ['cancel' as const] : []),
                ...(this.execution?.interactions.some(item => item.kind !== 'unsupported') ? ['respond' as const] : []), ...(this.options.composerCommands ? ['command' as const] : []),
                ...(this.options.history?.edit ? ['edit' as const] : []), ...(this.options.history?.retry ? ['retry' as const] : [])] });
        for (const id of [...messages.map(message => message.submissionId), ...earlierSubmissions.map(record => record.context.operationId)]) {
            if (id && !this.confirmed.has(id) && !this.requestingReceipt.has(id))
                void this.check(id).then(accepted => {if (accepted) this.publish();}).catch(error => this.options.onError?.(error));
        }
    }
    private presentationSnapshot(observed?: SessionSnapshot): SessionSnapshot | undefined {
        const initial = this.initialSnapshot;
        if (!initial || !observed) return initial ?? observed;
        const groups = new Map(observed.sessions.map(group => [group.id, group]));
        const revision = observed.view?.manifest.revision ?? 0;
        if (revision > (initial.view?.manifest.revision ?? 0)) return this.acceptPresentation(observed);
        if (!initial.sessions.every(group => groups.has(group.id))) return initial;
        const executions = new Map(initial.sessions.flatMap(group =>
            group.execution && !groups.get(group.id)?.execution ? [[group.id, group.execution] as const] : []));
        if (!executions.size) return this.acceptPresentation(observed);
        return {...observed, sessions: observed.sessions.map(group =>
            executions.has(group.id) ? {...group, execution: executions.get(group.id)} : group)};
    }
    private acceptPresentation(snapshot: SessionSnapshot): SessionSnapshot {
        this.initialSnapshot = undefined;
        return snapshot;
    }
    private projectHistory(groups: SessionGroup[], records: readonly OperationRecord[]) {
        const start = this.historyStart(groups), earlier = groups.slice(0, start), visible = groups.slice(start);
        const submissions = new Map(records.filter(record => record.conversationId === this.sessionId && (record.kind === 'send' || record.kind === 'command'))
            .map(record => [`round-${record.context.operationId}-user`, record]));
        const recordFor = (group: SessionGroup) => this.historyOperation(group, submissions.get(group.id));
        const projected = visible.map(group => this.projectHistoryGroup(group, recordFor(group)));
        const messages=[...(this.presentation?.merge(projected, visible, earlier) ?? projected.flat())];
        if(this.batch) {
            const {part,revision}=this.batch;
            const last=messages.at(-1);
            if(last?.role!=='assistant') {
                const placeholder:SessionGroup={id:'live-'+part.id,role:'assistant',timestamp:last?.timestamp??0};
                messages.push({...projectGroup(placeholder,undefined,this.confirmed,false),parts:[part],revision,allowed:[]});
            } else {
                const parts=last.parts.some(p=>p.id===part.id)?last.parts.map(p=>p.id===part.id?part:p):[...last.parts,part];
                messages[messages.length-1]={...last,parts,revision:last.revision+revision};
            }
        }
        return {
            messages,
            hasEarlier: start > 0,
            earlierSubmissions: earlier.flatMap(group => recordFor(group) ?? []),
        };
    }
    private historyOperation(group: SessionGroup, record?: OperationRecord): OperationRecord | undefined {
        const actual = group.committedSource, id = record?.context.operationId;
        if (!actual || !id || this.confirmed.has(id) || group.role !== 'user' || group.roundId !== id || record.kind !== 'send') return record;
        const expected = this.expectedSubmission(id, record);
        if (expected.id === id && sameSource(actual, expected.source)) this.confirmed.add(id);
        return record;
    }
    private historyStart(groups: SessionGroup[]): number {
        if (this.historySize >= this.historyLimit) this.historyLimit += Math.max(0, groups.length - this.historySize);
        this.historySize = groups.length;
        let start = Math.max(0, groups.length - this.historyLimit);
        const id = groups[start]?.roundId ?? groups[start]?.persistedNodeId;
        while (start > 0 && id && (groups[start - 1].roundId ?? groups[start - 1].persistedNodeId) === id) start--;
        this.historyLimit = Math.max(this.historyLimit, groups.length - start);
        return start;
    }
    private projectHistoryGroup(group: SessionGroup, operation?: OperationRecord) {
        const parts = splitUserMessages(group, projectGroup(group, operation, this.confirmed, !!this.options.openOutputs));
        const editable = !!this.options.history && !this.options.readOnly;
        return parts.map((message, index) => ({...message, allowed: editable && index === parts.length - 1 ? [
            ...(message.role === 'user' && !group.callInput?.admitted && this.options.history?.edit ? ['edit' as const] : []),
            ...(this.options.history?.retry ? ['retry' as const] : []),
        ] : []}));
    }
    private observeQueue(queue?: import('@nestos/llm-session/contracts').SessionInstructionQueue): void {
        if (queue?.sessionId !== this.sessionId) return;
        for (const item of queue.items) {
            const submission = item.sendIntent?.submission, expected = this.submission(item.id);
            if (this.independentTitle(item.id)) continue;
            if (this.queued.has(item.id) || this.requestingReceipt.has(item.id) || submission?.id !== item.id || !sameSource(submission.source, expected.source)) continue;
            void this.checkAdmission(item.id).then(accepted => {if (accepted) this.publish();})
                .catch(error => this.options.onError?.(error));
        }
    }
    private checkAdmission(operationId: string): Promise<boolean> {
        if (this.queued.has(operationId)) return Promise.resolve(true);
        const existing = this.admissionChecks.get(operationId);
        if (existing) return existing;
        const record = this.options.operations.getSnapshot().find(item => item.context.operationId === operationId && item.kind === 'send'
            && item.conversationId === this.sessionId);
        const input = record?.input as unknown as ChatSubmission | undefined;
        if (!input?.target && !(input as {request?: SubmissionRequest} | undefined)?.request?.target) return Promise.resolve(false);
        const request = this.frozenRequest(operationId);
        const title = this.independentTitle(operationId), started = Date.now();
        const pending = this.options.commands.execute<import('@nestos/llm-session/contracts').SubmissionReceipt>(
            title ? IndependentCallCommand.Inspect : SessionCommand.InspectSubmissionReceipt,
            title ? {request, title} : request).then(receipt => {
                if (title) assertIndependentReceipt(receipt as IndependentCallReceipt, this.sessionId);
                if (!receipt || receipt.operationId !== operationId || !['accepted', 'unknown'].includes(receipt.status))
                    throw new Error('Submission receipt differs from the frozen request');
                if (receipt.status === 'accepted') this.queued.add(operationId);
                return receipt.status === 'accepted';
            }).catch(error => {if (title) logIndependentRead(error, operationId, started); throw error;})
            .finally(() => {if (this.admissionChecks.get(operationId) === pending) this.admissionChecks.delete(operationId);});
        this.admissionChecks.set(operationId, pending); return pending;
    }
    private submission(operationId: string): SessionSubmission {
        const record = this.options.operations.getSnapshot().find(item => item.context.operationId === operationId && item.conversationId === this.sessionId);
        const expected = this.expectedSubmission(operationId, record);
        if (expected.id !== operationId || !expected.source) throw new Error('Prepared submission identity differs from the operation');
        return expected;
    }
    private expectedSubmission(operationId: string, record?: OperationRecord): SessionSubmission {
        const input = record?.input as {sessionRequest?: SubmissionRequest; request?: SubmissionRequest} | undefined;
        return input?.sessionRequest?.submission ?? input?.request?.submission ?? this.options.resolveSubmission?.(operationId)
            ?? { id: operationId, source: { kind: 'conversation', ownerId: this.sessionId, id: operationId } };
    }
    private check(operationId: string): Promise<boolean> {
        if (this.confirmed.has(operationId)) return Promise.resolve(true);
        const previous = this.checking.get(operationId);
        if (previous) return previous;
        const pending = Promise.resolve().then(() => this.options.hasCommittedSubmission(this.submission(operationId)))
            .then(accepted => { if (accepted) this.confirmed.add(operationId); return accepted; })
            .finally(() => this.checking.delete(operationId));
        this.checking.set(operationId, pending); return pending;
    }
    private async send(input: Parameters<NonNullable<ConversationActions['send']>>[0], context: OperationContext): Promise<OperationReceipt> {
        if (this.options.readOnly) return rejected(context, 'READ_ONLY', 'Conversation is read-only');
        if (!this.current() || context.viewId !== this.source.getSnapshot().viewId)
            return rejected(context, 'STALE_VIEW', 'Observation binding expired');
        const checkScope = !this.options.initialTargets || !!this.independentTitle(context.operationId);
        if (checkScope && input.target?.kind === 'agent' && this.options.filterAgents &&
            !(await this.options.filterAgents([input.target.id])).includes(input.target.id))
            return rejected(context, 'AGENT_PROJECT_SCOPE_DENIED', t('agentWorkspace.scopeDenied'));
        const choice = input.target && this.targets?.find(input.target);
        if (this.targets && (!input.target || !choice)) return rejected(context, 'STALE_CALL_TARGET', 'Published call target changed; select it again');
        const contract = this.targets ? choice?.inputContract : this.options.inputContract?.();
        if (!validInputContract(input, contract))
            return rejected(context, 'STALE_INPUT_SIGNATURE', 'Target or input signature changed; review the arguments before sending');
        if (input.target) return this.submitTarget(input, context);
        const agentId = input.input?.targetId ?? input.selection?.agentId ?? 'default';
        await this.options.commands.execute(SessionCommand.Send, { text: input.text, agentId,
            ...(input.input ? {overrides: {flowParameters: structuredClone(input.input.values), flowExpectedSignature: {...input.input.signature}}} : {}),
            files: input.attachments.map(file => ({ name: file.name, type: file.mimeType ?? '', path: file.id })),
            sendIntent: { ...createAgentSendIntent(agentId), submission: this.submission(context.operationId) } });
        return this.reconcile(context.operationId);
    }
    private async submitTarget(input: ChatSubmission, context: OperationContext): Promise<OperationReceipt> {
        const target = input.target;
        if (!this.targets || !isTargetRef(target)) return rejected(context, 'INVALID_CALL_TARGET', 'Unsupported call target');
        const request = this.frozenRequest(context.operationId), title = this.independentTitle(context.operationId);
        if (title) {
            const receipt = await this.options.commands.execute<IndependentCallReceipt>(IndependentCallCommand.Submit, {request, title});
            assertIndependentReceipt(receipt, this.sessionId);
            if (receipt.operationId !== context.operationId) throw new Error('Independent call operation identity mismatch');
            if (receipt.status === 'accepted') {this.queued.add(context.operationId); this.publish(); return {status: 'accepted', operationId: context.operationId};}
        } else if (this.options.initialTargets) return this.submitWithReceipt(request, context);
        else await this.options.commands.execute(SessionCommand.Submit, request);
        return this.reconcile(context.operationId);
    }
    private async submitWithReceipt(request: SubmissionRequest, context: OperationContext): Promise<OperationReceipt> {
        const {operationId} = context;
        this.requestingReceipt.add(operationId);
        try {
            const receipt = await this.options.commands.execute<import('@nestos/llm-session/contracts').SubmissionReceipt | string>(
                SessionCommand.Submit, {...request, returnReceipt: true});
            if (receipt && typeof receipt === 'object') {
                if (receipt.operationId !== operationId) throw new Error('Submission receipt differs from the frozen request');
                if (receipt.status === 'accepted') {
                    this.queued.add(operationId);
                    if (receipt.evidence === 'history') this.confirmed.add(operationId);
                    this.requestingReceipt.delete(operationId);
                    this.publish();
                    return {status: 'accepted', operationId};
                }
            }
            return this.reconcile(operationId);
        } catch (error) {
            if ((error as {code?: string})?.code === 'AGENT_PROJECT_SCOPE_DENIED')
                return rejected(context, 'AGENT_PROJECT_SCOPE_DENIED', t('agentWorkspace.scopeDenied'));
            throw error;
        } finally {this.requestingReceipt.delete(operationId);}
    }
    get independentEnabled(): boolean {return this.options.independentCalls === true;}

    canRunIndependent(draft: ComposerDraft): boolean {
        return !!(this.options.independentCalls && this.active && !this.options.readOnly && this.current() && this.branch
            && draft.target && this.targets?.find(draft.target) && draft.context?.value == null
            && !isCommandInput(draft.text) && !isDirectCommandInput(draft.text));
    }

    runIndependent(view: Pick<ChatView, 'getDraft' | 'submit'>): Promise<void> {
        const draft = view.getDraft();
        if (!this.canRunIndependent(draft)) return Promise.reject(independentInputError());
        // ChatView calls prepareSend synchronously before its first await. No choice is written into the draft.
        this.independentDraft = draft;
        try {return view.submit();}
        finally {this.independentDraft = undefined;}
    }

    private async prepareSend(input: ChatSubmission, draft: ComposerDraft) {
        const requested = this.independentDraft;
        this.independentDraft = undefined;
        if (requested) {
            if (requested !== draft || !this.canRunIndependent(draft)) throw independentInputError();
            this.independentInputs.add(input);
        }
        return this.options.prepareSend ? this.options.prepareSend(input, draft)
            : {operationId: randomUUID(), viewId: this.source.getSnapshot().viewId};
    }

    private independentTitle(operationId: string): string | undefined {
        const record = this.options.operations.getSnapshot().find(item => item.context.operationId === operationId
            && item.kind === 'send' && item.conversationId === this.sessionId);
        return (record?.input as {independentTitle?: string} | undefined)?.independentTitle;
    }
    private pendingIndependent() {
        return this.operations.getSnapshot().filter(record => record.conversationId === this.sessionId && record.kind === 'send'
            && ['submitting', 'unknown'].includes(record.status) && !this.queued.has(record.context.operationId)
            && this.independentTitle(record.context.operationId)
            && (record.input as {sessionRequest?: SubmissionRequest}).sessionRequest?.expectedBranch === this.branch);
    }
    private scheduleIndependentAdmission(): void {
        clearTimeout(this.admissionTimer);
        if (this.presentation || !this.pendingIndependent().length) return;
        if (!this.closed && this.active) this.admissionTimer = setTimeout(() => {void this.observeIndependentAdmission();}, 1000);
    }
    private async observeIndependentAdmission(): Promise<void> {
        if (!this.current() || !this.active) return;
        const pending = this.pendingIndependent();
        try {
            await Promise.all(pending.map(record => this.checkAdmission(record.context.operationId)
                .catch(error => {this.options.onError?.(error); return false;})));
            if (this.current() && this.active) this.publish();
        } finally {this.scheduleIndependentAdmission();}
    }
    setActive(active: boolean): void {if (this.active === active) return; this.active = active; this.execution?.setActive(active); this.admissionChecks.clear(); this.presentation?.setActive(active && this.current()); this.scheduleIndependentAdmission();}
    private frozenRequest(operationId: string): SubmissionRequest {
        const record = this.options.operations.getSnapshot().find(item => item.context.operationId === operationId && item.kind === 'send'
            && item.conversationId === this.sessionId);
        const input = record?.input as {sessionRequest?: SubmissionRequest; request?: SubmissionRequest} | undefined;
        const request = input?.sessionRequest ?? input?.request;
        if (request?.expectedSessionId !== this.sessionId || request.submission?.id !== operationId)
            throw Object.assign(new Error('Frozen submission context is unavailable'), {code: 'SUBMISSION_CONTEXT_MISSING'});
        return structuredClone(request);
    }
    private targetRequest(input: ChatSubmission, operationId: string, draft?: import('@nestos/llm-ui').ComposerDraft): import('@nestos/llm-session/contracts').SubmissionRequest {
        const target = input.target!;
        if (!isTargetRef(target)) throw Object.assign(new Error('Invalid frozen call target'), {code: 'SUBMISSION_TARGET_INVALID'});
        const context = prepareInputContextDraft(input.context, {sessionId: this.sessionId, branchId: this.branch, target});
        const source = {kind: 'composer', text: input.text, attachments: input.attachments.map(file => ({...file})),
            values: structuredClone(input.input?.values ?? {})} as FlowCallSource;
        return {expectedSessionId: this.sessionId, expectedBranch: this.branch, target: {kind: target.kind, id: target.id, version: target.version}, expectedTarget: {...target}, source,
            attachments: input.attachments.map(file => ({name: file.name, type: file.mimeType ?? '', path: file.id})),
            ...(input.input || context || this.options.executionOverrides ? {overrides: {...this.options.executionOverrides?.(input, draft), ...(context ? {harnessConversation: context.selection} : {}),
                ...(input.input ? {flowExpectedSignature: {...input.input.signature,
                    id: input.input.signature.id as import('@nestos/llm-flow/contracts').FlowId}} : {})}} : {}), submission: this.submission(operationId)};
    }
    private command(input: CommandSubmission, context: OperationContext): Promise<OperationReceipt> {
        if (this.options.readOnly) return Promise.resolve(rejected(context, 'READ_ONLY', 'Conversation is read-only'));
        if (!this.current() || context.viewId !== this.source.getSnapshot().viewId)
            return Promise.resolve(rejected(context, 'STALE_VIEW', 'Observation binding expired'));
        const target = this.options.composerCommands?.getSnapshot().find(command => command.id === input.target.id
            && command.revision === input.target.expectedRevision && command.kind === input.kind && !command.disabled);
        return target ? this.options.composerCommands!.execute(input, context)
            : Promise.resolve(rejected(context, 'STALE_COMMAND', 'Command changed or is unavailable'));
    }
    private async reconcile(operationId: string): Promise<OperationReceipt> {
        const ledger = this.options.operations;
        const action = ledger.getSnapshot().find(record => record.conversationId === this.sessionId && record.context.operationId === operationId);
        if (this.execution && (action?.kind === 'cancel' || action?.kind === 'respond')) return this.execution.reconcile(operationId, ledger);
        const callControls = new CallControlOperations(ledger, this.options.commands, this.sessionId);
        if (callControls.has(operationId)) return callControls.reconcile(operationId);
        const invocations = new InvocationOperations(ledger, this.options.commands, this.sessionId);
        if (invocations.has(operationId)) return invocations.reconcile(operationId);
        const controls = new ControlOperations(ledger, this.options.commands, this.sessionId);
        if (controls.has(operationId)) return controls.reconcile(operationId);
        if (ledger.getSnapshot().some(record => record.context.operationId === operationId && record.kind === 'command') && this.options.composerCommands)
            return this.options.composerCommands.reconcile(operationId);
        const record = ledger.getSnapshot().find(item => item.context.operationId === operationId && item.kind === 'send' && item.conversationId === this.sessionId);
        if ((record?.input as ChatSubmission | undefined)?.target || (record?.input as {request?: SubmissionRequest} | undefined)?.request?.target)
            return await this.checkAdmission(operationId) ? {status: 'accepted', operationId}
                : {status: 'unknown', operationId, message: 'No durable admission evidence is visible yet'};
        if (await this.check(operationId)) {
            this.publish(); return { status: 'accepted', operationId };
        }
        return { status: 'unknown', operationId, message: 'No committed submission evidence is visible yet' };
    }
    dispose(): void {
        if (this.closed) return;
        this.closed = true; this.execution?.dispose(); this.presentation?.destroy(); clearTimeout(this.admissionTimer); this.releases.forEach(release => release());
        this.targets?.dispose();
    }
    confirmTitle(manifest: {title: string; revision?: number}): void {
        this.confirmedTitle = {title: manifest.title, revision: manifest.revision, previous: this.source.getSnapshot().title};
        this.publish();
    }
    private snapshotTitle(manifest?: {title: string; revision?: number}): string {
        const receipt = this.confirmedTitle;
        if (!receipt) return manifest?.title ?? this.options.title ?? '';
        if (!manifest) return receipt.title;
        if (manifest.revision !== undefined && receipt.revision !== undefined)
            return manifest.revision < receipt.revision ? receipt.title : manifest.title;
        return manifest.title === receipt.previous ? receipt.title : manifest.title;
    }
    async refreshTargets(force = true, refreshCalls = force): Promise<void> {
        // Call history is scoped by the bound session and branch, not the target catalog.
        await Promise.all([
            force ? this.targets?.refreshCurrent() : this.targets?.refresh(),
            refreshCalls ? this.presentation?.refresh() : undefined,
        ]);
    }
    private refreshHistory(): Promise<void> {
        if (!this.active || !this.current() || !this.branch) return Promise.resolve();
        return this.historyRefresh ??= this.options.session.refreshHistory!(this.sessionId, this.branch)
            .then(() => {if (this.active && this.current()) this.publish();})
            .finally(() => {this.historyRefresh = undefined;});
    }
    async refreshCommittedResponse(completedAt: number): Promise<void> {
        if (!this.active || !this.current() || !this.source.refresh || completedAt <= this.observedCompletion) return;
        if (this.hasResponseAt(completedAt)) {this.observedCompletion = completedAt; return;}
        const started = performance.now(), operationId = randomUUID();
        try {
            await this.source.refresh();
            if (!this.active || !this.current()) return;
            if (this.hasResponseAt(completedAt)) {
                this.observedCompletion = completedAt;
                historyLog.debug('chat.history.refresh', {operationId, sessionId: this.sessionId, stage: 'committed-response',
                    result: 'success', durationMs: Math.round(performance.now() - started)});
            } else this.reportResponseRefresh(operationId, started, 'SESSION_RESPONSE_NOT_PROJECTED');
        } catch (error) {
            if (!this.active || !this.current()) return;
            const code = (error as {code?: string})?.code;
            this.reportResponseRefresh(operationId, started, code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SESSION_HISTORY_REFRESH_FAILED');
        }
    }
    private hasResponseAt(completedAt: number): boolean {
        return this.source.getSnapshot().messages.some(message => message.role === 'assistant'
            && message.state === 'complete' && (message.timing?.completedAt ?? 0) >= completedAt);
    }
    private reportResponseRefresh(operationId: string, started: number, code: string): void {
        const diagnostic = {operation: 'chat.history.refresh', operationId, sessionId: this.sessionId, stage: 'committed-response',
            result: 'failure' as const, code, durationMs: Math.round(performance.now() - started)};
        try {void Promise.resolve(this.options.reportClientDiagnostic?.(diagnostic)).catch(() => {});}
        catch { /* Diagnostic delivery cannot change the refreshed history. */ }
    }
    get outputsRenderer() {return this.options.openOutputs ? outputRenderer(async taskId => {if (this.current() && this.active) await this.options.openOutputs!(taskId);}) : undefined;}
    get instructionQueue() {
        if (!this.options.instructionQueue) return undefined;
        return {commands: this.options.commands, sessionId: this.sessionId,
            current: () => !this.options.readOnly && this.active && this.current(),
            snapshot: () => this.current() ? this.options.session.getSnapshot?.().instructionQueue ?? this.options.initialQueue : undefined};
    }
    get contextSelection(): boolean {return !!this.options.contextSelection;}
    supportsContextTarget(target: TargetRef | undefined): boolean {return this.options.supportsContext ? this.options.supportsContext(target) : true;}
    contextScope() {return this.current() && this.branch ? {sessionId: this.sessionId, branchId: this.branch} : undefined;}
    readContextOptions(query: ContextOptionsQuery): Promise<ContextOptionsPage> {return this.options.commands.execute(SessionCommand.ContextOptions, query);}
    prepareCalls(): void {
        if (this.presentation || !this.options.independentCalls || !this.branch || this.closed || this.options.readOnly) return;
        clearTimeout(this.admissionTimer);
        this.presentation = new SessionCallPresentation(this.options.commands, this.sessionId, () => this.branch!, this.operations,
            () => this.publish(), this.options.openChild, this.options.interactionDrafts, this.options.initialCalls);
        if (!this.active || !this.current()) this.presentation.setActive(false);
    }
    mountCalls(): SessionCallPresentation | undefined {
        if (this.presentationMounted) throw new Error('The Session binding already owns a call presentation');
        this.prepareCalls(); this.presentationMounted = !!this.presentation;
        return this.presentation;
    }
    releaseCalls(presentation?: SessionCallPresentation): void {
        if (!presentation || this.presentation !== presentation) return;
        presentation.destroy(); this.presentation = undefined; this.presentationMounted = false; this.publish(); this.scheduleIndependentAdmission();
    }
}
function validInputContract(input: ChatSubmission, contract?: ComposerInputContract): boolean {
    if (!input.input) return !contract;
    const {targetId, signature} = input.input;
    const selected = input.selection?.targetId ?? input.selection?.agentId;
    const expected = input.input.target, actual = contract?.target;
    const sameTarget = !actual || !expected ? actual === expected : actual.kind === expected.kind && actual.id === expected.id
        && actual.version === expected.version && actual.digest === expected.digest;
    return !!contract && sameTarget && (!selected || selected === targetId) && targetId === contract.targetId
        && signature.id === contract.signature.id && signature.revision === contract.signature.revision && signature.digest === contract.signature.digest;
}
export {createRetainedSessionChatView as createSessionChatView} from './session-view';
export type {SessionChatView} from './session-view';

function splitUserMessages(group: SessionGroup, message: import('@nestos/llm-ui').ChatMessage): import('@nestos/llm-ui').ChatMessage[] {
    if (group.role !== 'user' || !group.inputMessages || group.inputMessages.length < 2) return [message];
    return group.inputMessages.map((input, index, inputs) => ({...message, id: `${group.id}:input:${index}`,
        ...(index === inputs.length - 1 ? {} : {submissionId: undefined}),
        parts: [{id: 'body', kind: 'markdown', text: typeof input.content === 'string' ? input.content : JSON.stringify(input.content)},
            ...((index === inputs.length - 1 ? message.parts : []).filter(part => part.kind === 'json')),
            ...(input.attachments ?? []).map((attachment, number) => ({id: `attachment-${number}`, kind: 'attachment' as const,
                file: {id: typeof attachment.source === 'string' ? attachment.source : attachment.name ?? attachment.filename ?? '',
                    name: attachment.name ?? attachment.filename ?? '', mimeType: attachment.mimeType}}))]}));
}
function independentInputError(): Error {
    return Object.assign(new Error(t('callable.independent.unsupported')), {code: 'INDEPENDENT_INPUT_UNAVAILABLE'});
}

function rejected(context: OperationContext, code: string, message: string): OperationReceipt {
    return { status: 'rejected', operationId: context.operationId, code, message };
}
function sameSource(actual: SessionSubmission['source'], expected: SessionSubmission['source']): boolean {
    return !!actual && !!expected && actual.kind === expected.kind && actual.ownerId === expected.ownerId && actual.id === expected.id;
}
function projectGroup(group: SessionGroup, operation: OperationRecord | undefined, confirmed: ReadonlySet<string>, outputs: boolean) {
    const parts: MessagePart[] = group.role === 'user' ? [{ id: 'body', kind: 'markdown', text: group.content ?? '' }]
        : projectNode(group.executionRoot);
    const input = group.role === 'user' ? group.callInput?.admitted?.parameters ?? getOperationCallInput(operation)?.values : undefined;
    if (input) parts.push({id: 'arguments', kind: 'json', value: input});
    for (const [index, file] of (group.files ?? []).entries()) parts.push({ id: `attachment-${index}`, kind: 'attachment',
        file: { id: file.path ?? file.name, name: file.name, mimeType: file.type } });
    if (outputs) parts.push(...messageOutputs(group));
    return { id: group.id, revision: 0, role: group.role, parts, timestamp: group.timestamp,
        timing: group.role === 'user' ? {submittedAt: operation?.submittedAt ?? group.timestamp} : {startedAt: group.executionRoot?.startTime,
            completedAt: group.executionRoot?.status === 'success' ? group.executionRoot.endTime : undefined,
            endedAt: ['failed', 'cancelled', 'aborted'].includes(group.executionRoot?.status ?? '') ? group.executionRoot?.endTime : undefined, scope: 'turn' as const},
        state: messageState(group.executionRoot?.status),
        submissionId: operation?.context.operationId,
        acceptance: operation && !confirmed.has(operation.context.operationId) ? 'optimistic' as const : 'confirmed' as const };
}
function toolSummary(node: ExecutionNode) {
    const name = node.data.toolCall?.name ?? node.name;
    if (!node.data.output || !['mail_search','mail_filter','collection_compare','collection_status','collection_read','collection_analyze'].includes(name)) return name;
    try {
        const {selected,read,failed,truncated,total,completed} = JSON.parse(node.data.output);
        if ([completed,total,failed].every(Number.isSafeInteger)) return t('superadmin.mail.progress',{completed,total,failed});
        if ([read,failed,truncated].every(Number.isSafeInteger)) return t('superadmin.mail.read',{read,failed,truncated});
        if (Number.isSafeInteger(selected)) return t('superadmin.mail.selected',{selected});
    } catch { /* Partial output has no verified counts yet. */ }
    return name;
}
function projectNode(node?: ExecutionNode): MessagePart[] {
    if (!node) return [];
    if (node.data.metaInfo?.flowInteraction || node.children?.some(child => child.data.metaInfo?.flowInteraction))
        return [...(node.children ?? []).flatMap(projectNode),
            ...(node.data.thought ? [{id: `${node.id}-thought`, kind: 'reasoning' as const, text: node.data.thought}] : []), flowNodeDocument(node), ...contextUsageParts(node)];
    const parts: MessagePart[] = [];
    if(node.executorType==='tool' && (node.data.toolCall?.name??node.name)==='session_batch') {
        const report=batchPart(node.data.output,{startTime:node.startTime,endTime:node.endTime,name:node.data.toolCall?.args?.name});
        if(report)parts.push(report);
    }
    if (node.executorType === 'tool') parts.push({ id: node.id, kind: 'tool', name: node.name,
        summary: toolSummary(node), detail: node.data.error ?? node.data.output,
        state: toolState(node.status) });
    else {
        if (node.data.thought) parts.push({ id: `${node.id}-thought`, kind: 'reasoning', text: node.data.thought });
        if (node.data.output) parts.push({ id: node.id, kind: 'markdown', text: node.data.output });
        if (node.data.error) {
            const text = node.data.error === 'TOOL_AUTH_REAUTHORIZE_REQUIRED'
                ? t('toolbox.connections.verificationReauthorize') + ' (' + node.data.error + ')' : node.data.error;
            parts.push({id: `${node.id}-error`, kind: 'markdown', text});
        }
    }
    return [...parts, ...(node.children ?? []).flatMap(projectNode), ...contextUsageParts(node)];
}

function assertIndependentReceipt(receipt: IndependentCallReceipt, caller: string): void {
    if (!receipt || receipt.callerSessionId !== caller || !['accepted', 'unknown'].includes(receipt.status)
        || receipt.status === 'accepted' && (!receipt.executionSessionId || receipt.executionSessionId === caller))
        throw Object.assign(new Error('Independent call receipt scope mismatch'), {code: 'CALL_SUBMISSION_RECEIPT_MISMATCH'});
}

function logIndependentRead(error: unknown, operationId: string, started: number): void {
    const supplied = (error as {code?: unknown})?.code;
    independentLog.warn('call.receipt', {operationId: /^[\w:-]{1,256}$/.test(operationId) ? operationId : undefined,
        stage: 'independent-admission-read', result: 'failure', durationMs: Date.now() - started,
        code: typeof supplied === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(supplied) ? supplied : 'CALL_RECEIPT_READ_FAILED'});
}

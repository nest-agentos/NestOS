import {executionInterruption, type ReadSessionExecution, type SessionExecutionTask} from '@nestos/app-contracts/services';
import {taskInputParameters} from '../flows/task-input-parameters';
import {createModuleLogger, t} from '@nestos/common';
import type {EditorTaskControlPlane, InteractionRecord, JsonValue, TaskRecord} from '@nestos/durable-kernel/contracts';
import type {ConversationActions, InteractionView, OperationContext, OperationLedger, OperationReceipt} from '@nestos/llm-ui';
import type {SessionGroup} from '@nestos/llm-session/contracts';
import {agentQuestionAnswer, agentQuestionFields} from '../components/input/agent-questions';

const terminal = (task: Pick<TaskRecord, 'status'>) => ['succeeded', 'failed', 'cancelled'].includes(task.status);
const log = createModuleLogger('session-chat-execution');
/** Observe only executions belonging to this fixed branch; Kernel owns every transition. */
export class SessionExecution {
    private tasks: SessionExecutionTask[] = [];
    private timer?: ReturnType<typeof setTimeout>;
    private reading?: Promise<void>;
    private active = true;
    private closed = false;
    private observationRevision = 0;
    constructor(private kernel: EditorTaskControlPlane, private sessionId: string, private groups: () => readonly SessionGroup[],
        private current: () => boolean, private changed: () => void, private failed: (error: unknown) => void, private readonly structuredInputDialog = false,
        private readonly readExecution?: ReadSessionExecution, initial?: SessionExecutionTask[]) {
        this.tasks = initial?.filter(task => this.owns(task)) ?? [];
        if (this.tasks.some(task => !terminal(task))) this.scheduleRefresh();
    }
    private roots(): Set<string> {return new Set(this.groups().flatMap(group => group.execution ? [group.execution.taskId] : []));}
    private owns(task: Pick<TaskRecord, 'id' | 'sessionId' | 'rootTaskId'>): boolean {const roots = this.roots(); return task.sessionId === this.sessionId && (roots.has(task.id) || roots.has(task.rootTaskId));}
    private usable(): boolean {return !this.closed && this.active && this.current();}
    get executionRef(): string | undefined {
        const roots = this.roots(), task = [...this.tasks].reverse().find(task => roots.has(task.id) && !terminal(task));
        return task ? JSON.stringify([task.id, task.epoch]) : undefined;
    }
    get interruption(): string | undefined {
        return this.tasks.find(task => task.interruption && !terminal(task) && this.owns(task))?.interruption;
    }
    get running(): boolean {return this.tasks.some(task => !terminal(task) && this.owns(task));}
    get waiting(): boolean {return this.tasks.some(task => !terminal(task) && this.owns(task) && Object.values(task.interactions).some(item => item.status === 'pending'));}
    get interactions(): InteractionView[] {
        return this.tasks.filter(task => !terminal(task) && this.owns(task)).flatMap(task => Object.values(task.interactions)
            .filter(request => request.status === 'pending' && !(this.structuredInputDialog && taskInputParameters(request))).map(request => projectInteraction(task.id, request)));
    }
    refresh(): Promise<void> {
        if (!this.usable()) return Promise.resolve();
        if (!this.roots().size) {clearTimeout(this.timer); if (this.tasks.length) {this.tasks = []; this.changed();} return Promise.resolve();}
        return this.reading ??= this.read().finally(() => {this.reading = undefined;});
    }
    /** An attached task may already have the current interaction record. */
    observeAttached(task: TaskRecord): boolean {
        if (!this.usable() || !this.owns(task)) return false;
        const previous = this.tasks.find(item => item.id === task.id);
        const epoch = task.control?.epoch ?? 0, interruption = executionInterruption(task);
        const interactions = Object.fromEntries(Object.entries(task.interactions).filter(([, item]) => item.status === 'pending'));
        if (previous?.status === task.status && previous.epoch === epoch
            && previous.interruption === interruption && samePending(previous.interactions, interactions)) return true;
        const started = Date.now();
        this.observationRevision++;
        this.tasks = [...this.tasks.filter(item => item.id !== task.id),
            ...(terminal(task) ? [] : [{id: task.id, rootTaskId: task.rootTaskId, sessionId: task.sessionId, status: task.status, epoch, interactions, interruption}])];
        this.changed();
        if (!this.reading && this.tasks.some(item => !terminal(item))) this.scheduleRefresh();
        log.debug('chat.execution', {operationId: task.id, sessionId: this.sessionId,
            stage: 'attached-status', result: 'success', durationMs: Date.now() - started, pending: Object.keys(interactions).length});
        return true;
    }
    private async read(): Promise<void> {
        clearTimeout(this.timer); const started = Date.now(), observationRevision = this.observationRevision;
        try {
            const tasks = this.readExecution ? await this.readExecution(this.sessionId)
                : (await this.kernel.listSessionTasks(this.sessionId)).map(task => ({...task, epoch: task.control?.epoch ?? 0, interruption: executionInterruption(task)}));
            if (!this.usable() || this.observationRevision !== observationRevision) return;
            this.tasks = tasks.filter(task => this.owns(task)); this.changed();
        } catch (error) {if (this.usable()) {trace('observe', '', started, error); this.failed(error);}}
        finally {if (this.usable() && this.tasks.some(task => !terminal(task))) this.scheduleRefresh();}
    }
    private scheduleRefresh(): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {void this.refresh();}, 1500);
    }
    async cancel(executionRef: string, context: OperationContext): Promise<OperationReceipt> {
        const [taskId, epoch] = JSON.parse(executionRef) as [string, number];
        return this.run(context, 'cancel', async () => {
            const handle = await this.kernel.openTask(taskId), task = (await handle.status()).task;
            if (!this.usable() || !this.roots().has(taskId) || !this.owns(task) || terminal(task) || (task.control?.epoch ?? 0) !== epoch)
                throw Object.assign(new Error('Execution changed; refresh before stopping'), {code: 'STALE_EXECUTION'});
            await handle.cancel('Cancelled from conversation', {requestId: context.operationId, expectedEpoch: epoch});
        });
    }
    async respond(input: Parameters<NonNullable<ConversationActions['respond']>>[0], context: OperationContext): Promise<OperationReceipt> {
        const [taskId, interactionId] = JSON.parse(input.id) as [string, string];
        return this.run(context, 'respond', async () => {
            const handle = await this.kernel.openTask(taskId), task = (await handle.status()).task;
            const request = task.interactions[interactionId];
            if (!this.usable() || !this.owns(task) || terminal(task) || request?.status !== 'pending' || request.requestedAt !== input.revision)
                throw Object.assign(new Error('Interaction changed; refresh before answering'), {code: 'STALE_INTERACTION'});
            const response = input.response;
            if (request.kind !== response.kind) throw new Error('Interaction response kind differs');
            const payload = payloadOf(request), fields = agentQuestionFields(payload.questions);
            if (response.kind === 'approval' && !approvalChoices(payload).some(item => item.id === response.decisionId))
                throw Object.assign(new Error('Unknown approval decision'), {code: 'TOOL_PERMISSION_DECISION_INVALID'});
            const value: JsonValue = input.response.kind === 'approval'
                ? approvalResponse(input.response)
                : fields.length ? agentQuestionAnswer(fields, input.response) : plainAnswer(input.response, payload);
            await handle.respond({interactionId, value}, {requestId: context.operationId});
        });
    }
    async reconcile(operationId: string, ledger: OperationLedger): Promise<OperationReceipt> {
        const record = ledger.getSnapshot().find(item => item.context.operationId === operationId && item.conversationId === this.sessionId);
        if (record?.status === 'accepted') return {operationId, status: 'accepted'};
        if (record?.kind === 'respond') {
            const input = record.input as unknown as {id: string; revision: number};
            const [taskId, interactionId] = JSON.parse(input.id) as [string, string];
            const task = (await (await this.kernel.openTask(taskId)).status()).task;
            const request = task.interactions[interactionId];
            if (task.sessionId === this.sessionId && request?.responseRequestId === operationId && request.requestedAt === input.revision)
                return {operationId, status: 'accepted'};
        }
        // A terminal task alone cannot prove admission of this specific cancellation.
        return {operationId, status: 'unknown', message: t('chat.submission.unconfirmed')};
    }
    private async run(context: OperationContext, stage: string, action: () => Promise<void>): Promise<OperationReceipt> {
        const started = Date.now();
        try {await action(); trace(stage, context.operationId, started); void this.refresh(); return {operationId: context.operationId, status: 'accepted'};}
        catch (error) {trace(stage, context.operationId, started, error); throw error;}
    }
    setActive(active: boolean): void {if (this.active === active) return; this.active = active; clearTimeout(this.timer); if (active) void this.refresh();}
    dispose(): void {this.closed = true; clearTimeout(this.timer); this.tasks = [];}
}
function samePending(left: TaskRecord['interactions'], right: TaskRecord['interactions']): boolean {
    const ids = Object.keys(left);
    return ids.length === Object.keys(right).length
        && ids.every(id => right[id]?.requestedAt === left[id].requestedAt && right[id]?.status === left[id].status);
}
function payloadOf(request: Pick<InteractionRecord<JsonValue>, 'payload'>): Record<string, JsonValue> {
    return request.payload && typeof request.payload === 'object' && !Array.isArray(request.payload) ? request.payload : {};
}
function projectInteraction(taskId: string, request: InteractionRecord<JsonValue>): InteractionView {
    const payload = payloadOf(request), fields = agentQuestionFields(payload.questions);
    const base = {id: JSON.stringify([taskId, request.id]), revision: request.requestedAt, title: request.prompt, state: 'pending' as const,
        detail: request.payload === undefined ? undefined : JSON.stringify(request.payload, null, 2)};
    if (request.kind === 'approval') return {...base, ...toolApprovalPresentation(payload, request.prompt), kind: 'approval', note: true,
        decisions: approvalChoices(payload)};

    return {...base, kind: 'input', fields: fields.length ? fields : [{id: 'answer', kind: 'text', multiline: true, label: payload.fields ? t('callable.independent.answer.json') : t('chatInput.interaction.answer'), required: true}]};
}
function toolApprovalPresentation(payload: Record<string, JsonValue>, prompt: string): Partial<Pick<InteractionView, 'title' | 'detail' | 'facts' | 'details'>> {
    const permission = toolPermissionPayload(payload);
    if (!permission) return {};
    const first = Array.isArray(payload.calls) && payload.calls[0] && typeof payload.calls[0] === 'object' && !Array.isArray(payload.calls[0])
        ? payload.calls[0] as Record<string, JsonValue> : undefined;
    const tool = typeof first?.tool === 'string' && first.tool ? first.tool : undefined;
    const accessText = permission.access === 'read' ? t('toolPermission.readAccess')
        : permission.accessKnown === false ? t('toolPermission.unclassified') : t('toolPermission.writeAccess');
    const facts = [...(tool ? [{label: t('toolPermission.approvalTool'), value: tool}] : []), {label: t('toolPermission.access'), value: accessText}];
    const args = first?.args;
    const hasArgs = args !== undefined && !(typeof args === 'object' && args !== null && !Array.isArray(args) && Object.keys(args).length === 0);
    const details = hasArgs ? [{label: t('toolPermission.approvalParams'), text: JSON.stringify(args, null, 2)}] : [];
    return {title: tool ? t('toolPermission.approvalTitle', {tool}) : prompt, detail: t('toolPermission.scope'), facts, details};
}
function toolPermissionPayload(payload: Record<string, JsonValue>): {outcome: 'ask'; access?: string; accessKnown?: boolean} | undefined {
    const permission = payload.toolPermission;
    if (!permission || typeof permission !== 'object' || Array.isArray(permission) || permission.outcome !== 'ask') return undefined;
    return permission as {outcome: 'ask'; access?: string; accessKnown?: boolean};
}
export function isToolPermissionApproval(request: Pick<InteractionRecord<JsonValue>, 'kind' | 'payload'>): boolean {
    return request.kind === 'approval' && !!toolPermissionPayload(payloadOf(request));
}
function approvalChoices(payload: Record<string, JsonValue>): Array<{id: string; label: string}> {
    const permission = toolPermissionPayload(payload);
    if (!permission)
        return [{id: 'approved', label: t('chatInput.interaction.approve')}, {id: 'rejected', label: t('chatInput.interaction.reject')}];
    const choices = [{id: 'rejected', label: t('toolPermission.deny')}, {id: 'approved', label: t('toolPermission.once')}];
    if (permission.accessKnown !== false) choices.push({id: 'read', label: t('toolPermission.read')});
    choices.push({id: 'all', label: t('toolPermission.all')});
    return choices;
}
function approvalResponse(response: Extract<import('@nestos/llm-ui').InteractionResponse, {kind: 'approval'}>): JsonValue {
    const decision = response.decisionId;
    return {approved: decision === 'approved', ...(decision === 'read' || decision === 'all' ? {toolPermission: decision} : {}),
        ...(response.note ? {note: response.note} : {})};
}
function plainAnswer(response: Extract<import('@nestos/llm-ui').InteractionResponse, {kind: 'input'}>, payload: Record<string, JsonValue>): JsonValue {
    const text = String(response.values.answer ?? '');
    if (!payload.fields) return text;
    try {const value = JSON.parse(text); if (value && typeof value === 'object' && !Array.isArray(value)) return value;}
    catch { /* Keep the question pending until the user supplies valid JSON. */ }
    throw Object.assign(new Error(t('callable.independent.answer.invalidJson')), {code: 'INTERACTION_JSON_REQUIRED'});
}
function trace(stage: string, operationId: string, started: number, error?: unknown): void {
    const code = (error as {code?: string})?.code;
    try {const data = {stage, operationId, result: error ? 'failure' : 'success', durationMs: Date.now() - started,
        ...(error ? {code: code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SESSION_CONTROL_FAILED'} : {})};
        if (error) log.warn('session.execution', data); else log.info('session.execution', data);
    } catch { /* Control results do not depend on diagnostics. */ }
}

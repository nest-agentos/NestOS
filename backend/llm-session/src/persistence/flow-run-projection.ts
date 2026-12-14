import { t, type SessionTextKey } from '../utils/host-ports';
import { flowLogicInteraction } from '../session/flow-logic-history';
import { readFlowRunMembers } from '@nestos/llm-flow';
import { formatFlowOutput, outputText } from '@nestos/llm-flow/contracts';
import { type AgentEvent } from '@nestos/llm-tasks/contracts';
import { type FlowInteraction, type Round } from '../contracts';
import type { EventEnvelope, Kernel, TaskRecord } from '@nestos/durable-kernel';
import type { ISessionRepository } from './types';
import { FlowEventPages } from './flow-events';
import { RoundLog } from './round-log';
import { flowActor, flowTaskStatus, flowToolInteraction, flowRequestId, isToolLifecycle, record } from '../session/flow-identity';

export interface FlowRunProjectionOptions {
    sessionId: string;
    rootTaskId: string;
    input: string;
    flow?: Round['flow'];
    selectResult?(output: unknown): unknown;
}

/** Idempotent host projection. Durable Task records remain the execution authority. */
export class FlowRunProjection {
    private tail = Promise.resolve();
    private finished = false;
    private readonly projections = new Map<string, {version: number; cursor: number; items: FlowInteraction[]}>();
    private signature = '';
    private run = '';
    private events = new FlowEventPages();
    constructor(private repository: ISessionRepository, private kernel: Kernel) {}

    sync(options: FlowRunProjectionOptions, tasks?: TaskRecord[]): Promise<void> {
        const work = this.tail.then(() => this.write(options, tasks));
        this.tail = work.catch(() => {});
        return work;
    }

    private async write(options: FlowRunProjectionOptions, tasks?: TaskRecord[]): Promise<void> {
        const run = JSON.stringify([options.sessionId, options.rootTaskId]);
        if (this.run !== run) {
            this.projections.clear();
            this.run = run; this.signature = ''; this.finished = false; this.events = new FlowEventPages();
        }
        if (this.finished) return;
        const session = await this.kernel.inspectSession(options.sessionId);
        const all = indexFlowTasks(tasks ?? await session.listTasks());
        const root = all.byId.get(options.rootTaskId);
        if (!root) return;
        const identities = await readFlowRunMembers({getShared: session.getShared}, root);
        const members = runTasks(root, all, identities.map(item => item.taskId));
        await this.events.sync(this.kernel, options.sessionId, members.filter(task => task.id !== root.id));
        const signature = JSON.stringify(members.map(task => [task.id, task.version, this.events.cursor(task.id)]));
        if (signature === this.signature) return;
        await this.persist(root, members, options);
        this.signature = signature;
        if (['failed', 'cancelled', 'succeeded'].includes(root.status)) {
            this.finished = true;
            this.events = new FlowEventPages();
            this.projections.clear();
        }
    }

    private async persist(root: TaskRecord, members: TaskRecord[], options: FlowRunProjectionOptions) {
        const log = new RoundLog(this.repository, options.sessionId), roundId = `flow-${root.id}`;
        let round = await log.readRound(roundId);
        if (round?._deleted) return;
        if (!round) {
            const manifest = await log.loadManifest();
            round = { id: roundId, sessionId: options.sessionId, historyParentIds: manifest.currentHead ? [manifest.currentHead] : [],
                input: [{ role: 'user', content: options.input }], output: [], executions: [{ taskId: root.id, role: 'primary' }],
                status: 'running', createdAt: root.createdAt, origin: 'user', ...(options.flow ? { flow: options.flow } : {}) };
            await log.appendExpected(manifest.currentBranch, round, manifest.currentHead);
        }
        await this.update(log, round, root, members, options);
    }

    private project(task: TaskRecord): FlowInteraction[] {
        const cached = this.projections.get(task.id);
        const cursor = this.events.cursor(task.id);
        if (cached && cached.version === task.version && cached.cursor === cursor) return cached.items;
        const items = projectTaskInteractions(task, this.events.get(task.id));
        this.projections.set(task.id, {cursor, version: task.version, items});
        return items;
    }

    private async update(log: RoundLog, round: Round, root: TaskRecord, tasks: TaskRecord[], options: FlowRunProjectionOptions): Promise<void> {
        // A completed conversation is immutable, even when an old CLI Run is inspected again.
        if (['completed', 'failed', 'cancelled'].includes(round.status)) return;
        const interactions = tasks.filter(task => task.id !== root.id).flatMap(task => this.project(task)).sort((a, b) => a.createdAt - b.createdAt);
        const result = { assistantBlocks: [], toolResults: [], flowInteractions: interactions };
        if (root.status === 'succeeded') {
            const output = options.selectResult ? options.selectResult(root.output) : root.output;
            await log.setAssistantInRound(round.id, { assistantMessages: [{ role: 'assistant', content: formatFlowOutput(output) }], result });
        } else {
            const status = root.status === 'failed' || root.status === 'cancelled' ? root.status
                : interactions.some(item => item.status === 'waiting_input') ? 'waiting' : 'running';
            await log.setConversationStatus(round.id, status, root.exit?.error?.message ?? root.lastError?.message, result);
        }
    }
}

function appendTask(index: Map<string, string[]>, owner: string, taskId: string): void {
    const list = index.get(owner);
    if (list) list.push(taskId);
    else index.set(owner, [taskId]);
}

/** One immutable task listing can contain many independent runs. */
export function indexFlowTasks(tasks: readonly TaskRecord[]) {
    const byId = new Map<string, TaskRecord>();
    const roots = new Map<string, string[]>(), children = new Map<string, string[]>();
    for (const task of tasks) {
        byId.set(task.id, task);
        if (task.rootTaskId) appendTask(roots, task.rootTaskId, task.id);
        if (task.parentTaskId) appendTask(children, task.parentTaskId, task.id);
    }
    return {byId, roots, children};
}

function runMemberIds(root: TaskRecord, members: readonly string[]): Set<string> {
    const input = record(root.input);
    const ids = new Set([root.id, ...members]);
    for (const member of input.runTasks ?? []) ids.add(member.taskId);
    // Scheduled nodes need not use the aggregate as parent; dependencies are the durable join membership.
    for (const dependency of record(root.state).dependencies ?? input.dependencies ?? []) if (dependency.taskId) ids.add(dependency.taskId);
    return ids;
}

export function runTasks(root: TaskRecord, tasks: TaskRecord[] | ReturnType<typeof indexFlowTasks>, members: string[]): TaskRecord[] {
    const {byId, roots, children} = Array.isArray(tasks) ? indexFlowTasks(tasks) : tasks;
    const ids = runMemberIds(root, members);
    for (const taskId of roots.get(root.id) ?? []) ids.add(taskId);
    const result: TaskRecord[] = [];
    // Set iteration includes newly discovered descendants and visits each identity once.
    for (const id of ids) {
        const task = byId.get(id);
        if (task) result.push(task);
        for (const child of children.get(id) ?? []) ids.add(child);
    }
    return result.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function projectTaskInteractions(task: TaskRecord, events: EventEnvelope[] = [], translate: (key: SessionTextKey) => string = t): FlowInteraction[] {
    const status = flowTaskStatus(task), actor = flowActor(task);
    const result: FlowInteraction[] = events.flatMap(event => flowLogicInteraction(task, event, translate) ?? []);
    const input = ['flow.input', 'flow.human'].includes(task.program.kind);
    const answered = Object.values(task.interactions ?? {}).some(request => request.status === 'resolved');
    if (!['flow.dispatch', 'flow.aggregate', 'flow.value'].includes(task.program.kind) && (!input || (task.output !== undefined && !answered))) result.push({
        id: `flow-${task.id}`, taskId: task.id, name: actor.nodeName ?? task.program.kind, actor,
        role: ['flow.input', 'flow.human'].includes(task.program.kind) ? 'user' : 'assistant', status,
        content: task.output === undefined ? partialContent(task, events) : formatFlowOutput(task.output), createdAt: task.createdAt,
        thinking: taskThinking(task, events) || undefined,
        parallelGroup: task.labels?.flowHistoryGroup,
        requests: requestSnapshots(events),
        error: task.exit?.error?.message ?? task.lastError?.message,
    });
    result.push(...toolInteractions(task, events));
    for (const request of Object.values(task.interactions ?? {})) {
        const id = flowRequestId(task.id, request.id);
        result.push({ id, taskId: task.id, name: request.kind, role: 'assistant', actor: { ...actor, kind: request.kind },
            status: request.status === 'pending' ? 'waiting_input' : request.status === 'cancelled' ? 'aborted' : 'success',
            content: request.prompt, createdAt: request.requestedAt });
        if (request.status === 'resolved') result.push({ id: `${id}-response`, taskId: task.id, name: request.kind, role: 'user',
            actor: { ...actor, kind: request.kind }, status: 'success', content: outputText(request.response), createdAt: request.resolvedAt ?? request.requestedAt });
    }
    return result;
}

function requestSnapshots(events: EventEnvelope[]): FlowInteraction['requests'] {
    const requests = new Map<string, NonNullable<FlowInteraction['requests']>[number]>();
    for (const envelope of events) {
        const event = envelope.payload as AgentEvent;
        if (event.type !== 'llm:request') continue;
        const { type: _type, ...request } = event;
        requests.set(event.effectId, request);
    }
    return requests.size ? [...requests.values()] : undefined;
}

function taskThinking(task: TaskRecord, events: EventEnvelope[]): string {
    events = latestAttempts(events);
    const stream = events.map(event => event.payload as AgentEvent)
        .filter(event => event.type === 'stream:thinking').map(event => event.delta).join('');
    if (stream) return stream;
    const messages = record(task.state).messages ?? [];
    const thinking = messages.filter((message: any) => message.role === 'assistant' && typeof message.thinking === 'string')
        .map((message: any) => message.thinking).join('\n\n');
    return thinking || record(record(task.output).message).thinking || '';
}

function partialContent(task: TaskRecord, events: EventEnvelope[]): string {
    events = latestAttempts(events);
    const stream = events.map(event => event.payload as AgentEvent).filter(event => event.type === 'stream:content').map(event => event.delta).join('');
    if (stream) return stream;
    const messages = record(task.state).messages ?? [];
    return messages.filter((message: any) => message.role === 'assistant' && typeof message.content === 'string')
        .map((message: any) => message.content).join('\n\n');
}

function toolInteractions(task: TaskRecord, events: EventEnvelope[]): FlowInteraction[] {
    const byId = new Map<string, FlowInteraction>();
    const projected = new Set<string>();
    for (const envelope of events) {
        const event = envelope.payload as AgentEvent;
        if (!isToolLifecycle(event)) continue;
        const id = event.call.invocationId ?? event.call.toolId;
        const entry = byId.get(id) ?? flowToolInteraction(task, event.call.name, id);
        byId.set(id, entry);
        projected.add(event.call.toolId);
        entry.input ??= event.call.input;
        entry.createdAt = envelope.occurredAt;
        if (event.type === 'tool:success') { entry.status = 'success'; entry.content = event.call.result; }
        else if (event.type === 'tool:error') { entry.status = 'failed'; entry.error = event.call.error; entry.content = event.call.error; }
    }
    const entries = [...byId.values(), ...unprojectedTools(task, projected)];
    const status = flowTaskStatus(task);
    for (const entry of entries) if (entry.status === 'running' && ['failed', 'aborted'].includes(status)) entry.status = status;
    return entries;
}

/** Older histories may have only the provider messages, without invocation events. */
function unprojectedTools(task: TaskRecord, projected: Set<string>): FlowInteraction[] {
    const state = record(task.state);
    const messages = state.messages ?? record(state.inner).messages ?? [];
    const entries: FlowInteraction[] = [];
    const pending = new Map<string, FlowInteraction>();
    for (const message of messages) {
        for (const call of message.tool_calls ?? []) {
            if (projected.has(call.id)) continue;
            const entry = flowToolInteraction(task, call.function?.name ?? call.name ?? 'tool', call.id);
            entry.input = call.function?.arguments;
            pending.set(call.id, entry);
            entries.push(entry);
        }
        if (message.role !== 'tool') continue;
        const target = pending.get(message.tool_call_id);
        if (target) {target.content = outputText(message.content); target.status = 'success';}
    }
    return entries;
}

/** Match retries to the current model exchange without dropping earlier content. */
function latestAttempts(events: EventEnvelope[]): EventEnvelope[] {
    const result: EventEnvelope[] = [];
    let start = 0, request: string | undefined;
    for (const event of events) {
        const payload = event.payload as AgentEvent;
        if (event.type === 'agent.event' && payload.type === 'llm:request') {
            request = payload.effectId;
            start = result.length;
        }
        if (request && event.type === 'effect.retry.scheduled' && record(event.payload).effectId === request) {
            result.length = start;
        } else result.push(event);
    }
    return result;
}

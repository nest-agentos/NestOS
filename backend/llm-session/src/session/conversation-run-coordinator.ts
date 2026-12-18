import {prepareDirectConversationRun, provenance} from './conversation-preparation';
import {conversationUserMessage as createUserMessage} from './conversation-attachments';
import { ConversationContextBuilder, type ConversationLocation, type ConversationContextInput, type ConversationContextOptions } from './conversation-context';
import {callInputProjection} from './call-input-projection';
import { skillContextResolver, type DirectConversationPorts } from './direct-conversation';
import { createSessionHost, type SessionHost, type SessionHostPorts } from '../utils/host-ports';
import { FlowHistory } from './flow-history';
import { flowToolId } from './flow-identity';
import { snapshotDirectAgentPolicy, type DirectAgentPolicy, type ResolvedDirectAgentPolicy } from '../contracts/direct-agent-policy';
import { formatFlowOutput } from '@nestos/llm-flow/contracts';
import type { AgentEvent, ToolCallInfo } from '@nestos/llm-tasks/contracts';
import type { DagPluginCatalog, DagRunSpec, DagNodeDefinition } from '@nestos/llm-flow/contracts';
import type { ChatMessage, ContextSnapshot } from '@nestos/llm-context';
import type { RoundResult, Signal } from '../contracts';
import {
    type EventEnvelope,
    type Kernel,
    type JsonValue,
    type TaskHandle,
} from '@nestos/durable-kernel';
import type {
    ExecutionNode,
    ExecutionTask,
    NodeStatus,
} from '../core/types';
import {
    type DurableChatOutput as ChatProgramOutput,
} from '@nestos/llm-tasks';
import { formatErrorMessage } from '../utils/error-formatter';
import { SessionEventBus } from './session-event-bus';
import { SessionState } from './session-state';
import { DurableFlowExecutor, prepareFlowCallTask, submitRun, type RunExecution } from '@nestos/llm-flow';

export interface ConversationExecution extends ConversationContextInput {
    task: ExecutionTask;
    state: SessionState;
    rootNodeId: string;
    contextUsage?: RoundResult['contextUsage'];
    finalize(): Promise<void>;
}

export interface ConversationRunCoordinatorOptions extends ConversationContextOptions, DirectConversationPorts {
    hostPorts?: SessionHostPorts;
    directAgentPolicy?: DirectAgentPolicy;
    resolveManagedSessionContext?: import('./conversation-preparation').DirectConversationPreparationOptions['resolveManagedSessionContext'];
    eventBus: SessionEventBus;
    kernel: Kernel;
    dagPlugins: DagPluginCatalog;
    /**
     * Host-provided isolated workspace manager for chat-embedded Flow runs.
     *
     * A Flow whose frozen run policy asks for `worktree` (or another non-shared mode) needs a
     * manager here; without one the executor fails closed with `requires a configured workspace
     * manager` instead of silently running in the shared workspace. CLI already injects
     * `GitWorktreeFlowWorkspaceManager`; the desktop/Web hosts inject their own (see
     * doc/design/flow-execution-model.md).
     */
    workspaceManager?: import('@nestos/llm-flow').FlowWorkspaceManager;
}

export class ConversationRunCoordinator {
    /** Session id → live root + task membership; DAG nodes can be added after submit. */
    private readonly active = new Map<string, RunExecution>();

    private readonly policy: ResolvedDirectAgentPolicy;
    private readonly host: SessionHost;
    private readonly contextBuilder: ConversationContextBuilder;
    constructor(private readonly options: ConversationRunCoordinatorOptions) {
        this.host = createSessionHost(options.hostPorts);
        this.policy = snapshotDirectAgentPolicy(options.directAgentPolicy);
        this.contextBuilder = new ConversationContextBuilder(options, this.policy);
    }

    prepareDirect(execution: import('./conversation-context').ConversationContextInput) {
        return prepareDirectConversationRun(execution, {...this.options, directAgentPolicy: this.policy,
            hasProgram: (kind, version) => this.options.kernel.programs.has(kind, version)});
    }

    async prepareDag(execution: ConversationContextInput, parameters: Record<string, JsonValue> | undefined,
        createSpec: (snapshot: ContextSnapshot) => Promise<DagRunSpec>) {
        const started = Date.now(); let stage = 'context', errorCode: string | undefined;
        try {
            const location = await this.contextBuilder.resolveLocation(execution);
            const snapshot = await this.contextBuilder.assemble(execution, location, undefined, false);
            stage = 'graph'; const graph = await createSpec(snapshot);
            stage = 'root';
            const definition = prepareFlowCallTask(graph, parameters, {sessionId: execution.task.sessionId,
                roundId: execution.roundId, plugins: this.options.dagPlugins, sessionContext: flowSessionContext(snapshot),
                contextProgramVersion: this.options.kernel.programs.has('llm.agent', '2') && this.options.kernel.programs.has('llm.chat', '2') ? '2' : '1'});
            return {definition, context: provenance(snapshot)};
        } catch (error) {const code = (error as {code?: unknown})?.code;
            errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'FLOW_CALL_PREPARATION_FAILED'; throw error;}
        finally {try {const detail = {operation: 'session.flow.prepare', stage, outcome: errorCode ? 'failure' : 'success', errorCode,
            sessionId: execution.task.sessionId, operationId: execution.roundId, durationMs: Date.now() - started};
            if (errorCode) this.host.logger.warn('Flow call preparation', detail); else this.host.logger.info('Flow call preparation', detail);}
            catch { /* Diagnostics cannot replace the frozen graph or its rejection. */ }}
    }

    async executeDirect(execution: ConversationExecution): Promise<void> {
        const prepared = await this.prepareDirect(execution);
        const run = await submitRun(prepared.definition, {kernel: this.options.kernel});
        if (execution.task.abortController.signal.aborted) await run.root.cancel();
        await this.observe(execution, prepared.context, {...run, parse: parseOutput});
    }

    async executeDag(
        execution: ConversationExecution,
        parameters: Record<string, JsonValue> | undefined,
        createSpec: (snapshot: ContextSnapshot) => DagRunSpec | Promise<DagRunSpec>,
        bindPatchNode?: (node: DagNodeDefinition, snapshot: ContextSnapshot, defaults?: Record<string, unknown>) => Promise<Partial<Pick<DagNodeDefinition, 'config' | 'inputs'>>>,
        resolveSkills = this.options.resolveSkills,
    ): Promise<void> {
        await this.execute(execution, async snapshot => {
            const flow = new DurableFlowExecutor({
                kernel: this.options.kernel,
                plugins: this.options.dagPlugins,
                resolveTools: this.options.resolveTools,
                // Flow Agent nodes activate their initially selected Skills the same way
                // direct chat does, inside the node's declared capability set.
                resolveSkillContexts: skillContextResolver({ ...this.options, resolveSkills }),
                sessionContext: flowSessionContext(snapshot),
                workspaceManager: this.options.workspaceManager,
                bindPatchNode: bindPatchNode ? (_sessionId, node, defaults) => bindPatchNode(node, snapshot, defaults) : undefined,
            });
            const submitted = await submitRun({ kind: 'graph', sessionId: execution.task.sessionId,
                graph: await createSpec(snapshot), parameters }, { kernel: this.options.kernel, flowExecutor: flow });
            return { ...submitted, parse: parseDagOutput };
        }, { includeMemory: false });
    }

    private async execute(
        execution: ConversationExecution,
        createTask: (snapshot: ContextSnapshot) => Promise<RunExecution & {
            parse: (value: unknown) => ChatProgramOutput;
        }>,
        options: { skillsPrompt?: string; includeMemory?: boolean } = {},
    ): Promise<void> {
        const location = await this.contextBuilder.resolveLocation(execution);
        const snapshot = await this.contextBuilder.assemble(execution, location, options.skillsPrompt, options.includeMemory ?? true);
        const submission = await createTask(snapshot);
        await this.observe(execution, location, submission);
    }

    private async observe(execution: ConversationExecution, location: ConversationLocation,
        submission: RunExecution & {parse: (value: unknown) => ChatProgramOutput}): Promise<void> {
        const handle = submission.root;
        this.active.set(execution.task.sessionId, { root: handle, tasks: submission.tasks });
        let roundStarted = false;
        const streamedOutput: { output: boolean; history?: FlowHistory } = { output: false };
        if (execution.task.input.sendIntent?.execution.kind === 'flow') streamedOutput.history = new FlowHistory(execution, this.options.eventBus, this.host);
        const toolCalls: CapturedToolCall[] = [];
        try {
            await this.startRound(execution, location, handle.id);
            roundStarted = true;
            this.projectRun(execution, handle.id);
            const output = await this.consume(
                handle, submission.tasks, execution, submission.parse, streamedOutput, toolCalls,
            );
            await this.completeRound(execution, output, streamedOutput, toolCalls);
            await execution.finalize();
        } catch (error) {
            if (roundStarted) await this.failRound(execution, error, toolCalls, streamedOutput.history);
            else await this.cancelRun(submission);
            throw error;
        } finally {
            this.active.delete(execution.task.sessionId);
        }
    }

    signal(sessionId: string, signal: Signal): boolean {
        const handles = this.active.get(sessionId)?.tasks() ?? [];
        if (!handles.length) return false;
        if (signal.type === 'respond') {
            for (const handle of handles) {
                void handle.respond({ interactionId: signal.requestId, value: jsonValue(signal.response) }).catch(() => {});
            }
            return true;
        }
        if (signal.type !== 'inject') return false;
        for (const handle of handles) {
            void handle.signal({ type: 'inject', payload: { text: signal.text } }).catch(() => {});
        }
        return true;
    }

    cancel(sessionId: string): void {
        const run = this.active.get(sessionId);
        if (run) void this.cancelRun(run);
    }

    cancelAll(): void {
        const runs = [...this.active.values()];
        this.active.clear();
        void Promise.allSettled(runs.map(run => this.cancelRun(run)));
    }

    private async cancelRun(run: RunExecution): Promise<void> {
        await run.root.cancel().catch(() => {});
        const members = run.tasks().filter(task => task.id !== run.root.id);
        await Promise.allSettled(members.map(task => task.cancel().catch(() => {})));
    }

    private async startRound(
        execution: ConversationExecution,
        location: ConversationLocation,
        taskId: string,
    ): Promise<void> {
        const existing = await execution.log.readRound(execution.roundId);
        if (existing) {
            const actual = conversationRound(execution, location, createUserMessage(execution.task.input.text, execution.contextFiles), taskId);
            await execution.log.attachExecution(execution.roundId, {taskId, role: 'primary', invocation: execution.task.input.invocation},
                {target: actual.target, callInput: actual.callInput, flow: actual.flow, agentId: actual.agentId});
            return;
        }
        const userMessage = createUserMessage(execution.task.input.text, execution.contextFiles);
        await execution.log.appendExpected(
            location.branchRef,
            conversationRound(execution, location, userMessage, taskId),
            location.branchHead,
        );
    }

    private projectRun(execution: ConversationExecution, taskId: string): void {
        this.options.eventBus.emitGlobal({
            type: 'execution_task_projected',
            payload: {
                sessionId: execution.task.sessionId,
                taskId,
                roundId: execution.roundId,
                ...(execution.task.input.invocation ? {invocation: execution.task.input.invocation} : {}),
                ...(execution.task.input.sendIntent?.submission ? { submission: execution.task.input.sendIntent.submission } : {}),
            },
        });
    }

    private async consume(
        handle: TaskHandle,
        getTasks: () => TaskHandle[],
        execution: ConversationExecution,
        parse: (value: unknown) => ChatProgramOutput,
        streamedOutput: { output: boolean; history?: FlowHistory },
        toolCalls: CapturedToolCall[],
    ): Promise<ChatProgramOutput> {
        const consumers = new Map<string, Promise<void>>();
        // Capture consumer failures instead of letting the promises reject: when `wait()` rejects
        // (for example the storage closes while a run is in flight) the join below must still
        // settle every consumer, and no consumer rejection may escape as an unhandled error.
        const consumerErrors: unknown[] = [];
        const subscribe = (task: TaskHandle) => {
            if (consumers.has(task.id)) return;
            consumers.set(task.id, this.consumeEvents(task, execution, streamedOutput, toolCalls)
                .catch(error => { consumerErrors.push(error); }));
        };
        let rootDone = false;
        const discover = (async () => {
            while (!rootDone) {
                for (const task of getTasks()) subscribe(task);
                if (rootDone) break;
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            for (const task of getTasks()) subscribe(task);
        })().catch(error => { consumerErrors.push(error); });
        let exit: Awaited<ReturnType<TaskHandle['wait']>> | undefined;
        let waitError: unknown;
        try {
            exit = await handle.wait();
        } catch (error) {
            waitError = error;
        } finally {
            rootDone = true;
            await discover;
        }
        // Never short-circuit this join: a rejected `wait()` must not leave an in-flight
        // event consumer unobserved (that surfaced as an unhandled EACCES when a host
        // disposed its storage mid-run).
        await Promise.all([...consumers.values()]);
        if (exit === undefined) throw waitError;
        if (consumerErrors.length) throw consumerErrors[0];
        if (exit.status === 'failed') throw new Error(exit.error?.message ?? `Task failed: ${handle.id}`);
        if (exit.status === 'cancelled') throw new Error(`Task cancelled: ${handle.id}`);
        return parse(exit.output);
    }

    private async consumeEvents(
        handle: TaskHandle,
        execution: ConversationExecution,
        streamedOutput: { output: boolean; history?: FlowHistory },
        toolCalls: CapturedToolCall[],
    ): Promise<void> {
        if (streamedOutput.history) return streamedOutput.history.consume(handle);
        const omit = typeof handle.status === 'function' && (await handle.status()).task.labels?.flowHistory === 'omit';
        for await (const envelope of handle.events()) {
            if (!omit) this.forwardAgentEvent(envelope, execution, streamedOutput, toolCalls);
        }
    }

    private forwardAgentEvent(
        envelope: EventEnvelope,
        execution: ConversationExecution,
        streamedOutput: { output: boolean; history?: FlowHistory },
        toolCalls: CapturedToolCall[],
    ): void {
        const event = getAgentEvent(envelope, toolCalls);
        if (!event || event.type === 'finished' || event.type === 'error') return;
        const sessionId = execution.task.sessionId;
        const rootNodeId = execution.rootNodeId;

        if (event.type === 'llm:request' && event.request && 'summary' in event.request && 'contextUsage' in event.request) {
            const usage = event.request.contextUsage as RoundResult['contextUsage'];
            if (usage && Number.isSafeInteger(usage.total)) {
                execution.contextUsage = usage;
                const metaInfo = {contextUsage: usage};
                execution.state.updateNodeMeta(rootNodeId, metaInfo);
                this.options.eventBus.emitSession(sessionId, {type: 'message:updated', payload: {messageId: rootNodeId, metaInfo}});
            }
        }
        this.forwardStreamEvent(event, execution, streamedOutput);
        if (this.forwardCitationEvent(event, sessionId, rootNodeId)) return;
        this.forwardToolEvent(event, execution, toolCalls);

        this.options.eventBus.emitSession(sessionId, event);
    }

    /** Project stream:content / stream:thinking into message:updated deltas. */
    private forwardStreamEvent(
        event: AgentEvent,
        execution: ConversationExecution,
        streamedOutput: { output: boolean; history?: FlowHistory },
    ): void {
        const sessionId = execution.task.sessionId, rootNodeId = execution.rootNodeId;
        if (event.type === 'stream:content') {
            execution.state.appendToNode(rootNodeId, event.delta, 'output');
            streamedOutput.output = true;
            this.options.eventBus.emitSession(sessionId, {
                type: 'message:updated',
                payload: { messageId: rootNodeId, delta: event.delta, field: 'output' },
            });
        } else if (event.type === 'stream:thinking') {
            execution.state.appendToNode(rootNodeId, event.delta, 'thought');
            this.options.eventBus.emitSession(sessionId, {
                type: 'message:updated',
                payload: { messageId: rootNodeId, delta: event.delta, field: 'thought' },
            });
        }
    }

    /** Project citations (terminal, one-shot) and signal the caller to stop forwarding. */
    private forwardCitationEvent(event: AgentEvent, sessionId: string, rootNodeId: string): boolean {
        if (event.type !== 'citations') return false;
        this.options.eventBus.emitSession(sessionId, {
            type: 'message:citations',
            payload: { messageId: rootNodeId, citations: event.citations },
        });
        return true;
    }

    /** Track tool lifecycle → visible execution-tree children + persisted result. */
    private forwardToolEvent(
        event: AgentEvent,
        execution: ConversationExecution,
        toolCalls: CapturedToolCall[],
    ): void {
        if (event.type === 'tool:queued' || event.type === 'tool:running') {
            this.ensureToolNode(execution, event.call, event.type === 'tool:queued' ? 'queued' : 'running');
            captureToolCall(toolCalls, event.call);
        } else if (event.type === 'tool:success' || event.type === 'tool:error') {
            recordToolResult(toolCalls, event.call);
            this.ensureToolNode(execution, event.call, event.type === 'tool:success' ? 'success' : 'failed');
            const id = invocationKey(event.call);
            if (event.type === 'tool:success') execution.state.updateNodeOutput(id, event.call.result ?? '');
            else execution.state.updateNodeError(id, event.call.error);
        }
    }

    private ensureToolNode(
        execution: ConversationExecution,
        call: ToolCallInfo,
        status: NodeStatus,
    ): void {
        const id = invocationKey(call);
        if (execution.state.hasNode(id)) {execution.state.updateNodeStatus(id, status); return;}
        const node: ExecutionNode = {
            id,
            parentId: execution.rootNodeId,
            executorType: 'tool',
            executorId: call.name,
            name: call.name,
            status,
            startTime: Date.now(),
            data: { input: call.input, output: '' },
            children: [],
        };
        execution.state.appendChildNode(execution.rootNodeId, node);
        this.options.eventBus.emitSession(execution.task.sessionId, {
            type: 'node:appended',
            payload: { parentId: execution.rootNodeId, node },
        });
    }

    private async completeRound(
        execution: ConversationExecution,
        output: ChatProgramOutput,
        streamedOutput: { output: boolean; history?: FlowHistory },
        toolCalls: CapturedToolCall[],
    ): Promise<void> {
        await execution.log.setAssistantInRound(execution.roundId, {
            assistantMessages: [output.message],
            ...(execution.config.type === 'flow' ? {} : {agentId: execution.config.id}),
            result: { ...roundResult(output, toolCalls), ...(execution.contextUsage && {contextUsage: execution.contextUsage}),
                ...(streamedOutput.history ? { flowInteractions: streamedOutput.history.interactions } : {}) },
        });
        projectOutput(this.options.eventBus, execution, output, streamedOutput.output);
    }

    private async failRound(
        execution: ConversationExecution,
        error?: unknown,
        toolCalls: CapturedToolCall[] = [],
        history?: FlowHistory,
    ): Promise<void> {
        const status = execution.task.abortController.signal.aborted
            ? 'cancelled'
            : 'failed';
        const failure = error === undefined ? undefined : formatErrorMessage(error);
        // Persist the reason for cancellations too: the live view shows it, and a reloaded
        // transcript must not turn the same Round into an unexplained empty assistant bubble.
        // Started Tool calls are persisted with it so the reloaded transcript keeps the node.
        await execution.log.setConversationStatus(execution.roundId, status, failure,
            history ? { ...(failedToolResult(toolCalls, failure) ?? { assistantBlocks: [], toolResults: [] }), flowInteractions: history.interactions } : failedToolResult(toolCalls, failure));
        // A Tool Effect that fails before the tool program settles never emits `tool:*`, so the
        // live execution node created at `tool:running` would stay RUNNING forever. Settle the
        // still-in-flight calls the same way a real tool error would.
        for (const event of unsettledToolErrors(toolCalls, failure ?? `Task ${status}`)) {
            this.forwardToolEvent(event, execution, toolCalls);
            this.options.eventBus.emitSession(execution.task.sessionId, event);
        }
    }
}

function conversationRound(
    execution: ConversationExecution,
    location: ConversationLocation,
    userMessage: ChatMessage,
    taskId: string,
): import('../contracts').Round {
    const parents = location.branchHead ? [location.branchHead] : [];
    const temporary = execution.task.input.sendIntent?.retention.mode === 'temporary';
    return {
        id: execution.roundId,
        submission: execution.task.input.sendIntent?.submission,
        submissionDigest: execution.task.input.submissionDigest,
        sessionId: execution.task.sessionId,
        historyParentIds: parents,
        exposure: temporary ? 'internal' : 'public',
        input: [...structuredClone(execution.task.input.overrides?.userMessagePrefix ?? []), userMessage],
        output: [],
        executions: [{ taskId, role: 'primary', invocation: execution.task.input.invocation }],
        status: 'running',
        createdAt: Date.now(),
        origin: 'user',
        ...(execution.config.type === 'flow' ? {} : {agentId: execution.config?.id ?? execution.task.input.agentId}),
        ...(execution.config.target ? {target: structuredClone(execution.config.target)} : {}),
        ...(execution.task.input.source ? {callInput: callInputProjection(execution.task.input)} : {}),
        ...(execution.task.input.sendIntent?.execution.kind === 'flow' ? { flow: {
            input: { prompt: execution.task.input.text },
            flowId: execution.task.input.sendIntent.execution.flowId,
            connectionId: execution.task.input.overrides?.connectionId,
            connectionBindings: execution.task.input.sendIntent.execution.connectionBindings,
            revision: execution.task.input.sendIntent.execution.revision!,
            parameters: execution.task.input.sendIntent.execution.parameters,
        } } : {}),
        defaultContextMode: temporary ? 'exclude' : 'include',
        defaultContextScope: 'subtree',
    };
}

interface CapturedToolCall extends ToolCallInfo {
    result?: string;
    isError?: boolean;
}

function invocationKey(call: ToolCallInfo): string {
    return call.invocationId ?? call.toolId;
}

/**
 * Tool-call part of a failed Round, persisted so the reloaded projection can rebuild the nodes.
 *
 * Successful calls keep their result; calls that never settled are recorded as errors with the
 * Round failure reason.
 */
export function failedToolResult(toolCalls: CapturedToolCall[], error?: string): RoundResult | undefined {
    if (!toolCalls.length) return undefined;
    return {
        assistantBlocks: toolCalls.map(call => ({
            type: 'tool_use' as const, toolUseId: invocationKey(call), name: call.name, input: call.input,
        })),
        toolResults: toolCalls.map(call => ({
            toolUseId: invocationKey(call),
            content: call.result ?? error ?? '',
            isError: call.isError ?? call.result === undefined,
        })),
    };
}

/**
 * Terminal `tool:error` events for tool calls that are still in flight when their Round fails.
 *
 * Exported for the regression test: an Effect-level failure must not leave the visible tool node
 * at RUNNING (the projection has no tool result to rebuild it from either).
 */
export function unsettledToolErrors(
    toolCalls: CapturedToolCall[],
    error: string,
): Array<{ type: 'tool:error'; call: ToolCallInfo & { error: string } }> {
    return toolCalls
        .filter(call => call.result === undefined)
        .map(call => ({
            type: 'tool:error' as const,
            call: { toolId: call.toolId, name: call.name, input: call.input, error,
                ...(call.invocationId ? {invocationId: call.invocationId} : {}) },
        }));
}

function captureToolCall(list: CapturedToolCall[], call: ToolCallInfo): void {
    if (list.some(item => invocationKey(item) === invocationKey(call))) return;
    list.push({...call});
}

function recordToolResult(
    list: CapturedToolCall[],
    call: ToolCallInfo & { result?: string; error?: string },
): void {
    const isError = typeof call.error === 'string';
    const content = isError ? call.error : (call.result ?? '');
    const item = list.find(entry => invocationKey(entry) === invocationKey(call));
    if (!item) {
        list.push({ ...call, result: content, isError });
        return;
    }
    item.result = content;
    item.isError = isError;
}

/** Persist tool invocations as assistantBlocks (tool_use) + toolResults. */
function roundResult(output: ChatProgramOutput, toolCalls: CapturedToolCall[]): RoundResult {
    return {
        assistantBlocks: [
            { type: 'text' as const, content: output.message.content },
            ...toolCalls.map(call => ({
                type: 'tool_use' as const,
                toolUseId: invocationKey(call),
                name: call.name,
                input: call.input,
            })),
        ],
        toolResults: toolCalls.map(call => ({
            toolUseId: invocationKey(call),
            content: call.result ?? '',
            isError: call.isError ?? false,
        })),
        usage: output.usage,
        finishReason: output.finishReason ?? undefined,
    };
}

function projectOutput(
    eventBus: SessionEventBus,
    execution: ConversationExecution,
    output: ChatProgramOutput,
    streamed: boolean,
): void {
    const content = typeof output.message.content === 'string'
        ? output.message.content
        : JSON.stringify(output.message.content ?? '');
    execution.state.updateNodeOutput(execution.rootNodeId, content);
    execution.state.updateNodeStatus(execution.rootNodeId, 'success');
    // When the output was already streamed via message:updated deltas (StreamController
    // appends), emitting the full content here would double-render it. The authoritative
    // state write above still lands; only the UI delta is skipped.
    if (!streamed) {
        eventBus.emitSession(execution.task.sessionId, {
            type: 'message:updated',
            payload: { messageId: execution.rootNodeId, field: 'output', delta: content },
        });
    }
    eventBus.emitSession(execution.task.sessionId, {
        type: 'message:status',
        payload: { messageId: execution.rootNodeId, status: 'success' },
    });
    eventBus.emitSession(execution.task.sessionId, {
        type: 'finished',
        usage: output.usage,
    });
}

function getAgentEvent(envelope: EventEnvelope, calls: CapturedToolCall[]): AgentEvent | undefined {
    if (envelope.type === 'agent.event') {
        const event = envelope.payload as AgentEvent;
        if (!('call' in event) || !event.call.invocationId) return event;
        const invocationId = envelope.taskId ? flowToolId(envelope.taskId, event.call.invocationId) : event.call.invocationId;
        const call = {...event.call, invocationId};
        if (event.type === 'tool:progress') call.input ??= calls.find(item => invocationKey(item) === invocationId)?.input;
        return {...event, call} as AgentEvent;
    }
    if (envelope.type !== 'task.interaction.requested') return undefined;
    const request = record(envelope.payload);
    return {
        type: 'await_signal',
        request: {
            requestId: String(request.id ?? ''),
            reason: request.kind === 'input' ? 'request_input' : 'hitl_confirm',
            message: String(request.prompt ?? ''),
        },
    };
}

function parseOutput(value: unknown): ChatProgramOutput {
    if (!value || typeof value !== 'object') {
        throw new Error('Chat process returned an invalid output');
    }
    const output = value as Partial<ChatProgramOutput>;
    if (!output.message || output.message.role !== 'assistant') {
        throw new Error('Chat process output is missing an assistant message');
    }
    return {
        message: output.message,
        usage: output.usage ?? {},
        finishReason: output.finishReason,
    };
}

function parseDagOutput(value: unknown): ChatProgramOutput {
    return { message: { role: 'assistant', content: formatFlowOutput(value) }, usage: {} };
}

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function jsonValue(value: unknown): JsonValue {
    return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function flowSessionContext(snapshot: ContextSnapshot) {
    const content = (source: string) => (snapshot.blocks ?? []).flatMap(block =>
        block.kind === 'system' && block.source === source ? [block.content] : []).join('\n\n');
    return { projectInstructions: content('project'), skillInstructions: content('session-skill'), skillIndex: content('skill-index') };
}

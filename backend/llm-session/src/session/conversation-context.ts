import { createContextAssembler, type ContextAssemblerDeps, type IContextAssembler, type ContextSnapshot } from '@nestos/llm-context';
import type {DirectConversationInput} from './direct-conversation';
import type {ExecutionTask, ChatAttachment} from '../core/types';
import type {RoundLog} from '../persistence/round-log';
import type {ISessionRepository} from '../persistence/types';
import type {Artifact} from '@nestos/llm-flow/contracts';
import type {ContextPlan, RetrievedMemoryEntry} from '@nestos/llm-context';
import type {MemoryPolicy} from '@nestos/llm-tasks/contracts';
import type { ResolvedDirectAgentPolicy } from '../contracts/direct-agent-policy';
import { ContextProfileStore } from '../persistence/context-profile-store';
import { directExecutionMode } from './direct-execution-mode';
import {contextHistory} from './context-history';
import {conversationUserMessages, materializeAttachmentMessage, materializeHarnessMessage} from './conversation-attachments';

export interface ConversationLocation { branchRef: string; branchHead: string | null; }
export interface ConversationContextInput extends DirectConversationInput {
    task: Pick<ExecutionTask, 'id' | 'sessionId' | 'input' | 'frozen'>;
    log: RoundLog;
    contextFiles: ChatAttachment[];
}
export interface SessionContext {
    projectInstructions: string;
    skillInstructions: string;
    skillIndex: string;
    hostInstructions?: string;
    managedToolIds?: string[];
}

export interface ConversationContextOptions {
    engine: ISessionRepository;
    loadArtifact(sessionId: string, id: string): Promise<Artifact | null>;
    resolveSessionContext?(sessionId: string, userMessage: string): Promise<SessionContext>;
    retrieveMemory?(plan: ContextPlan, agent: {id: string; version: string},
        context: {sessionId: string; policy?: MemoryPolicy}): Promise<RetrievedMemoryEntry[]>;
}

/** Session history selection and host materials are assembled before task construction. */
export class ConversationContextBuilder {
    constructor(private readonly options: ConversationContextOptions, private readonly policy: ResolvedDirectAgentPolicy) {}

    async resolveLocation(
        execution: ConversationContextInput,
    ): Promise<ConversationLocation> {
        const manifest = await execution.log.loadManifest();
        const branchRef = execution.task.frozen?.branchRef
            ?? manifest.currentBranch
            ?? 'main';
        const branchHead = execution.task.frozen ? execution.task.frozen.branchHead : manifest.branches[branchRef] ?? null;
        return { branchRef, branchHead };
    }

    async assemble(
        execution: ConversationContextInput,
        location: ConversationLocation,
        skillsPrompt?: string,
        includeMemory = true,
        sessionContext?: SessionContext,
        toolInstructions?: string,
    ): Promise<ContextSnapshot> {
        const history = await contextHistory(this.options.engine, execution.task.sessionId, execution.log);
        const profile = (execution.task.frozen ? execution.task.frozen.contextProfile : history.manifest.branchMeta[location.branchRef]?.contextProfile)
            ?? { id: '', revision: 0 };
        const version = execution.config.target?.version ?? execution.task.frozen?.agentVersion
            ?? execution.config.agentVersion
            ?? 'unversioned';
        sessionContext ??= await this.options.resolveSessionContext?.(execution.task.sessionId, execution.task.input.text);
        const pending = await this.currentMessages(execution);
        const includeHistory = execution.task.input.overrides?.includeConversationHistory !== false;
        const read = history.reader(location.branchRef, location.branchHead);
        const assembler = this.contextAssembler(execution, read, includeMemory && includeHistory, pending);
        const plan = contextPlan(execution, location, profile, pending);
        const session = history.session ?? await this.options.engine.getManifest(execution.task.sessionId), seed = session.initialContext;
        execution.title ??= session.title;
        if (includeHistory && seed) plan.explicitInputs.push({ kind: 'text', content: typeof seed.value === 'string' ? seed.value : JSON.stringify(seed.value), label: 'Initial conversation material', order: 0 });
        const prompts = this.systemPrompt(execution);
        if (sessionContext?.hostInstructions) prompts.push(sessionContext.hostInstructions);
        if (toolInstructions) prompts.push(toolInstructions);
        const result = await assembler.assemble(plan, execution.task.id, {
            id: execution.config.id,
            version,
        }, prompts, skillsPrompt, { persist: false, ...sessionContext });
        return result.snapshot;
    }

    private systemPrompt(execution: ConversationContextInput): string[] {
        const base = execution.config.systemPrompt ?? [];
        const prompts = typeof base === 'string' ? [base] : base;
        return directExecutionMode(execution.task.input) === 'agent' ? [...this.policy.systemPrompt, ...prompts] : [...prompts];
    }

    private async currentMessages(execution: ConversationContextInput) {
        const pending = conversationUserMessages(execution.task.input.text, execution.contextFiles, execution.task.input.overrides?.userMessagePrefix);
        if (execution.config.execution?.kind === 'harness') {
            execution.currentInputs = await Promise.all(pending.map(message => materializeHarnessMessage(this.options.engine, execution.task.sessionId, message)));
            execution.currentInput = execution.currentInputs[execution.currentInputs.length - 1];
        }
        return pending;
    }

    private contextAssembler(
        execution: ConversationContextInput,
        readRound: ContextAssemblerDeps['readRound'],
        includeMemory = true,
        pending?: import('@nestos/llm-context').ChatMessage[],
    ): IContextAssembler {
        const resolved = new Map<import('@nestos/llm-context').ChatMessage, Promise<import('@nestos/llm-context').ChatMessage>>();
        pending?.forEach((message, index) => {if (execution.currentInputs?.[index]) resolved.set(message, Promise.resolve(execution.currentInputs[index]));});
        const materialize = execution.config.execution?.kind === 'harness' ? materializeHarnessMessage : materializeAttachmentMessage;
        return createContextAssembler({
            log: execution.log,
            profileStore: new ContextProfileStore(this.options.engine, execution.task.sessionId),
            readRound,
            resolveMessage: message => {
                if (!resolved.has(message)) resolved.set(message, materialize(this.options.engine, execution.task.sessionId, message));
                return resolved.get(message)!;
            },
            loadArtifact: id => this.options.loadArtifact(execution.task.sessionId, id),
            retrieveMemory: includeMemory && execution.config.memoryPolicy?.retrievalLimit !== 0 && this.options.retrieveMemory ? (plan, agent) => this.options.retrieveMemory!(plan, agent, {
                sessionId: execution.task.sessionId, policy: structuredClone(execution.config.memoryPolicy),
            }) : undefined,
        });
    }

}

function contextPlan(
    execution: ConversationContextInput,
    location: ConversationLocation,
    profile: { id: string; revision: number },
    pendingUserMessages: import('@nestos/llm-context').ChatMessage[],
) {
    const includeHistory = execution.task.input.overrides?.includeConversationHistory !== false;
    return {
        branchRef: location.branchRef,
        branchHead: location.branchHead,
        profile,
        ...(includeHistory ? {} : {includeBranchHistory: false as const}),
        // The assembler de-duplicates this against the Round that owns it, so a
        // Round excluded by context policy can never drop the prompt entirely.
        pendingUserMessages,
        pendingUserMessage: pendingUserMessages[pendingUserMessages.length - 1],
        pendingRoundId: execution.roundId,
        explicitInputs: [] as import('@nestos/llm-context').InputBinding[],
        tokenBudget: execution.config.defaultContextPolicy?.tokenBudget,
    };
}

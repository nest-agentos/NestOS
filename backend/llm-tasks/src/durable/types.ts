import type { ChatMessage, ToolCall, ToolDefinition } from '@nestos/llm-context';
import type { OutputValidationPolicy } from '../contracts';
import type { ResponseFormat, TokenUsage } from '@nestos/driver-llm/contracts';
import type { JsonValue } from '@nestos/durable-kernel';

export interface DurableDependencyBinding {
    taskId: string;
    input: string;
    output?: string;
    edgeId?: string;
    injectOutput?: boolean;
}

export interface DurableProgramInput {
    sessionId: string;
    roundId: string;
    messages: ChatMessage[];
    connectionSnapshot?: unknown;
    connectionId: string;
    model?: string;
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
    /** Additional attempts per LLM exchange; default 3, configured by the host. */
    llmRetry?: import('../contracts').LlmRetryPolicy;
    thinking?: boolean;
    reasoningEffort?: string;
    /** stream !== false → LLM streams (default); false → non-streaming fallback. */
    stream?: boolean;
    /** 走底层内置 server-side search（如 DeepSeek/OpenAI Responses 的 web_search、Gemini 的 googleSearch）。 */
    webSearch?: boolean;
    responseFormat?: ResponseFormat;
    /** One-shot chat may return a function call for its owning program to validate and dispatch. */
    responseTools?: ToolDefinition[];
    outputValidation?: OutputValidationPolicy;
    contextCompaction?: import('@nestos/llm-context').ContextCompactionPolicy;
    dependencyBindings?: DurableDependencyBinding[];
    /** False keeps scheduling dependencies but does not append their outputs to messages. */
    includeDependencyOutputs?: boolean;
}

export interface DurableAgentInput extends DurableProgramInput {
    /** Host-resolved memory authority frozen at submission; absence grants no memory access. */
    memoryPolicy?: import('../contracts').MemoryPolicy;
    /**
     * Skill snapshots activated when the Task was created (initial Skill selection). They
     * behave exactly like runtime `load_skill` results: their critical rules are re-injected
     * every round and their tool definitions are exposed within `allowedToolIds` only.
     */
    skillContexts?: Array<NonNullable<import('@nestos/tools/contracts').ToolInvokeResult['skillContext']>>;
    maxExchanges?: number;
    toolTimeoutMs?: number;
    workingDirectory?: string;
    approval?: 'none' | 'external' | 'all';
    sessionToolPermissions?: boolean;
    tools?: ToolDefinition[];
    /** Only explicitly independent reads may overlap. This grants no tool access. */
    parallelReadTools?: { toolIds: string[]; maxConcurrent: number };
    /** Explicit capability IDs; dynamically loaded definitions must belong to this set. */
    allowedToolIds?: string[];
    externalToolIds?: string[];
    /** Exclude these authorized tools from automatic preload during discovery. */
    deferredToolIds?: string[];
    /** Tool name that, when called, declares sub-task payloads (completes the node). */
    subtaskTool?: string;
}

export interface DurableCapabilitySignal {
    llmHandleId: string;
    toolHandleId?: string;
}

export interface DurableChatOutput {
    outputs?: { result: { content: JsonValue; type: 'json' } };
    message: ChatMessage;
    usage: TokenUsage;
    finishReason?: string | null;
}

export interface DurableAgentOutput extends DurableChatOutput {
    exchanges: number;
}

export interface DurableAgentState {
    /** Local projection only. Authority stays in the task and skill bindings. */
    discovery?: import('../tools/discovery').Discovery;
    context?: import('../execution/context').ContextStep;
    modelEffectId?: string;
    toolBatch?: import('../tools/types').ToolBatch;
    /** Successful Skill-load snapshots, independent of prunable tool messages. */
    skillContexts?: Array<NonNullable<import('@nestos/tools/contracts').ToolInvokeResult['skillContext']>>;
    input: DurableAgentInput;
    phase: 'collecting' | 'llm' | 'approval' | 'tool' | 'human' | 'tool-permission';
    toolPermission?: import('../contracts').ToolPermissionResult & { outcome: 'ask' };
    toolPermissionEffectId?: string;
    messages: ChatMessage[];
    dependencyOutputs: Record<string, JsonValue>;
    resolvedDependencyIds: string[];
    dependencyIndex?: import('./dependency-collector').DependencyIndex;
    drainingExits?: boolean;
    capabilities?: DurableCapabilitySignal;
    usage: TokenUsage;
    exchanges: number;
    pendingCalls: ToolCall[];
    callIndex: number;
    /**
     * Canonical approval keys for the current assistant batch:
     * roundId, exchange, call id, tool name and args fingerprint.
     */
    approvedCallKeys?: string[];
    /** 2 = exchange-scoped approval interaction IDs; missing = legacy call.id protocol. */
    approvalProtocol?: number;
    /** Persisted interaction ID the reducer is waiting for in approval phase. */
    pendingApprovalInteractionId?: string;
    outputValidationAttempts: number;
}

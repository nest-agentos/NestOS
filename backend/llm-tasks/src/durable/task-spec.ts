import { resolveLlmRetryPolicy, resolveToolTimeoutMs } from '../contracts';
import type { DurableAgentInput, DurableProgramInput } from './types';
import type { DurablePlanInput } from './plan-program';
import { validateReadPolicy } from '../tools/calls';

type Options<T> = Omit<T, 'connectionId'> & { connectionId?: string };
export type LlmTaskInputOptions = Options<DurableAgentInput>;
export type ChatTaskInputOptions = Options<DurableProgramInput>;
export type PlanTaskInputOptions = Options<DurablePlanInput>;

// Inputs become persistent records. Project only fields owned by each program.
function modelOptions(input: ChatTaskInputOptions | PlanTaskInputOptions) {
    const { sessionId, roundId, connectionId, llmRetry, connectionSnapshot, model, temperature, maxTokens,
        timeoutMs, thinking, reasoningEffort, webSearch, stream, responseFormat } = input;
    return { sessionId, roundId, connectionId: connectionId ?? 'default', model, temperature, maxTokens,
        timeoutMs, thinking, reasoningEffort, webSearch, stream, responseFormat,
        connectionSnapshot: connectionSnapshot === undefined ? undefined : structuredClone(connectionSnapshot),
        llmRetry: llmRetry === undefined ? undefined : resolveLlmRetryPolicy(llmRetry) };
}

function chatOptions(options: ChatTaskInputOptions) {
    const { messages, responseTools, outputValidation, contextCompaction, dependencyBindings, includeDependencyOutputs } = options;
    return { ...modelOptions(options), messages, responseTools, outputValidation, contextCompaction,
        dependencyBindings, includeDependencyOutputs };
}

export function buildChatInput(options: ChatTaskInputOptions): DurableProgramInput {
    return omitUndefined(chatOptions(options));
}

export function buildPlanInput(options: PlanTaskInputOptions): DurablePlanInput {
    return omitUndefined({ ...modelOptions(options), goal: options.goal });
}

export function buildAgentInput(options: LlmTaskInputOptions): DurableAgentInput {
    const { parallelReadTools, approval, toolTimeoutMs, maxExchanges, workingDirectory,
        sessionToolPermissions, tools, skillContexts, subtaskTool } = options;
    validateReadPolicy(parallelReadTools);
    return omitUndefined({
        ...chatOptions(options), approval: approval ?? 'external', maxExchanges, workingDirectory,
        sessionToolPermissions, tools, skillContexts, subtaskTool,
        parallelReadTools: parallelReadTools && structuredClone(parallelReadTools),
        allowedToolIds: options.allowedToolIds?.slice(),
        externalToolIds: options.externalToolIds?.slice(),
        deferredToolIds: options.deferredToolIds?.slice(),
        toolTimeoutMs: toolTimeoutMs === undefined ? undefined : resolveToolTimeoutMs(toolTimeoutMs),
        memoryPolicy: freezeMemoryPolicy(options.memoryPolicy),
    });
}

export { buildAgentInput as buildLlmTaskInput };

function freezeMemoryPolicy(policy: DurableAgentInput['memoryPolicy']): DurableAgentInput['memoryPolicy'] {
    if (policy === undefined) return undefined;
    const validName = (value: unknown) => typeof value === 'string' && Boolean(value.trim());
    if (!policy || !validName(policy.namespaceId)
        || ![policy.readScopes, policy.writeScopes].every(scopes => Array.isArray(scopes) && scopes.every(validName))) {
        throw new Error('Invalid task memory policy');
    }
    validateMemoryLimits(policy);
    return structuredClone(policy);
}

function validateMemoryLimits(policy: NonNullable<DurableAgentInput['memoryPolicy']>) {
    const limit = policy.retrievalLimit, cap = policy.retention?.maxEntriesPerScope, before = policy.retention?.before;
    if ((limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
        || (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 1))
        || (before !== undefined && (!Number.isFinite(before) || before < 0))) throw new Error('Invalid task memory policy limits');
}

function omitUndefined<T extends object>(value: T): T {
    return Object.fromEntries(
        Object.entries(value).filter(([, item]) => item !== undefined),
    ) as T;
}

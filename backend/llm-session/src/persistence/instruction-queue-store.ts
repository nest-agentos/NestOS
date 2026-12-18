import {isHarnessConnectionSnapshot} from '../session/harness-binding';
import {isAttachmentContentIdentity} from '../contracts/chat';
import type { JsonValue, Kernel, SessionHandle } from '@nestos/durable-kernel';
import {KernelError, KernelErrorCode} from '@nestos/durable-kernel';
import type { SessionInstructionQueue } from '../contracts/instruction-queue';
import { flowRevisionDigest } from '@nestos/llm-flow';
import { isFlowConnectionSnapshot } from '../session/flow-connection-snapshot';
import { isHarnessAgentSnapshot } from '../session/harness-binding';
import {isQueuedAgent} from '../session/queued-agent';
import { isFlowRunPlan } from '../session/flow-run-plan';
import { isModelDefaults } from '@nestos/kernel-adapters/contracts';
import {isInvocationIdentity} from '@nestos/llm-flow/contracts';
import {isTargetSelection, isTargetRef, assertSelectedTarget} from '@nestos/llm-flow/contracts';
import {boundFlowIdentity} from '../session/flow-target';

export const INSTRUCTION_QUEUE_KEY = 'conversation/instructions';
export type BoundQueueReader = Pick<SessionHandle, 'id' | 'getShared'>;
export interface StoredInstructionQueue extends SessionInstructionQueue {
    accepted?: Array<{ id: string; digest: string }>;
}

export function instructionQueueProjection(queue: SessionInstructionQueue): SessionInstructionQueue {
    const result = structuredClone({ sessionId: queue.sessionId, revision: queue.revision, paused: queue.paused, reason: queue.reason, items: queue.items,
        ...(queue.cancelledIds?.length ? {cancelledIds: queue.cancelledIds} : {}) });
    for (const item of result.items) if (item.connectionBinding) delete item.connectionBinding.agent;
    return result;
}

export async function readSessionInstructionQueue(kernel: Kernel, sessionId: string): Promise<SessionInstructionQueue> {
    return instructionQueueProjection(await new InstructionQueueStore(kernel).read(sessionId));
}

/** A durable enqueue counts even if the first model execution has not produced a round. */
export async function hasAcceptedSessionInstruction(kernel: Kernel, sessionId: string): Promise<boolean> {
    try {
        const queue = await new InstructionQueueStore(kernel).read(sessionId);
        return !!(queue.accepted?.length || queue.items.length || queue.cancelledIds?.length);
    } catch (error) {
        if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return false;
        throw error;
    }
}

/** The Kernel supplies versioned storage; queue semantics stay in llm-session. */
export class InstructionQueueStore {
    constructor(private readonly kernel: Kernel) {}

    async read(sessionId: string, bound?: BoundQueueReader): Promise<StoredInstructionQueue> {
        // During a bind the validated handle already resolves this session's storage.
        const session = bound?.id === sessionId ? bound : await this.kernel.inspectSession(sessionId);
        const entry = await session.getShared(INSTRUCTION_QUEUE_KEY);
        if (!entry) return { sessionId, revision: 0, paused: false, items: [] };
        const value = entry.value as unknown as StoredInstructionQueue & { schemaVersion?: number };
        validateQueue(value, sessionId);
        return { ...structuredClone(value), revision: entry.version };
    }

    async write(queue: StoredInstructionQueue): Promise<StoredInstructionQueue> {
        const handle = await this.kernel.openSession(queue.sessionId);
        const value = JSON.parse(JSON.stringify({ ...queue, schemaVersion: 1 })) as JsonValue;
        const entry = await handle.setShared(INSTRUCTION_QUEUE_KEY, value,
            { expectedVersion: queue.revision || null, history: 'latest' });
        return { ...queue, revision: entry.version };
    }
}

function validateQueue(value: StoredInstructionQueue & {schemaVersion?: number}, sessionId: string): void {
    const invalid = () => { throw Object.assign(new Error('Invalid instruction queue storage'), { code: 'QUEUE_STORAGE_INVALID' }); };
    if (!value || value.schemaVersion !== 1 || value.sessionId !== sessionId || typeof value.paused !== 'boolean' || !Array.isArray(value.items)) invalid();
    const ids = new Set<string>();
    for (const item of value.items) {
        if (!item || typeof item.id !== 'string' || !/^[\w-]{1,128}$/.test(item.id) || ids.has(item.id)
            || !['pending', 'dispatching', 'failed', 'uncertain'].includes(item.state) || typeof item.text !== 'string'
            || typeof item.branch !== 'string' || typeof item.agentId !== 'string' || !Number.isFinite(item.createdAt)
            || item.dispatchedAt !== undefined && !Number.isFinite(item.dispatchedAt)
            || item.submissionDigest !== undefined && !/^[a-f0-9]{64}$/.test(item.submissionDigest)
            || !Array.isArray(item.files) || item.files.some(file => !file || typeof file.name !== 'string' || typeof file.type !== 'string'
                || file.content !== undefined && !isAttachmentContentIdentity(file.content))) invalid();
        if (item.observation !== undefined && (!item.observation || !Number.isFinite(item.observation.lastProgressAt)
            || item.observation.code !== undefined && typeof item.observation.code !== 'string'
            || item.observation.stopping !== undefined && typeof item.observation.stopping !== 'boolean')) invalid();
        if (item.invocation !== undefined && !isInvocationIdentity(item.invocation)) invalid();
        if (item.target !== undefined && !isTargetSelection(item.target)) invalid();
        if (item.expectedBranch !== undefined && (typeof item.expectedBranch !== 'string' || item.expectedBranch !== item.branch)) invalid();
        if (item.expectedTarget !== undefined && !isTargetRef(item.expectedTarget)) invalid();
        if (item.flowBinding !== undefined && !validFlowBinding(item)) invalid();
        if (item.connectionBinding !== undefined && (!item.connectionBinding || !isModelDefaults(item.connectionBinding.defaults)
            || item.connectionBinding.identityVersion !== undefined && item.connectionBinding.identityVersion !== 1
            || item.connectionBinding.agent !== undefined && !isQueuedAgent(item.connectionBinding.agent, item.agentId)
            || item.connectionBinding.harnessAgent !== undefined && (!isHarnessAgentSnapshot(item.connectionBinding.harnessAgent)
                || item.connectionBinding.harnessAgent.id !== item.agentId)
            || item.connectionBinding.harnessConnection !== undefined && !isHarnessConnectionSnapshot(item.connectionBinding.harnessConnection)
            || item.connectionBinding.connectionId !== undefined && typeof item.connectionBinding.connectionId !== 'string'
            || item.connectionBinding.connections !== undefined && !isFlowConnectionSnapshot(item.connectionBinding.connections))) invalid();
        ids.add(item.id);
    }
    if (value.accepted !== undefined && (!Array.isArray(value.accepted) || value.accepted.some(receipt =>
        typeof receipt.id !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.digest)))) invalid();
    if (value.cancelledIds !== undefined && (!Array.isArray(value.cancelledIds) || new Set(value.cancelledIds).size !== value.cancelledIds.length
        || value.cancelledIds.some(id => typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)))) invalid();
}

function validFlowBinding(item: SessionInstructionQueue['items'][number]): boolean {
    try {
        const binding = item.flowBinding, execution = item.sendIntent?.execution;
        if (!binding || !binding.definition || !Array.isArray(binding.dependencies)
            || execution?.kind !== 'flow' || binding.source !== undefined && !['explicit', 'target'].includes(binding.source)) return false;
        if (binding.source === 'target') {
            const identity = boundFlowIdentity(binding);
            if (item.agentId || item.target?.kind !== 'flow' || !identity?.target) return false;
            assertSelectedTarget(item.target, identity.target);
        } else if (!binding.agent || binding.agent.id !== item.agentId || typeof binding.agent.agentVersion !== 'string') return false;
        if (!isFlowConnectionSnapshot(binding.connections)) return false;
        if (binding.plan !== undefined && !isFlowRunPlan(binding.plan)) return false;
        const flow = binding.definition, agent = binding.agent?.execution;
        if (execution.flowId !== flow.id || execution.revision !== flow.revision) return false;
        if (binding.source === undefined && (agent?.kind !== 'flow' || agent.flowId !== flow.id
            || agent.revision !== undefined && agent.revision !== flow.revision)) return false;
        return [flow, ...binding.dependencies].every(definition => !!definition && typeof definition.id === 'string'
            && Number.isSafeInteger(definition.revision) && definition.revision > 0 && Array.isArray(definition.nodes)
            && Array.isArray(definition.edges) && definition.digest === flowRevisionDigest(definition));
    } catch { return false; }
}

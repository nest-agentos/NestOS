// @file: llm-conversation/session/branch-service.ts

import { SessionGroup } from '../core/types';
import { ConversationError, ConversationErrorCode } from '../core/errors';
import { BranchTreeNode } from '../persistence/types';
import { SessionRegistry } from './session-registry';
import type { SessionHost } from '../utils/host-ports';
import { RoundLog, roundToProjection } from '../persistence/round-log';
import { buildFlowChildren, buildToolChildren } from '../persistence/projection';
import type {
    PersistedRound,
    RoundManifest,
    RoundProjection,
} from '../persistence/round-types';

/**
 * BranchService — branch CRUD, sibling navigation, and branch message queries.
 *
 * Depends on SessionRegistry for ensureBound(), reloadSessionData(), and event emission.
 */
export class BranchService {
    private get host(): SessionHost { return this.registry.host; }
    private registry: SessionRegistry;

    constructor(registry: SessionRegistry) {
        this.registry = registry;
    }

    // ================================================================
    // 兄弟节点导航
    // ================================================================

    async switchToSibling(messageId: string, siblingIndex: number): Promise<void> {
        const { sessionId, state } = this.registry.ensureBound();
        this.registry.ensureNotGenerating('switch sibling');

        const session = state.findSessionById(messageId);
        if (!session?.persistedNodeId) {
            throw new ConversationError(ConversationErrorCode.SESSION_INVALID, 'Message not found');
        }

        const roundLog = new RoundLog(this.registry.engine, sessionId);
        const { manifest, siblingIds, targetBranch } = await roundLog.withManifest(async manifest => {
            const siblingIds = await roundLog.getSiblingRoundIds(session.persistedNodeId!, manifest);
            if (!Number.isInteger(siblingIndex) || siblingIndex < 0 || siblingIndex >= siblingIds.length) {
                throw new ConversationError(ConversationErrorCode.SESSION_INVALID, 'Invalid sibling index');
            }
            const targetBranch = await this.findBranchForRound(roundLog, manifest, siblingIds[siblingIndex]);
            if (!targetBranch) throw new ConversationError(ConversationErrorCode.SESSION_INVALID, 'Sibling is not reachable from a branch');
            manifest.currentBranch = targetBranch;
            manifest.currentHead = manifest.branches[targetBranch];
            await roundLog.saveManifest(manifest);
            return { manifest, siblingIds, targetBranch };
        });

        await this.registry.reloadSessionData(sessionId, state);

        this.registry.eventBus.emitSession(sessionId, {
            type: 'sibling:switched',
            payload: { messageId, newIndex: siblingIndex, total: siblingIds.length },
        });
        this.registry.eventBus.emitSession(sessionId, {
            type: 'branch:switched',
            payload: {
                branchName: targetBranch,
                headRoundId: manifest.currentHead ?? '',
                branchRootRoundId: manifest.branchMeta[targetBranch]?.branchRootRoundId,
                reason: 'sibling-switch',
                displayPosition: 'top',
            },
        });
    }

    private async findBranchForRound(
        roundLog: RoundLog,
        manifest: Awaited<ReturnType<RoundLog['loadManifest']>>,
        targetRoundId: string,
    ): Promise<string | undefined> {
        const visited = new Set<string>();
        for (const [name, head] of Object.entries(manifest.branches)) {
            let current: string | null | undefined = head;
            while (current && !visited.has(current)) {
                if (current === targetRoundId) return name;
                visited.add(current);
                current = (await roundLog.readRound(current, name, manifest))?.historyParentIds[0];
            }
        }
        return undefined;
    }

    async getSiblings(messageId: string): Promise<SessionGroup[]> {
        const { sessionId, state } = this.registry.ensureBound();
        const session = state.findSessionById(messageId);
        if (!session?.persistedNodeId) return session ? [session] : [];

        try {
            const roundLog = new RoundLog(this.registry.engine, sessionId);
            const projections = await roundLog.getSiblingRounds(session.persistedNodeId);
            const count = projections.length;
            const result: SessionGroup[] = [];
            for (const [index, projection] of projections.entries()) {
                if (projection.userMessage) result.push({
                    id: `round-${projection.roundId}-user`, persistedNodeId: projection.roundId, role: 'user',
                    content: projection.userMessage.content, files: projection.userMessage.files,
                    timestamp: projection.createdAt, siblingIndex: index, siblingCount: count,
                });
                if (projection.assistantMessage) result.push({
                    id: `round-${projection.roundId}-assistant`, persistedNodeId: projection.roundId, role: 'assistant',
                    content: projection.assistantMessage.content, timestamp: projection.createdAt,
                    siblingIndex: index, siblingCount: count,
                });
            }
            return result;
        } catch (e) {
            this.host.logger.error('getSiblings failed', { error: e });
            return session ? [session] : [];
        }
    }

    // ================================================================
    // 分支操作
    // ================================================================

    async createBranch(
        branchNodeId: string,
        options?: { name?: string }
    ): Promise<string> {
        const { sessionId, state } = this.registry.ensureBound();
        this.registry.ensureNotGenerating('create branch');
        const eventBus = this.registry.eventBus;

        const session = state.findSessionById(branchNodeId);
        if (!session?.persistedNodeId) {
            throw new ConversationError(
                ConversationErrorCode.SESSION_INVALID,
                `Message not found or not persisted: ${branchNodeId}`
            );
        }

        const roundLog = new RoundLog(this.registry.engine, sessionId);
        const forked = await roundLog.branchAfterRound(session.persistedNodeId, options?.name);
        const newNodeId = forked.headRoundId;

        await this.registry.reloadSessionData(sessionId, state);

        eventBus.emitSession(sessionId, {
            type: 'branch:switched',
            payload: {
                branchName: forked.branchName,
                headRoundId: forked.headRoundId,
                branchRootRoundId: forked.headRoundId,
                reason: 'create',
                displayPosition: 'top',
            },
        });

        eventBus.emitSession(sessionId, {
            type: 'log:ref_created',
            ref: forked.branchName,
        });

        return newNodeId;
    }

    async switchBranch(branchName: string): Promise<void> {
        const { sessionId, state } = this.registry.ensureBound();
        const roundLog = new RoundLog(this.registry.engine, sessionId);
        const change = await roundLog.withManifest(async manifest => {
            if (!Object.hasOwn(manifest.branches, branchName)) {
                throw new ConversationError(ConversationErrorCode.SESSION_INVALID, `Branch not found: ${branchName}`);
            }
            if (manifest.currentBranch === branchName) {
                if (this.registry.loadedBranch(state) === branchName) return;
                return {manifest, previousHead: undefined};
            }
            this.registry.ensureNotGenerating('switch branch');
            const previousHead = manifest.branches[manifest.currentBranch] ?? '';
            manifest.currentBranch = branchName;
            manifest.currentHead = manifest.branches[branchName] ?? null;
            await roundLog.saveManifest(manifest);
            return {manifest, previousHead};
        });
        if (!change) return;
        await this.registry.reloadSessionData(sessionId, state);
        if (this.registry.loadedBranch(state) !== branchName) return;
        this.publishSwitch(sessionId, branchName, change.manifest, change.previousHead);
    }

    private publishSwitch(sessionId: string, branchName: string, manifest: RoundManifest, previousHead?: string): void {
        const eventBus = this.registry.eventBus;
        eventBus.emitSession(sessionId, {
            type: 'branch:switched',
            payload: {
                branchName,
                headRoundId: manifest.currentHead ?? '',
                branchRootRoundId: manifest.branchMeta[branchName]?.branchRootRoundId,
                reason: 'manual-switch',
                displayPosition: 'top',
            },
        });

        if (previousHead === undefined) return;
        eventBus.emitSession(sessionId, {
            type: 'log:ref_moved',
            ref: branchName,
            previousHead,
            newHead: manifest.currentHead ?? '',
        });
    }

    async getBranchTree(): Promise<BranchTreeNode> {
        const { sessionId } = this.registry.ensureBound();
        const log = new RoundLog(this.registry.engine, sessionId);
        const manifest = await log.loadManifest();
        const rootId = manifest.rootRoundId;
        if (!rootId) return emptyBranchTree();
        return buildBranchTree(log, manifest, rootId);
    }

    async renameBranch(oldName: string, newName: string): Promise<void> {
        const { sessionId } = this.registry.ensureBound();
        const roundLog = new RoundLog(this.registry.engine, sessionId);

        const manifest = await roundLog.loadManifest();
        if (manifest.branches[oldName] === undefined) {
            throw new ConversationError(
                ConversationErrorCode.SESSION_INVALID,
                `Branch not found: ${oldName}`
            );
        }

        const oldHead = manifest.branches[oldName];
        await roundLog.renameRef(oldName, newName);

        this.registry.eventBus.emitSession(sessionId, {
            type: 'log:ref_renamed',
            ref: oldHead ?? '',
            oldName,
            newName,
        });
    }

    async deleteBranch(branchName: string): Promise<void> {
        const { sessionId, state } = this.registry.ensureBound();
        this.registry.ensureNotGenerating('delete branch');
        const eventBus = this.registry.eventBus;
        const roundLog = new RoundLog(this.registry.engine, sessionId);
        const manifest = await roundLog.loadManifest();
        if (Object.keys(manifest.branches).length <= 1) {
            throw new ConversationError(
                ConversationErrorCode.SESSION_INVALID,
                'Cannot delete the last branch'
            );
        }
        if (manifest.branches[branchName] === undefined) {
            throw new ConversationError(ConversationErrorCode.SESSION_INVALID, `Branch not found: ${branchName}`);
        }
        if (manifest.currentBranch === branchName) throw new ConversationError(ConversationErrorCode.SESSION_INVALID, 'Cannot delete the current branch');
        await roundLog.refs().delete(branchName);
        await this.registry.reloadSessionData(sessionId, state);
        eventBus.emitSession(sessionId, {
            type: 'log:ref_deleted',
            ref: branchName,
        });
    }

    async listBranches(): Promise<Array<{
        name: string;
        headNodeId: string;
        isCurrent: boolean;
    }>> {
        const { sessionId } = this.registry.ensureBound();
        const roundLog = new RoundLog(this.registry.engine, sessionId);
        const manifest = await roundLog.loadManifest();

        return Object.entries(manifest.branches).map(([name, headNodeId]) => ({
            name,
            headNodeId: headNodeId ?? '',
            isCurrent: name === manifest.currentBranch,
        }));
    }

    async getBranchMessages(branchHeadNodeId: string, branchName?: string): Promise<SessionGroup[]> {
        const { sessionId } = this.registry.ensureBound();
        const roundLog = new RoundLog(this.registry.engine, sessionId);
        const manifest = await roundLog.loadManifest();
        const matches = Object.entries(manifest.branches).filter(([, head]) => head === branchHeadNodeId);
        if (!branchName && matches.length > 1) throw new ConversationError(ConversationErrorCode.SESSION_INVALID, 'Branch name required for a shared head');
        const ref = branchName ?? matches[0]?.[0] ?? manifest.currentBranch;
        if (!Object.hasOwn(manifest.branches, ref)) throw new ConversationError(ConversationErrorCode.SESSION_INVALID, `Branch not found: ${ref}`);
        const rounds = await collectRoundChain(roundLog, manifest, branchHeadNodeId, ref);
        return rounds.flatMap(round => projectionGroups(roundToProjection(round, round.id)));
    }
}

async function collectRoundChain(log: RoundLog, manifest: RoundManifest, headId: string, ref: string): Promise<PersistedRound[]> {
    const rounds: PersistedRound[] = [];
    const visited = new Set<string>();
    let current: string | undefined = headId;
    while (current && !visited.has(current)) {
        visited.add(current);
        const round = await log.readRound(current, ref, manifest);
        if (!round) break;
        if (!round._deleted) rounds.push(round);
        current = round.historyParentIds[0];
    }
    return rounds.reverse();
}

interface TreeRecord { parent?: string; deleted?: boolean; node: BranchTreeNode }

/** Retain only display data. Shared branch paths reuse each physical document. */
async function treeRecords(log: RoundLog, manifest: RoundManifest, ids: Set<string>) {
    const documents = new Set(ids);
    for (const meta of Object.values(manifest.branchMeta)) {
        for (const [id, owned] of Object.entries(meta?.roundOverrides ?? {})) if (ids.has(id)) documents.add(owned);
    }
    const plain = {...manifest, branchMeta: {}}, records = new Map<string, TreeRecord>();
    const order = [...documents];
    for (let i = 0; i < order.length; i += 64) {
        const rows = await log.readRounds(order.slice(i, i + 64), manifest.currentBranch, plain);
        for (const round of rows) {
            if (!round) throw new Error('Round not found in branch tree');
            records.set(round.id, {parent: round.historyParentIds[0], deleted: round._deleted, node: branchTreeNode(round)});
        }
    }
    return records;
}

function markMemberships(manifest: RoundManifest, nodes: Map<string, BranchTreeNode>, records: Map<string, TreeRecord>) {
    for (const [name, head] of Object.entries(manifest.branches)) {
        const visited = new Set<string>(), overrides = manifest.branchMeta[name]?.roundOverrides;
        let id: string | null | undefined = head;
        while (id && nodes.has(id) && !visited.has(id)) {
            visited.add(id);
            const node = nodes.get(id)!, row: TreeRecord = records.get(overrides?.[id] ?? id)!;
            if (!row.deleted) {
                if (!node.memberOfBranches.length || name === manifest.currentBranch) node.content = row.node.content;
                node.memberOfBranches.push(name);
                if (name === manifest.currentBranch) node.isOnActivePath = true;
            }
            id = row.parent;
        }
    }
}

async function buildBranchTree(log: RoundLog, manifest: RoundManifest, rootId: string): Promise<BranchTreeNode> {
    const ids = new Set([rootId]);
    for (const id of ids) for (const child of manifest.children[id] ?? []) ids.add(child);
    const records = await treeRecords(log, manifest, ids);
    const nodes = new Map<string, BranchTreeNode>();
    for (const id of ids) nodes.set(id, {...records.get(id)!.node});
    markMemberships(manifest, nodes, records);
    for (const [id, node] of nodes) node.children = (manifest.children[id] ?? []).map(child => nodes.get(child)!);
    return nodes.get(rootId)!;
}

function branchTreeNode(round: PersistedRound): BranchTreeNode {
    const message = round.input.find(item => item.role === 'user')
        ?? round.output.find(item => item.role === 'assistant');
    return {
        id: round.id,
        role: message?.role === 'assistant' ? 'assistant' : 'user',
        content: typeof message?.content === 'string' ? message.content : '',
        timestamp: round.createdAt,
        isOnActivePath: false,
        memberOfBranches: [],
        children: [],
    };
}

function emptyBranchTree(): BranchTreeNode {
    return {
        id: '',
        role: 'system',
        content: '',
        timestamp: Date.now(),
        isOnActivePath: true,
        memberOfBranches: ['main'],
        children: [],
    };
}

/** Persisted Round → UI groups (pure); exported for the reload-consistency regression test. */
export function projectionGroups(projection: RoundProjection): SessionGroup[] {
    const groups: SessionGroup[] = [];
    if (projection.userMessage) groups.push(userGroup(projection));
    if (projection.assistantMessage) groups.push(assistantGroup(projection));
    return groups;
}

function userGroup(projection: RoundProjection): SessionGroup {
    return {
        invocation: projection.execution?.invocation,
        execution: projection.execution,
        id: `round-${projection.roundId}-user`,
        persistedNodeId: projection.roundId,
        role: 'user',
        content: projection.userMessage?.content ?? '',
        files: projection.userMessage?.files,
        timestamp: projection.createdAt,
        roundId: projection.roundId,
    };
}

function assistantGroup(projection: RoundProjection): SessionGroup {
    const message = projection.assistantMessage!;
    return {
        invocation: projection.execution?.invocation,
        execution: projection.execution,
        id: `round-${projection.roundId}-assistant`,
        persistedNodeId: projection.roundId,
        role: 'assistant',
        content: message.content,
        timestamp: projection.createdAt,
        roundId: projection.roundId,
        executionRoot: {
            id: message.persistedNodeId,
            executorId: projection.agentId ?? '',
            executorType: 'agent',
            name: 'Assistant',
            status: message.status,
            startTime: projection.createdAt,
            endTime: projection.completedAt,
            data: {
                output: message.content,
                thought: message.thinking ?? '',
                // Reloaded history must show the same terminal reason the live event stream did
                // (a cancelled/failed Round whose placeholder has no output).
                ...(message.error ? { error: message.error } : {}),
            },
            children: [...buildToolChildren(projection), ...buildFlowChildren(projection)],
        },
    };
}

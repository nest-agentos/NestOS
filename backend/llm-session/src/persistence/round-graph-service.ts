// @file: llm-conversation/src/persistence/round-graph-service.ts
// RoundGraphService — single entry point for all Round DAG structural mutations.
//
// Phase 1 (WP-02): Consolidates append, fork, ref move, delete, and
// branch creation into one validated service. RoundLog delegates
// structural operations here and focuses on the ILog contract (fold, draft).

import type { Round, RoundId, Ref, RoundResult, ExecutionRef } from '../contracts';
import type { ChatMessage } from '@nestos/llm-context';
import type { ContextProfileId } from '@nestos/llm-context';
import type { RoundManifest, PersistedRound, BranchMeta } from './round-types';
import type { RoundLogEvent, RoundChangeSet } from './round-events';
import { ulid } from './ulid';
import { roundToProjection } from './round-log';
import { toolCallsFromResult, roundStatusToNodeStatus } from './projection';
import type { ISessionRepository } from './types';
import { readRoundDocument } from './history-chain';

// ─── Error types ───────────────────────────────────────────────────────────

export class RoundGraphError extends Error {
    constructor(message: string, public readonly code: string) {
        super(message);
        this.name = 'RoundGraphError';
    }
}

// ─── RoundGraphService ─────────────────────────────────────────────────────

export class RoundGraphService {
    private static readonly foldTokens = new WeakMap<ISessionRepository, Map<string, symbol>>();
    private static readonly writeTails = new Map<string, Promise<void>>();
    private onEvent?: (event: RoundLogEvent) => void;

    constructor(
        private readonly engine: ISessionRepository,
        private readonly sessionId: string,
    ) {}


    setEventListener(fn: (event: RoundLogEvent) => void): void {
        this.onEvent = fn;
    }

    // ── Manifest ───────────────────────────────────────────────────────────

    /** Load manifest — returns empty structure for new sessions (no phantom root). */
    async loadManifest(): Promise<RoundManifest> {
        const raw = await this.engine.getManifest(this.sessionId) as unknown as Record<string, unknown>;
        if (raw?.children && 'rootRoundId' in raw) {
            return {
                schemaVersion: 3,
                rootRoundId: (raw.rootRoundId as RoundId) ?? null,
                branches: (raw.branches as Record<string, RoundId | null>) ?? { main: null },
                branchMeta: (raw.branchMeta as Record<string, BranchMeta>) ?? {},
                currentBranch: (raw.currentBranch as string) ?? 'main',
                currentHead: (raw.currentHead as RoundId) ?? null,
                children: (raw.children as Record<RoundId, RoundId[]>) ?? {},
            };
        }
        // Bootstrap: empty session — no phantom root.
        return {
            schemaVersion: 3,
            rootRoundId: null,
            branches: { main: null },
            branchMeta: {},
            currentBranch: 'main',
            currentHead: null,
            children: {},
        };
    }

    async saveManifest(manifest: RoundManifest): Promise<void> {
        await this.engine.updateManifest(this.sessionId, manifest);
    }

    // ── Append with validation ─────────────────────────────────────────────

    /**
     * Append a committed Round to the DAG.
     *
     * Validates:
     *   - No duplicate RoundId (committed rounds are immutable)
     *   - All parents reference existing round files
     *   - No self-parent (roundId cannot be in parents)
     *   - No phantom parents when session is not empty
     */
    async append(ref: Ref, round: Round, expectedHead?: RoundId | null): Promise<RoundId> {
        return this.withWrite(() => this.appendUnsafe(ref, round, expectedHead));
    }

    /** Replay an identical immutable append, including a body written before an index failure. */
    async commitExpected(ref: Ref, round: Round, expectedHead: RoundId | null): Promise<RoundId> {
        return this.withWrite(async () => {
            const manifest = await this.loadManifest();
            const existing = await this.readRound(round.id, ref, manifest);
            if (!existing) return this.appendUnsafe(ref, round, expectedHead, manifest, true);
            if (canonicalAdmission(existing) !== canonicalAdmission(round))
                throw new RoundGraphError('History retry differs from the persisted Round', 'ROUND_COMMIT_CONFLICT');
            if (manifest.rootRoundId === round.id || Object.values(manifest.branches).includes(round.id)
                || Object.values(manifest.children).some(ids => ids.includes(round.id))) return round.id;
            if ((manifest.branches[ref] ?? null) !== expectedHead)
                throw new RoundGraphError('History recovery branch head changed', 'HEAD_CONFLICT');
            await this.indexRound(ref, round, manifest);
            return round.id;
        });
    }

    private async appendUnsafe(ref: Ref, round: Round, expectedHead?: RoundId | null, snapshot?: RoundManifest, checked = false): Promise<RoundId> {
        const roundId = round.id || ulid();
        const persisted: PersistedRound = { ...round, id: roundId };

        const before = snapshot ?? await this.loadManifest();
        if (expectedHead !== undefined && (before.branches[ref] ?? null) !== expectedHead) {
            throw new RoundGraphError(
                `Branch head conflict for ${ref}: expected ${expectedHead ?? 'null'}, got ${before.branches[ref] ?? 'null'}`,
                'HEAD_CONFLICT',
            );
        }

        // ── Validation ──
        await this.validateAppend(roundId, round.historyParentIds, ref, before, checked);

        // Write round file first (self-healing order)
        await this.writeRound(roundId, persisted);

        await this.indexRound(ref, persisted, before);
        return roundId;
    }

    private async indexRound(ref: Ref, round: PersistedRound, manifest: RoundManifest): Promise<void> {
        const roundId = round.id;
        manifest.branches[ref] = roundId;
        manifest.rootRoundId = manifest.rootRoundId ?? roundId;
        if (manifest.currentBranch === ref) manifest.currentHead = roundId;

        // Maintain children reverse-index
        for (const parentId of round.historyParentIds) {
            if (!manifest.children[parentId]) manifest.children[parentId] = [];
            if (!manifest.children[parentId].includes(roundId)) {
                manifest.children[parentId].push(roundId);
            }
        }

        await this.saveManifest(manifest);

        // Emit event
        if (this.onEvent) {
            this.onEvent({
                type: 'round:appended',
                ref,
                roundId,
                projection: roundToProjection(round, roundId),
            });
        }

    }

    private async withWrite<T>(operation: () => Promise<T>): Promise<T> {
        const key = this.sessionId;
        const previous = RoundGraphService.writeTails.get(key) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>(resolve => { release = resolve; });
        const tail = previous.then(() => current);
        RoundGraphService.writeTails.set(key, tail);
        await previous;
        try {
            return await operation();
        } finally {
            release();
            if (RoundGraphService.writeTails.get(key) === tail) RoundGraphService.writeTails.delete(key);
        }
    }

    private async validateAppend(roundId: RoundId, parents: RoundId[], ref: Ref, manifest: RoundManifest, checked: boolean): Promise<void> {
        // No self-parent
        if (parents.includes(roundId)) {
            throw new RoundGraphError('Round cannot be its own parent', 'SELF_PARENT');
        }
        // No duplicate ID — committed rounds are immutable
        const existing = !checked && await this.readRound(roundId, ref, manifest);
        if (existing) {
            throw new RoundGraphError(
                `Round ${roundId} already exists — committed rounds are immutable`,
                'DUPLICATE_ID',
            );
        }

        const records = await this.readRounds(parents, ref, manifest);
        const missing = records.indexOf(null);
        if (missing !== -1) throw new RoundGraphError(`Parent round not found: ${parents[missing]}`, 'PARENT_NOT_FOUND');
    }

    /** Resolve a single manifest snapshot with bounded document I/O and stable ordering. */
    async readRounds(ids: RoundId[], ref: Ref, manifest: RoundManifest): Promise<Array<PersistedRound | null>> {
        const rounds: Array<PersistedRound | null> = [];
        for (let start = 0; start < ids.length; start += 16) {
            const page = ids.slice(start, start + 16);
            rounds.push(...await Promise.all(page.map(id => this.readRound(id, ref, manifest))));
        }
        return rounds;
    }

    // ── Read / Write ───────────────────────────────────────────────────────

    async readRound(roundId: RoundId, ref?: Ref, manifest?: RoundManifest): Promise<PersistedRound | null> {
        const state = manifest ?? await this.loadManifest();
        const documentId = state.branchMeta[ref ?? state.currentBranch]?.roundOverrides?.[roundId] ?? roundId;
        const round = await readRoundDocument(() => this.engine.readDocument(this.sessionId, `round-${documentId}.json`));
        return round && documentId !== roundId ? {...round, id: roundId} : round;
    }

    /** A token is shared only by readers of the same repository and Session. Eviction forces a miss. */
    foldToken(): symbol {
        let tokens = RoundGraphService.foldTokens.get(this.engine);
        if (!tokens) RoundGraphService.foldTokens.set(this.engine, tokens = new Map());
        const cached = tokens.get(this.sessionId);
        if (cached) return cached;
        if (tokens.size >= 256) tokens.delete(tokens.keys().next().value!);
        const token = Symbol();
        tokens.set(this.sessionId, token);
        return token;
    }

    private async writeRound(roundId: RoundId, round: PersistedRound): Promise<void> {
        await this.engine.writeDocument(this.sessionId, `round-${roundId}.json`, JSON.stringify(round, null, 2));
        RoundGraphService.foldTokens.get(this.engine)?.delete(this.sessionId);
    }

    /** Detach shared payloads on first mutation without changing message or lineage identities. */
    private async writeRoundUpdate(manifest: RoundManifest, roundId: RoundId, round: PersistedRound): Promise<void> {
        const ref = manifest.currentBranch;
        const metadata = manifest.branchMeta[ref];
        const documentId = metadata?.roundOverrides?.[roundId] ?? roundId;
        const shared = sharesPayload(manifest, ref, roundId, documentId);
        if (!shared) {await this.writeRound(documentId, {...round, id: documentId}); return;}
        const ownedId = ulid();
        await this.writeRound(ownedId, {...round, id: ownedId});
        manifest.branchMeta[ref] = {...(metadata ?? {createdAt: Date.now(), createdFrom: 'manual',
            forkedFromBranch: ref, branchRootRoundId: manifest.branches[ref] ?? roundId}),
            roundOverrides: {...metadata?.roundOverrides, [roundId]: ownedId}};
        await this.saveManifest(manifest);
    }

    /** The writer owns the complete read-modify-write cycle, including branch selection. */
    withManifest<T>(operation: (manifest: RoundManifest) => Promise<T>): Promise<T> {
        return this.withWrite(async () => operation(await this.loadManifest()));
    }

    // ── Fork — create sibling Round on a new branch ────────────────────────

    /** Continue after a complete Round, sharing its immutable history and output. */
    async branchAfterRound(sourceRoundId: RoundId, name?: Ref): Promise<{branchName: Ref; headRoundId: RoundId}> {
        if (name && (name.length > 256 || name !== name.trim() || /[\x00-\x1f]/.test(name))) throw new RoundGraphError('Invalid branch name', 'INVALID_NAME');
        return this.withManifest(async manifest => {
            const source = await this.readRound(sourceRoundId, manifest.currentBranch, manifest);
            if (!source || source._deleted) throw new RoundGraphError('Branch source is unavailable', 'NOT_FOUND');
            if (!['completed', 'failed', 'cancelled'].includes(source.status)) throw new RoundGraphError('Branch source is still running', 'ROUND_ACTIVE');
            const fromBranch = manifest.currentBranch;
            let branchName = name;
            if (!branchName) {
                let index = Object.keys(manifest.branches).length;
                do { branchName = `branch-${index++}`; } while (Object.hasOwn(manifest.branches, branchName));
            }
            if (branchName in manifest.branches) throw new RoundGraphError(`Branch already exists: ${branchName}`, 'BRANCH_EXISTS');
            manifest.branches[branchName] = sourceRoundId;
            manifest.branchMeta[branchName] = {createdAt: Date.now(), createdFrom: 'manual', forkedFromBranch: fromBranch,
                sourceRoundId, commonHeadId: sourceRoundId, branchRootRoundId: sourceRoundId,
                contextProfile: manifest.branchMeta[fromBranch]?.contextProfile,
                roundOverrides: manifest.branchMeta[fromBranch]?.roundOverrides};
            manifest.currentBranch = branchName; manifest.currentHead = sourceRoundId;
            await this.saveManifest(manifest);
            return {branchName, headRoundId: sourceRoundId};
        });
    }

    async forkUserRound(
        sourceRoundId: RoundId,
        options: { branchName?: Ref; createdFrom: 'regenerate' | 'manual' | 'edit' },
    ): Promise<{ branchName: Ref; sourceRoundId: RoundId; newRoundId: RoundId; commonHeadId?: RoundId }> {
        return this.withManifest(async manifest => {
            const source = await this.readRound(sourceRoundId, manifest.currentBranch, manifest);
            if (!source) throw new RoundGraphError(`Source round not found: ${sourceRoundId}`, 'NOT_FOUND');
            const userMessages = source.input.filter(m => m.role === 'user');
            if (userMessages.length === 0) throw new RoundGraphError(`Source round has no user message: ${sourceRoundId}`, 'NO_USER_MSG');

            const fromBranch = manifest.currentBranch;
            const commonHeadId = source.historyParentIds[0];
            let branchName = options.branchName;
            if (!branchName) {
                let n = Object.keys(manifest.branches).length;
                do { branchName = `branch-${n++}`; } while (manifest.branches[branchName] !== undefined);
            }
            if (manifest.branches[branchName] !== undefined) {
                throw new RoundGraphError(`Branch already exists: ${branchName}`, 'BRANCH_EXISTS');
            }

            const newRoundId = ulid();
            const copiedPayload = userMessages.map(message => ({
                ...message,
                ...(Array.isArray((message as any).attachments)
                    ? { attachments: (message as any).attachments.map((a: any) => ({ ...a })) }
                    : {}),
            } as ChatMessage));
            const newRound: PersistedRound = {
                id: newRoundId,
                sessionId: source.sessionId,
                historyParentIds: commonHeadId ? [commonHeadId] : [],
                input: copiedPayload,
                output: [],
                executions: [],
                status: 'pending',
                createdAt: Date.now(),
                origin: 'rebase',
                rebasedFrom: sourceRoundId,
            };
            await this.writeRound(newRoundId, newRound);

            // Update children index
            if (commonHeadId) {
                const children = manifest.children[commonHeadId] ?? (manifest.children[commonHeadId] = []);
                if (!children.includes(newRoundId)) children.push(newRoundId);
            }

            const meta: BranchMeta = {
                createdAt: Date.now(),
                createdFrom: options.createdFrom,
                forkedFromBranch: fromBranch,
                sourceRoundId,
                commonHeadId,
                branchRootRoundId: newRoundId,
                // Inherit context profile from parent branch (copy-on-write)
                contextProfile: manifest.branchMeta[fromBranch]?.contextProfile,
                roundOverrides: manifest.branchMeta[fromBranch]?.roundOverrides,
            };
            manifest.branches[branchName] = newRoundId;
            manifest.branchMeta[branchName] = meta;
            manifest.currentBranch = branchName;
            manifest.currentHead = newRoundId;
            await this.saveManifest(manifest);

            return { branchName, sourceRoundId, newRoundId, commonHeadId };
        });
    }

    /** Create a branch at the source Round's primary parent without committing a partial Round. */
    async createBranchForReplacement(
        sourceRoundId: RoundId | null,
        newRootRoundId: RoundId,
        options: { branchName?: Ref; createdFrom: 'regenerate' | 'manual' | 'edit' },
    ): Promise<{ branchName: Ref; commonHeadId?: RoundId }> {
        return this.withManifest(async manifest => {
            const source = sourceRoundId ? await this.readRound(sourceRoundId, manifest.currentBranch, manifest) : null;
            if (sourceRoundId && !source) throw new RoundGraphError(`Source round not found: ${sourceRoundId}`, 'NOT_FOUND');
            const fromBranch = manifest.currentBranch;
            const commonHeadId = source?.historyParentIds[0];
            let branchName = options.branchName;
            if (!branchName) {
                let index = Object.keys(manifest.branches).length;
                do { branchName = `branch-${index++}`; } while (manifest.branches[branchName] !== undefined);
            }
            if (manifest.branches[branchName] !== undefined) {
                throw new RoundGraphError(`Branch already exists: ${branchName}`, 'BRANCH_EXISTS');
            }
            manifest.branches[branchName] = commonHeadId ?? null;
            manifest.branchMeta[branchName] = {
                createdAt: Date.now(),
                createdFrom: options.createdFrom,
                forkedFromBranch: fromBranch,
                sourceRoundId: sourceRoundId ?? undefined,
                commonHeadId,
                branchRootRoundId: newRootRoundId,
                contextProfile: manifest.branchMeta[fromBranch]?.contextProfile,
                roundOverrides: manifest.branchMeta[fromBranch]?.roundOverrides,
            };
            manifest.currentBranch = branchName;
            manifest.currentHead = commonHeadId ?? null;
            await this.saveManifest(manifest);
            return { branchName, commonHeadId };
        });
    }

    // ── In-place mutations (SS3.3 whitelist) ───────────────────────────────

    /** Replace assistant/tool output in a Round without changing its ID or parents. */
    async setAssistantInRound(
        roundId: RoundId,
        update: { assistantMessages: ChatMessage[]; result?: RoundResult; agentId?: string },
    ): Promise<void> {
        return this.withManifest(async manifest => {
            const round = await this.readRound(roundId, manifest.currentBranch, manifest);
            if (!round) throw new RoundGraphError(`Round not found: ${roundId}`, 'NOT_FOUND');
            if (round._deleted) {
                throw new RoundGraphError(`Cannot update deleted Round: ${roundId}`, 'ROUND_DELETED');
            }
            const hasEffectiveAssistant = round.output.some(message => {
                if (message.role !== 'assistant') return false;
                const content = message.content as unknown;
                return typeof content === 'string'
                    ? content.trim().length > 0
                    : content != null && String(content).trim().length > 0;
            });
            if (hasEffectiveAssistant) {
                throw new RoundGraphError(
                    `Cannot overwrite completed Round: ${roundId}`,
                    'ROUND_ALREADY_COMPLETED',
                );
            }
            const updated: PersistedRound = {
                ...round,
                output: update.assistantMessages.map(message => ({ ...message })),
                status: 'completed',
                completedAt: round.status === 'completed' ? round.completedAt ?? Date.now() : Date.now(),
                ...(update.agentId ? { agentId: update.agentId } : {}),
                result: update.result,
            };
            await this.writeRoundUpdate(manifest, roundId, updated);

            const assistant = [...update.assistantMessages].reverse().find(message => message.role === 'assistant');
            const changes: RoundChangeSet = {
                completedAt: updated.completedAt, status: roundStatusToNodeStatus(updated.status),
                assistantContent: assistant && typeof assistant.content === 'string' ? assistant.content : '',
                thinking: assistant && typeof (assistant as any).thinking === 'string'
                    ? (assistant as any).thinking
                    : '',
                agentId: update.agentId,
                toolCalls: toolCallsFromResult(update.result),
                flowInteractions: update.result?.flowInteractions,
            };
            this.onEvent?.({ type: 'round:updated', roundId, changes });
        });
    }

    /** Update only the conversation transaction lifecycle fields. */
    async setConversationStatus(
        roundId: RoundId,
        status: NonNullable<Round['status']>,
        error?: string,
        result?: RoundResult,
    ): Promise<void> {
        return this.withManifest(async manifest => {
            const round = await this.readRound(roundId, manifest.currentBranch, manifest);
            if (!round) throw new RoundGraphError(`Round not found: ${roundId}`, 'NOT_FOUND');
            const completedAt = isTerminalConversationStatus(status) ? round.status === status ? round.completedAt ?? Date.now() : Date.now() : undefined;
            // Cancellation is a terminal failure too: dropping its reason made a reloaded run show an
            // unexplained empty assistant bubble while the live transcript had shown the reason.
            const failure = status === 'failed' || status === 'cancelled' ? error : undefined;
            await this.writeRoundUpdate(manifest, roundId, { ...round, status, completedAt, error: failure,
                // A failed Round keeps the Tool calls it managed to start, so a reloaded transcript can
                // still show which tool failed instead of dropping the node entirely.
                ...(result ? { result } : {}) });
            this.onEvent?.({
                type: 'round:updated',
                roundId,
                changes: { completedAt: completedAt ?? null, status: roundStatusToNodeStatus(status), error: failure, flowInteractions: result?.flowInteractions },
            });
        });
    }

    /** Associate a new execution without changing conversation lineage. */
    async attachExecution(roundId: RoundId, execution: ExecutionRef, admission?: import('../contracts').ExecutionAdmission): Promise<void> {
        return this.withManifest(async manifest => {
            const round = await this.readRound(roundId, manifest.currentBranch, manifest);
            if (!round) throw new RoundGraphError(`Round not found: ${roundId}`, 'NOT_FOUND');
            const executions = [...(round.executions ?? [])];
            const previous = executions.find(item => item.taskId === execution.taskId);
            if (previous && (previous.role !== execution.role || !sameInvocation(previous.invocation, execution.invocation)))
                throw new RoundGraphError('Task already belongs to another execution association', 'EXECUTION_IDENTITY_CONFLICT');
            if (previous && admission && !sameAdmission(round, admission))
                throw new RoundGraphError('Execution already has different admission facts', 'EXECUTION_ADMISSION_CONFLICT');
            if (!previous) {
                executions.push(execution);
                await this.writeRoundUpdate(manifest, roundId, { ...round, ...structuredClone(admission ?? {}), executions, status: 'running', completedAt: undefined });
            }
            const primary = [...executions].reverse().find(item => item.role === 'primary');
            this.onEvent?.({ type: 'round:updated', roundId, changes: { ...(!previous ? {completedAt: null} : {}), execution: primary, ...(admission ? {admission: structuredClone(admission)} : {}) } });
        });
    }

    /** Remove assistant payload — used by delete-assistant and resend. */
    async clearAssistantInRound(roundId: RoundId): Promise<void> {
        return this.withManifest(async manifest => {
            const round = await this.readRound(roundId, manifest.currentBranch, manifest);
            if (!round) return;
            const updated: PersistedRound = {
                ...round,
                output: [],
                result: undefined,
                status: 'pending',
                completedAt: undefined,
            };
            await this.writeRoundUpdate(manifest, roundId, updated);

            if (this.onEvent) {
                this.onEvent({ type: 'round:updated', roundId, changes: { assistantContent: '', thinking: '', completedAt: null } });
            }
        });
    }

    /** Soft-delete a Round. */
    async deleteRound(roundId: RoundId): Promise<void> {
        return this.withManifest(async manifest => {
            const round = await this.readRound(roundId, manifest.currentBranch, manifest);
            if (!round) return;
            await this.writeRoundUpdate(manifest, roundId, { ...round, _deleted: true });

            if (this.onEvent) {
                this.onEvent({ type: 'round:deleted', roundId });
            }
        });
    }

    /** Mark a Round as stale. */
    async markStale(roundId: RoundId): Promise<void> {
        return this.withManifest(async manifest => {
            const round = await this.readRound(roundId, manifest.currentBranch, manifest);
            if (!round) return;
            await this.writeRoundUpdate(manifest, roundId, { ...round, stale: true });

            if (this.onEvent) {
                this.onEvent({ type: 'round:updated', roundId, changes: { stale: true } });
            }
        });
    }

    // ── Ref operations ─────────────────────────────────────────────────────

    async createRef(name: string, at: RoundId): Promise<Ref> {
        return this.withManifest(async manifest => {
            if (manifest.branches[name] !== undefined) {
                throw new RoundGraphError(`Branch already exists: ${name}`, 'BRANCH_EXISTS');
            }
            manifest.branches[name] = at;
            await this.saveManifest(manifest);
            return name;
        });
    }

    async moveRef(ref: Ref, to: RoundId): Promise<void> {
        return this.withManifest(async manifest => {
            if (manifest.branches[ref] === undefined) {
                throw new RoundGraphError(`Branch not found: ${ref}`, 'NOT_FOUND');
            }
            manifest.branches[ref] = to;
            if (manifest.currentBranch === ref) manifest.currentHead = to;
            await this.saveManifest(manifest);
        });
    }

    async deleteRef(ref: Ref): Promise<void> {
        return this.withManifest(async manifest => {
            if (ref === 'main') {
                throw new RoundGraphError('Cannot delete the main branch', 'PROTECTED_REF');
            }
            if (manifest.branches[ref] === undefined) {
                throw new RoundGraphError(`Branch not found: ${ref}`, 'NOT_FOUND');
            }
            delete manifest.branches[ref];
            delete manifest.branchMeta[ref];
            if (manifest.currentBranch === ref) {
                manifest.currentBranch = 'main';
                manifest.currentHead = manifest.branches['main'] ?? null;
            }
            await this.saveManifest(manifest);
        });
    }

    async listRefs(): Promise<Ref[]> {
        const manifest = await this.loadManifest();
        return Object.keys(manifest.branches);
    }

    async renameRef(oldName: string, newName: string): Promise<void> {
        return this.withManifest(async manifest => {
            if (manifest.branches[oldName] === undefined) {
                throw new RoundGraphError(`Branch not found: ${oldName}`, 'NOT_FOUND');
            }
            if (manifest.branches[newName] !== undefined) {
                throw new RoundGraphError(`Branch already exists: ${newName}`, 'BRANCH_EXISTS');
            }
            manifest.branches[newName] = manifest.branches[oldName];
            manifest.branchMeta[newName] = manifest.branchMeta[oldName];
            delete manifest.branches[oldName];
            delete manifest.branchMeta[oldName];
            if (manifest.currentBranch === oldName) manifest.currentBranch = newName;
            await this.saveManifest(manifest);
        });
    }

    // ── Context profile ────────────────────────────────────────────────────

    /** Update the context profile pointer for a branch. */
    async setContextProfile(
        ref: Ref,
        profileId: ContextProfileId,
        revision: number,
        expectedRevision?: number,
    ): Promise<void> {
        return this.withManifest(async manifest => {
            if (manifest.branches[ref] === undefined) {
                throw new RoundGraphError(`Branch not found: ${ref}`, 'NOT_FOUND');
            }
            if (!manifest.branchMeta[ref]) {
                manifest.branchMeta[ref] = {
                    createdAt: Date.now(),
                    createdFrom: 'manual',
                    forkedFromBranch: ref,
                    sourceRoundId: manifest.branches[ref] ?? '',
                    branchRootRoundId: manifest.branches[ref] ?? '',
                };
            }
            const currentRevision = manifest.branchMeta[ref].contextProfile?.revision;
            if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
                throw new RoundGraphError(
                    `Context profile pointer conflict for ${ref}: expected r${expectedRevision}, got r${currentRevision ?? 0}`,
                    'PROFILE_CONFLICT',
                );
            }
            manifest.branchMeta[ref].contextProfile = { id: profileId, revision };
            await this.saveManifest(manifest);
        });
    }

    // ── Sibling lookup ─────────────────────────────────────────────────────

    async getSiblingRoundIds(roundId: RoundId, manifest?: RoundManifest): Promise<RoundId[]> {
        return (await this.getSiblingRounds(roundId, manifest)).map(round => round.id);
    }

    async getSiblingRounds(roundId: RoundId, manifest?: RoundManifest): Promise<PersistedRound[]> {
        const state = manifest ?? await this.loadManifest(), ref = state.currentBranch;
        const round = await this.readRound(roundId, ref, state);
        if (!round) return [];
        const parentId = round.historyParentIds[0];
        const ids = parentId ? state.children[parentId] ?? [] : [roundId];
        const others = await this.readRounds(ids.filter(id => id !== roundId), ref, state);
        if (ids.includes(roundId)) others.push(round);
        return others.filter((row): row is PersistedRound => !!row && !row._deleted)
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }

}

function sameInvocation(left: ExecutionRef['invocation'], right: ExecutionRef['invocation']): boolean {
    return left?.invocationId === right?.invocationId && left?.parentInvocationId === right?.parentInvocationId
        && left?.retryOfInvocationId === right?.retryOfInvocationId && left?.retryOfSessionId === right?.retryOfSessionId;
}

function sameAdmission(round: PersistedRound, admission: import('../contracts').ExecutionAdmission): boolean {
    return Object.entries(admission).every(([key, value]) => canonicalAdmission(value) === canonicalAdmission(round[key as keyof PersistedRound]));
}
function canonicalAdmission(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalAdmission).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalAdmission(item)}`).join(',')}}`;
    return JSON.stringify(value) ?? 'undefined';
}

/** Only live descendant heads can share this logical Round's payload. */
function sharesPayload(manifest: RoundManifest, ref: Ref, roundId: RoundId, documentId: RoundId): boolean {
    const targets = new Set(Object.entries(manifest.branches).flatMap(([branch, head]) =>
        branch !== ref && head && (manifest.branchMeta[branch]?.roundOverrides?.[roundId] ?? roundId) === documentId ? [head] : []));
    if (!targets.size) return false;
    const pending = [roundId], descendants = new Set<RoundId>();
    while (pending.length) {
        const id = pending.pop()!;
        if (descendants.has(id)) continue;
        if (targets.has(id)) return true;
        descendants.add(id);
        for (const child of manifest.children[id] ?? []) pending.push(child);
    }
    return false;
}

function isTerminalConversationStatus(status: NonNullable<Round['status']>): boolean {
    return status === 'completed'
        || status === 'failed'
        || status === 'cancelled';
}

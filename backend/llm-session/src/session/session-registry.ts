import {ulid} from '../persistence/ulid';
import { AgentEventStream } from './agent-event-stream';
import type { PersistedRound, RoundProjection } from '../persistence/round-types';
// @file: llm-conversation/session/session-registry.ts

import {
    SessionEvent,
    SessionGroup,
    SessionStatus,
    SessionRuntime,
    SessionSnapshot,
    SessionEventEnvelope,
    RegistryEvent,
} from '../core/types';
import { ConversationError, ConversationErrorCode } from '../core/errors';
import { ISessionRepository, type SessionLoadState } from '../persistence/types';
import { SessionState } from './session-state';
import { SessionEventBus } from './session-event-bus';
import { RoundLog, roundToProjection } from '../persistence/round-log';
import { collectHistoryChain, type SessionHistoryChain } from '../persistence/history-chain';
import {indexedSubmissionSource} from '../persistence/submission-receipt';
import { createSessionHost, type SessionHost } from '../utils/host-ports';

/**
 * Context returned by ensureBound() — shared across RoundOperations and BranchService.
 */
export interface BoundContext {
    sessionId: string;
    state: SessionState;
    runtime: SessionRuntime;
}

/**
 * SessionRegistry — session lifecycle, binding, state queries, and event routing.
 *
 * Owns the sessions Map, states Map, and binding state. RoundOperations and
 * BranchService depend on this component for ensureBound(), reloadSessionData(),
 * and event emission.
 */
export class SessionRegistry {
    // === 全局会话存储 ===
    private sessions = new Map<string, SessionRuntime>();
    private states = new Map<string, SessionState>();
    private _activeSessionId: string | null = null;

    // === 当前视图绑定 ===
    private _boundSessionId: string | null = null;
    private historyVersion = 0;
    private readonly reloads = new WeakMap<SessionState, symbol>();
    private readonly loadedBranches = new WeakMap<SessionState, string>();
    /** Projection loaded with the head chain, reused by the editor while the binding stands. */
    private readonly views = new Map<string, SessionLoadState>();
    private bindingVersion = 0;
    private readonly streams = new Set<AgentEventStream>();
    private readonly registrations = new Map<string, Promise<void>>();
    private eventUnsubscribe: (() => void) | null = null;
    private readonly eventListeners = new Set<(event: SessionEventEnvelope) => void>();

    // === 内部组件 ===
    private _eventBus: SessionEventBus;
    private _engine: ISessionRepository;

    constructor(engine: ISessionRepository, private readonly restoreRound: (round: PersistedRound, scope: object) => Promise<PersistedRound> = async round => round, readonly host: SessionHost = createSessionHost()) {
        this._engine = engine;
        this._eventBus = new SessionEventBus(host);
    }

    // === 访问器（供 RoundOperations / BranchService 使用）===

    get eventBus(): SessionEventBus { return this._eventBus; }
    get engine(): ISessionRepository { return this._engine; }
    get boundSessionId(): string | null { return this._boundSessionId; }
    get activeSessionId(): string | null { return this._activeSessionId; }

    // ── 会话绑定 ───────────────────────────────────────────────────────

    async bindSession(sessionId: string): Promise<SessionSnapshot> {
        await this.attachSession(sessionId);
        if (this.boundSessionId !== sessionId) throw new ConversationError(ConversationErrorCode.ABORTED, 'Bind cancelled');
        return this.getSnapshot();
    }

    async attachSession(sessionId: string): Promise<void> {
        this.unbindSession();
        const currentVersion = this.bindingVersion;
        try {
            await this.ensureRegistered(sessionId);
            if (this.bindingVersion !== currentVersion) {
                throw new ConversationError(ConversationErrorCode.ABORTED, 'Bind cancelled');
            }
            this._boundSessionId = sessionId;
            this._activeSessionId = sessionId;
            this.eventUnsubscribe = this._eventBus.onSession(sessionId, event => {
                if (event.type !== 'instructions:changed') this.historyVersion++;
                this.publishBoundEvent(event);
            });
            const runtime = this.sessions.get(sessionId);
            if (runtime && runtime.unreadCount > 0) {
                runtime.unreadCount = 0;
                this._eventBus.emitGlobal({
                    type: 'session_unread_updated',
                    payload: { sessionId, count: 0 },
                });
            }
        } catch (e) {
            const error = ConversationError.from(e);
            if (error.code !== ConversationErrorCode.ABORTED) this.host.logger.error('Failed to bind session', {sessionId, code: error.code});
            throw error;
        }
    }

    unbindSession(): void {
        this.bindingVersion++;
        for (const stream of this.streams) stream.close();

        if (this.eventUnsubscribe) {
            this.eventUnsubscribe();
            this.eventUnsubscribe = null;
        }

        this._boundSessionId = null;
    }

    /** Update the bound sessionId after the backing VFS file is renamed. */


    // ── 状态查询

    getSnapshot(): SessionSnapshot {
        if (!this._boundSessionId) {
            return { sessionId: '', sessions: [], status: 'idle', isRunning: false };
        }
        const state = this.states.get(this._boundSessionId);
        const runtime = this.sessions.get(this._boundSessionId);
        const status = runtime?.status || 'idle';
        const sessions = state?.getSessions() || [];

        // Detect interrupted execution from VFS meta.status
        let interruptedAssistantId: string | undefined;
        for (let i = sessions.length - 1; i >= 0; i--) {
            const s = sessions[i];
            if (s.role === 'assistant' && s.executionRoot?.status === 'running') {
                interruptedAssistantId = s.id;
                break;
            }
        }

        return {
            sessionId: this._boundSessionId,
            boundBranch: state && this.loadedBranch(state),
            sessions,
            status,
            isRunning: status === 'running' || status === 'queued',
            interruptedAssistantId,
        };
    }

    getSessions(): SessionGroup[] {
        if (!this._boundSessionId) return [];
        return this.states.get(this._boundSessionId)?.getSessions() || [];
    }

    getCurrentSessionId(): string | null { return this._boundSessionId; }

    /**
     * Projection read together with the head chain during the current bind, when the host reads
     * both in one snapshot. It is dropped again when a later bind does not re-read the chain, so
     * callers must treat an absent view as "read the store".
     */
    getLoadedView(sessionId: string): SessionLoadState | undefined { return this.views.get(sessionId); }

    getStatus(): SessionStatus | 'unbound' {
        if (!this._boundSessionId) return 'unbound';
        return this.sessions.get(this._boundSessionId)?.status || 'idle';
    }

    isGenerating(): boolean {
        if (!this._boundSessionId) return false;
        const runtime = this.sessions.get(this._boundSessionId);
        return runtime?.status === 'running' || runtime?.status === 'queued';
    }

    getAllSessions(): SessionRuntime[] {
        return Array.from(this.sessions.values());
    }

    getSessionRuntime(sessionId: string): SessionRuntime | undefined {
        return this.sessions.get(sessionId);
    }

    getSessionState(sessionId: string): SessionState | undefined {
        return this.states.get(sessionId);
    }

    restoreRuntimeMetadata(sessionId: string, metadata: { unreadCount?: number }): void {
        const runtime = this.sessions.get(sessionId);
        if (!runtime) return;
        if (Number.isSafeInteger(metadata.unreadCount) && metadata.unreadCount! >= 0) {
            runtime.unreadCount = metadata.unreadCount!;
        }
    }

    // ================================================================
    // 操作可行性检查
    // ================================================================

    ensureNotGenerating(action: string): void {
        if (this.isGenerating()) {
            throw new ConversationError(
                ConversationErrorCode.SESSION_BUSY,
                `Cannot ${action} while generating`
            );
        }
    }

    canRegenerate(messageId: string): { allowed: boolean; reason?: string } {
        if (this.isGenerating()) return { allowed: false, reason: 'Generating' };
        if (!this._boundSessionId) return { allowed: false, reason: 'No session bound' };

        const state = this.states.get(this._boundSessionId);
        if (!state) return { allowed: false, reason: 'Session not found' };

        const session = state.findSessionById(messageId);
        if (!session) return { allowed: false, reason: 'Message not found' };

        if (session.role === 'user') {
            return { allowed: true };
        }

        if (session.role === 'assistant') {
            const userRound = state.findUserRoundForAssistant(messageId);
            if (!userRound?.userMessage) {
                const reason = state.describeRegenerateFailure(messageId);
                this.host.logger.warn('Regenerate rejected', { messageId, reason });
                return { allowed: false, reason };
            }
            return { allowed: true };
        }

        return { allowed: false, reason: 'Invalid message role' };
    }

    canDeleteMessage(_messageId: string): { allowed: boolean; reason?: string } {
        return { allowed: !this.isGenerating(), reason: this.isGenerating() ? 'Generating' : undefined };
    }

    canEdit(messageId: string): { allowed: boolean; reason?: string } {
        if (this.isGenerating()) return { allowed: false, reason: 'Generating' };

        const state = this.states.get(this._boundSessionId || '');
        if (!state) return { allowed: false, reason: 'No session' };

        const session = state.findSessionById(messageId);
        if (!session) return { allowed: false, reason: 'Message not found' };
        if (session.role !== 'user') return { allowed: false, reason: 'Only user messages can be edited' };

        return { allowed: true };
    }

    // ================================================================
    // 事件
    // ================================================================

    onEvent(handler: (event: SessionEventEnvelope) => void): () => void {
        const listener = (event: SessionEventEnvelope) => handler(event);
        this.eventListeners.add(listener);
        return () => {this.eventListeners.delete(listener);};
    }

    events(): AgentEventStream {
        const stream = new AgentEventStream(() => this.streams.delete(stream));
        if (this.boundSessionId) this.streams.add(stream);
        else stream.close();
        return stream;
    }

    private publishBoundEvent(event: SessionEventEnvelope): void {
        for (const stream of this.streams) stream.push(event);
        for (const listener of [...this.eventListeners]) {
            if (!this.eventListeners.has(listener)) continue;
            try {listener(event);}
            catch (error) {this.host.logger.error('Session observer failed', {eventType: event.type, error});}
        }
    }

    onGlobalEvent(handler: (event: RegistryEvent) => void): () => void {
        return this._eventBus.onGlobal(handler);
    }

    // ================================================================
    // 守卫：ensureBound — RoundOperations / BranchService 的入口守卫
    // ================================================================

    ensureBound(): BoundContext {
        if (!this._boundSessionId) {
            throw new ConversationError(ConversationErrorCode.SESSION_INVALID, 'No session bound');
        }

        const state = this.states.get(this._boundSessionId);
        const runtime = this.sessions.get(this._boundSessionId);

        if (!state || !runtime) {
            throw new ConversationError(ConversationErrorCode.SESSION_NOT_FOUND, 'Session state not found');
        }

        return {
            sessionId: this._boundSessionId,
            state,
            runtime,
        };
    }

    // ================================================================
    // 会话加载
    // ================================================================

    loadedBranch(state: SessionState): string | undefined {
        return this.states.get(state.sessionId) === state ? this.loadedBranches.get(state) : undefined;
    }

    async reloadSessionData(sessionId: string, state: SessionState): Promise<void> {
        if (this.states.get(sessionId) !== state) return;
        const token = Symbol(), operationId = ulid(), started = Date.now();
        this.reloads.set(state, token);
        if (this.boundSessionId === sessionId) this.historyVersion++;
        this.views.delete(sessionId);
        const current = () => this.states.get(sessionId) === state && this.reloads.get(state) === token;
        const fields = () => ({operation: 'session.history.reload', sessionId, operationId, durationMs: Date.now() - started});
        try {
            await this.reloadCurrent(sessionId, state, current);
            this.host.logger.debug('Session history reload', {...fields(), stage: 'publish', result: current() ? 'success' : 'superseded'});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            this.host.logger.warn('Session history reload', {...fields(), stage: 'project', result: 'failure',
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SESSION_HISTORY_RELOAD_FAILED'});
            throw error;
        }
    }

    private async reloadCurrent(sessionId: string, state: SessionState, current: () => boolean): Promise<void> {
        const {chain, view} = await this.collectHeadChain(sessionId);
        if (!current()) return;
        // Only shared logical IDs can refer to different branch-owned documents.
        const replace = this.loadedBranch(state) !== chain.branch && chain.chain.some(id => state.hasRound(id));
        const projections = await this.projectRounds(chain, view, replace ? undefined : state, current);
        if (!current()) return;
        // No observable deletes or branch changes until every required projection is ready.
        const events = this.applyHistory(state, chain, projections, replace);
        this.loadedBranches.set(state, chain.branch);
        if (view) this.views.set(sessionId, view);
        for (const event of events) this.eventBus.emitSession(sessionId, event);
    }

    async refreshHistory(sessionId: string, branch: string, canApply: () => boolean): Promise<void> {
        const binding = this.bindingVersion;
        const assertBound = () => {
            if (this.boundSessionId !== sessionId || binding !== this.bindingVersion)
                throw new ConversationError(ConversationErrorCode.ABORTED, 'Session binding changed during history refresh');
        };
        assertBound();
        if (!canApply()) return;
        const history = ++this.historyVersion;
        const {chain, view} = await this.collectHeadChain(sessionId);
        assertBound();
        if (history !== this.historyVersion) return;
        if (chain.branch !== branch)
            throw new ConversationError(ConversationErrorCode.ABORTED, 'Session branch changed during history refresh');
        const replacement = new SessionState(sessionId);
        await this.loadRounds(replacement, chain, view);
        assertBound();
        if (this.historyVersion !== history || !canApply()) return;
        this.views.delete(sessionId);
        this.loadedBranches.set(replacement, branch);
        this.states.set(sessionId, replacement);
        this._eventBus.emitSession(sessionId, {type: 'history:refreshed', payload: {}});
    }

    // ================================================================
    // 内部：会话注册
    // ================================================================

    private ensureRegistered(sessionId: string): Promise<void> {
        const pending = this.registrations.get(sessionId);
        if (pending) return pending;
        const read: Promise<void> = this.register(sessionId, () => this.registrations.get(sessionId) === read).finally(() => {
            if (this.registrations.get(sessionId) === read) this.registrations.delete(sessionId);
        });
        this.registrations.set(sessionId, read);
        return read;
    }

    private async register(sessionId: string, active: () => boolean): Promise<void> {
        if (this.sessions.has(sessionId)) {
            const existing = this.sessions.get(sessionId)!;
            const state = this.states.get(sessionId);
            existing.lastActiveTime = Date.now();
            this._eventBus.ensureSession(sessionId);
            // A registered Session is not re-read here, so any projection from an earlier load may
            // be stale: drop it and let the caller read the store (or use its own invalidated cache).
            this.views.delete(sessionId);
            if (state && (existing.status === 'completed' || existing.status === 'failed')) {
                await this.reloadSessionData(sessionId, state);
            }
            return;
        }

        const runtime: SessionRuntime = { sessionId, status: 'idle', lastActiveTime: Date.now(), unreadCount: 0 };
        const state = new SessionState(sessionId);
        const {chain, view} = await this.collectHeadChain(sessionId);
        await this.loadRounds(state, chain, view);
        if (!active()) throw new ConversationError(ConversationErrorCode.ABORTED, 'Registration cancelled');

        this.loadedBranches.set(state, chain.branch);
        if (view) this.views.set(sessionId, view);
        this.sessions.set(sessionId, runtime);
        this.states.set(sessionId, state);
        this._eventBus.ensureSession(sessionId);
        this._eventBus.emitGlobal({ type: 'session_registered', payload: { sessionId } });
    }

    unregisterSession(sessionId: string, abortFn: (id: string) => void): void {
        const runtime = this.sessions.get(sessionId);
        if (runtime && (runtime.status === 'running' || runtime.status === 'queued')) abortFn(sessionId);
        if (this._boundSessionId === sessionId) this.unbindSession();
        this.registrations.delete(sessionId);
        this.sessions.delete(sessionId);
        this.states.delete(sessionId);
        this.views.delete(sessionId);
        this._eventBus.removeSession(sessionId);
        if (this._activeSessionId === sessionId) this._activeSessionId = null;
        this._eventBus.emitGlobal({ type: 'session_unregistered', payload: { sessionId } });
    }

    // ================================================================
    // Internal session lifecycle callbacks.
    // ================================================================

    updateStatus(sessionId: string, status: SessionStatus): void {
        const runtime = this.sessions.get(sessionId);
        if (!runtime) return;
        const prevStatus = runtime.status;
        runtime.status = status;
        runtime.lastActiveTime = Date.now();
        if (status !== 'failed') runtime.error = undefined;
        this._eventBus.emitGlobal({ type: 'session_status_changed', payload: { sessionId, status, prevStatus } });
    }

    incrementUnread(sessionId: string): void {
        if (sessionId === this._boundSessionId) return;
        const runtime = this.sessions.get(sessionId);
        if (runtime) {
            runtime.unreadCount++;
            this._eventBus.emitGlobal({ type: 'session_unread_updated', payload: { sessionId, count: runtime.unreadCount } });
        }
    }

    // ── 清理

    clearAll(abortAllFn: () => void): void {
        abortAllFn();
        this.unbindSession();
        this.eventListeners.clear();
        this.sessions.clear();
        this.states.clear();
        this.views.clear();
        this.registrations.clear();
        this._eventBus.clear();
        this._activeSessionId = null;
    }

    cleanupIdleSessions(maxIdleTime: number, abortFn: (id: string) => void): number {
        const now = Date.now();
        let cleaned = 0;
        for (const [sessionId, runtime] of this.sessions) {
            if (sessionId === this._activeSessionId || sessionId === this._boundSessionId) continue;
            if (runtime.status === 'running' || runtime.status === 'queued') continue;
            if (runtime.unreadCount > 0) continue;
            if (now - runtime.lastActiveTime > maxIdleTime) {
                this.unregisterSession(sessionId, abortFn);
                cleaned++;
            }
        }
        if (cleaned > 0) this.host.logger.info('Idle sessions cleaned', { count: cleaned });
        return cleaned;
    }

    // ================================================================
    // 内部：状态填充
    // ================================================================

    private async collectHeadChain(sessionId: string): Promise<{chain: SessionHistoryChain; view?: SessionLoadState}> {
        if (this._engine.loadView) {
            const {chain, manifest, settings} = await this._engine.loadView(sessionId);
            return {chain, view: {manifest, settings}};
        }
        if (this._engine.readHistoryChain) return {chain: await this._engine.readHistoryChain(sessionId)};
        const log = new RoundLog(this._engine, sessionId);
        const manifest = await log.loadManifest();
        return {chain: await collectHistoryChain(manifest, id => log.readRound(id, manifest.currentBranch, manifest))};
    }

    private async projectRounds(history: SessionHistoryChain, view?: SessionLoadState, existing?: SessionState, current?: () => boolean): Promise<RoundProjection[]> {
        // Only this pass owns the task listing. Do not retain it on the registered Session.
        const scope = {};
        const projections: RoundProjection[] = [];
        const offset = history.chain.length - history.rounds.length;
        for (const [index, round] of history.rounds.entries()) {
            if (current && !current()) break;
            if (!round || round._deleted || existing?.hasRound(round.id)) continue;
            const source = view && indexedSubmissionSource(round, history.chain[index + offset], view.manifest);
            const projection = roundToProjection(await this.restoreRound(round, scope), round.id);
            if (source) projection.committedSource = source;
            projections.push(projection);
        }
        return projections;
    }

    private async loadRounds(state: SessionState, history: SessionHistoryChain, view?: SessionLoadState): Promise<void> {
        for (const projection of await this.projectRounds(history, view)) state.loadFromProjection(projection);
    }

    private applyHistory(state: SessionState, history: SessionHistoryChain, projections: RoundProjection[], replace: boolean): SessionEvent[] {
        const head = new Set(history.chain);
        const removed = state.getRounds().filter(round => !head.has(round.roundId)).map(round => round.roundId);
        const events = removed.length ? state.apply({type: 'round:deleted', roundId: removed[0], cascadeIds: removed}) : [];
        const deletedIds = state.retainTransientForRounds(head);
        if (deletedIds.length) events.push({type: 'messages:deleted', payload: {deletedIds}});
        if (replace) {
            const replacement = new SessionState(state.sessionId);
            for (const projection of projections) replacement.loadFromProjection(projection);
            state.replaceHistory(replacement);
            events.push({type: 'history:refreshed', payload: {}});
        } else {
            for (const projection of projections) {
                events.push(...state.apply({type: 'round:appended', ref: history.branch, roundId: projection.roundId, projection}));
            }
        }
        return events;
    }
}

import {harnessObservation, type HarnessClient, type HarnessEvents, type HarnessObservation} from '@nestos/cells-driver';
import {safeCode, type RecordConversationPort} from '@nestos/kanban/integration';
import type {DecisionConversationBinding, DecisionConversationOptions} from './decision-conversation-ports';
import {requireValue} from './validation';

type Watch = Parameters<RecordConversationPort['watch']>[0];
type Target = {wake: () => void; busy: boolean; activeTurn?: string; lastTurn?: string};
type Group = {client: Promise<HarnessClient>; refs: number; profile?: Promise<string>; events?: PlanningEvents};

/** Channel identity is per decision. Native lifecycle events are shared only within an authorized profile. */
export function decisionConversationWatches(options: DecisionConversationOptions): Pick<RecordConversationPort,'watch'|'watchKey'> {
    const groups = new Map<string, Group>();
    const scope = (binding: DecisionConversationBinding) =>
        JSON.stringify([binding.projectId, binding.workspaceId, binding.profileId, options.remote.list?.(binding.projectId)]);
    const watchKey = (value: Watch) => {
        const binding = value.binding as DecisionConversationBinding, channel = binding.channelId ?? binding.id;
        return binding.retainedPlanning ? JSON.stringify([scope(binding), channel, value.sessionId]) : channel;
    };
    return {watchKey, watch: async (value, wake) => {
        const binding = value.binding as DecisionConversationBinding, started = Date.now();
        const key = binding.retainedPlanning ? scope(binding) : undefined;
        const group: Group = (key && groups.get(key)) || {client: options.remote.projectHarness(binding.projectId), refs: 0};
        if (key) groups.set(key, group);
        ++group.refs;
        const release = async () => {
            if (--group.refs) return;
            if (key) groups.delete(key);
            try {group.events?.close();}
            finally {await (await group.client.catch(() => undefined))?.close();}
        };
        try {
            const stop = await attach(options, group, binding, value.sessionId, () => {if (!key || scope(binding) === key) wake();}, started);
            let closed = false;
            return async () => {if (closed) return; closed = true; try {await stop();} finally {await release();}};
        } catch (error) {
            await release();
            options.log({operationId: binding.id, boardId: binding.boardId, stage:'coordination.watch.attach',
                result:'failure', code:safeCode(error, 'COORDINATION_WATCH_FAILED'), durationMs:Date.now() - started});
            throw error;
        }
    }};
}

async function attach(options: DecisionConversationOptions, group: Group, binding: DecisionConversationBinding,
    sessionId: string | undefined, wake: () => void, started: number) {
    const client = await group.client;
    requireValue(client.subscribeChannel, 'SESSION_CHANNEL_REQUIRED');
    const stop = client.subscribeChannel(binding.channelId ?? binding.id, wake);
    try {
        if (!binding.retainedPlanning) return stop;
        requireValue(sessionId, 'COORDINATION_SESSION_REQUIRED');
        if (!options.remote.sessionStatus || !client.eventSnapshot || !client.subscribe) {
            const close = await observeLegacy(options, binding, sessionId, wake);
            return async () => {try {stop();} finally {await close();}};
        }
        const profileId = await (group.profile ??= readProfile(client, binding));
        if (!group.events) {
            group.events = new PlanningEvents(options, {...binding, profileId}, client);
            options.log({operationId: binding.id, boardId: binding.boardId, stage:'coordination.watch.shared',
                result:'success', durationMs:Date.now() - started});
        }
        const off = group.events.add(sessionId, wake);
        return () => {try {stop();} finally {off();}};
    } catch (error) {stop(); throw error;}
}

async function readProfile(client: HarnessClient, binding: DecisionConversationBinding) {
    const {profiles} = await client.profiles();
    const profile = profiles.find(row => row.projectRuntime && (row.id === binding.profileId || row.aliases?.includes(binding.profileId)));
    requireValue(profile, 'KANBAN_HARNESS_UNAVAILABLE');
    requireValue(profile.workspaces.some(row => row.id === binding.workspaceId), 'KANBAN_HARNESS_WORKSPACE_MISMATCH');
    return profile.id;
}

async function observeLegacy(options: DecisionConversationOptions, binding: DecisionConversationBinding, sessionId: string, wake: () => void) {
    const reader = await options.remote.projectConversation(binding.projectId, binding.profileId, sessionId, undefined, true);
    try {
        const busy = () => {const state = reader.snapshot(); return Boolean(state.active || state.pending);};
        let active = busy();
        const off = reader.subscribe(() => {const next = busy(); if (active && !next) wake(); active = next;});
        return async () => {try {off();} finally {await reader.close();}};
    } catch (error) {await reader.close(); throw error;}
}

class PlanningEvents {
    private readonly targets = new Map<string, Set<Target>>();
    private readonly stopStatus: () => void;
    private readonly stopEvents: () => void;
    private readonly lifetime = new AbortController();
    private cursor?: {after: number; eventEpoch: string};
    private reading = false;
    private changed = false;

    constructor(private readonly options: DecisionConversationOptions, private readonly binding: DecisionConversationBinding,
        private readonly client: HarnessClient) {
        this.stopStatus = options.remote.sessionStatus.subscribe(binding.projectId, () => this.status());
        try {this.stopEvents = client.subscribe(binding.profileId, () => {void this.read();});}
        catch (error) {this.stopStatus(); throw error;}
    }

    add(id: string, wake: () => void) {
        const listeners = this.targets.get(id) ?? new Set<Target>();
        const target = {wake, busy: false};
        const {projectId, profileId} = this.binding;
        observe(target, this.options.remote.sessionStatus.get(projectId, profileId, id));
        this.targets.set(id, listeners.add(target));
        return () => {listeners.delete(target); if (!listeners.size) this.targets.delete(id);};
    }

    private status() {
        const {projectId, profileId} = this.binding, service = this.options.remote.sessionStatus;
        const rows = service.records?.(projectId);
        if (rows) {
            for (const row of rows) if (row.profileId === profileId)
                for (const target of this.targets.get(row.sessionId) ?? []) observe(target, row.observation);
        } else {
            for (const [id, targets] of this.targets) for (const target of targets) observe(target, service.get(projectId, profileId, id));
        }
    }

    private async read() {
        if (this.reading) {this.changed = true; return;}
        const {signal} = this.lifetime;
        this.reading = true;
        try {
            do {
                this.changed = false;
                try {await this.readPage(signal);}
                catch (error) {if (!signal.aborted) await this.reconcile(error);}
            } while (this.changed && !signal.aborted);
        } finally {this.reading = false;}
    }

    private async readPage(signal: AbortSignal) {
        const page = await this.client.eventSnapshot(this.binding.profileId, this.cursor, {signal, toolDetail: 'summary'});
        if (signal.aborted) return;
        const gap = page.gap || this.cursor && page.epoch !== this.cursor.eventEpoch;
        this.cursor = {after: page.cursor, eventEpoch: page.epoch};
        this.consume(page);
        if (gap) await this.reconcile();
    }

    /** A fast turn may start and finish in one page, leaving the status projection idle throughout. */
    private consume(page: HarnessEvents) {
        const changed = new Set<Target>();
        for (const {message} of page.events) {
            const id = message.params?.threadId, turn = message.params?.turn as {id?: unknown} | undefined;
            if (typeof id !== 'string' || typeof turn?.id !== 'string') continue;
            for (const target of this.targets.get(id) ?? []) if (transition(target, message.method, turn.id)) changed.add(target);
        }
        // One advance reads every pending channel request, even after a large replay.
        for (const target of changed) target.wake();
    }

    private async reconcile(error?: unknown) {
        const {id, boardId, projectId} = this.binding, started = Date.now();
        try {
            await this.options.remote.sessionStatus.refresh(projectId);
            this.status();
            if (!error) await this.checkMissing();
        }
        catch (failure) {error = failure;}
        this.options.log({operationId: id, boardId, stage: 'coordination.watch.reconcile', result: error ? 'failure' : 'success',
            code: error ? safeCode(error, 'COORDINATION_WATCH_FAILED') : undefined, durationMs: Date.now() - started});
    }

    /** A bounded project directory can omit a running session. Only repair known active turns on a cursor gap. */
    private async checkMissing() {
        if (!this.client.inspect) return;
        const {profileId} = this.binding, {signal} = this.lifetime;
        for (const [id, targets] of this.targets) {
            if (signal.aborted) return;
            const busy = [...targets].filter(target => target.busy && target.activeTurn);
            if (!busy.length || !this.missing(id)) continue;
            const turns = busy.map(target => target.activeTurn);
            const {session} = await this.client.inspect(profileId, id, {signal});
            if (signal.aborted || session.id !== id) continue;
            const state = harnessObservation(session, [], {source: 'inspect'});
            busy.forEach((target, i) => {if (targets.has(target) && target.activeTurn === turns[i]) observe(target, state);});
        }
    }

    private missing(id: string) {
        const {projectId, profileId} = this.binding;
        const row = this.options.remote.sessionStatus.get(projectId, profileId, id);
        return !row || row.refreshError?.code === 'LIST_TRUNCATED';
    }

    close() {
        this.lifetime.abort();
        this.targets.clear();
        try {this.stopEvents();} finally {this.stopStatus();}
    }
}

function observe(target: Target, state?: HarnessObservation) {
    if (!state || !reliable(state)) return;
    if (state.receiptUnknown || state.execution !== 'idle') {
        target.busy = true;
        target.activeTurn = state.activeTurnId ?? target.activeTurn;
    } else if (target.busy && markIdle(target, target.activeTurn)) target.wake();
}

function reliable(state: HarnessObservation) {
    return !state.stale && !state.refreshError && state.connection === 'online' && state.execution !== 'unknown';
}

function transition(target: Target, method: string, turn: string) {
    if (method === 'turn/started') {target.busy = true; target.activeTurn = turn;}
    return method === 'turn/completed' && (!target.activeTurn || target.activeTurn === turn) && markIdle(target, turn);
}

function markIdle(target: Target, turn?: string) {
    target.busy = false;
    target.activeTurn = undefined;
    if (turn && target.lastTurn === turn) return false;
    target.lastTurn = turn;
    return true;
}

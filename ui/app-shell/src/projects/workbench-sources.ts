import {expandStatus} from './status-projection';
import {randomUUID} from '@nestos/common';
import {bindViewSources, overlay as delegate} from '../lifecycle/view-sources';
import type {ApplicationBackend, ApplicationServices, ApplicationViewEvent, ApplicationViewSources, ConversationWorkbenchView, PreparedConversation, SessionEditorInitialData, WorkbenchNavigationView, WorkbenchView} from '@nestos/app-contracts/services';
import type {IFileSystem} from '@nestos/vfs-core';
import type {SessionOpenView} from '@nestos/app-contracts/services';

type StatusRows = WorkbenchNavigationView['statuses'][string];
type StatusIndex = Map<string, Map<string, StatusRows[number]>>;

function indexStatuses(rows: StatusRows): StatusIndex {
    const profiles: StatusIndex = new Map();
    for (const row of rows) {
        let sessions = profiles.get(row.profileId);
        if (!sessions) profiles.set(row.profileId, sessions = new Map());
        if (!sessions.has(row.sessionId)) sessions.set(row.sessionId, row);
    }
    return profiles;
}

/** Adapt one owned view observation to existing UI ports without extra remote listeners. */
export class WorkbenchSources {
    private readonly listeners = new Map<keyof ApplicationViewSources, Set<(value: any) => void>>();
    private readonly statusBaselines = new Map<string, ApplicationViewSources['remoteStatus']>();
    private readonly statuses = new Map<string, {rows: StatusRows; index?: StatusIndex}>();
    private stop?: () => void;
    private closed = false;
    private cursor: number;
    private recovering?: Promise<void>;
    private readonly skills = new Map<string, number>();
    private readonly changes = new Map<keyof ApplicationViewSources, number>();
    private initialNavigationUsed = false;
    constructor(readonly opening: ConversationWorkbenchView) {this.cursor = opening.cursor;}
    async start(): Promise<void> {
        const stop = await this.opening.subscribe(event => this.deliver(event), failure => this.recover(failure.code));
        if (this.closed) {stop(); return;}
        this.stop = stop;
        const snapshot = this.opening.eventSnapshot();
        if (this.cursor < snapshot.firstSequence - 1) this.recover('WORKBENCH_OBSERVATION_GAP');
        else for (const event of snapshot.events) this.deliver(event);
    }
    close(): void {this.closed = true; this.stop?.(); this.stop = undefined; this.listeners.clear(); this.statuses.clear(); this.statusBaselines.clear();}
    private on<K extends keyof ApplicationViewSources>(topic: K, listener: (value: ApplicationViewSources[K]) => void): () => void {
        let listeners = this.listeners.get(topic);
        if (!listeners) this.listeners.set(topic, listeners = new Set());
        listeners.add(listener); return () => {listeners.delete(listener);};
    }
    observeSessionMonitor(changed: (sessionId?: string) => void): () => void {
        const stops = [
            this.on('repository', event => {if (event?.kind !== 'ui-state') changed(event?.sessionId);}),
            this.on('kernel', event => changed(event.sessionId)),
            this.on('global', event => changed(event.payload.sessionId)),
            this.on('remoteStatus', () => changed()),
            this.on('conversation', event => changed(event.resourceId)),
        ];
        return () => stops.forEach(stop => stop());
    }
    private deliver(event: ApplicationViewEvent): void {
        if (this.closed) return;
        if (event.sequence > 0) {if (event.sequence <= this.cursor) return; this.cursor = event.sequence;}
        if (!(event.topic === 'repository' && event.value?.kind === 'ui-state' || event.topic === 'mounts' && event.value?.kind === 'status'))
            this.changes.set(event.topic, this.cursor);
        let value = event.value;
        if (event.topic === 'remoteStatus') {
            const id = event.value.projectId;
            const snapshot = expandStatus(this.statusBaselines.get(id), event.value);
            if (!snapshot) {this.recover('WORKBENCH_STATUS_GAP'); return;}
            if (snapshot.revision !== undefined) this.statusBaselines.set(id, snapshot);
            this.statuses.set(id, {rows: snapshot.rows});
            value = snapshot;
        }
        for (const listener of [...(this.listeners.get(event.topic) ?? [])]) listener(value);
    }
    private recover(code: string): void {
        if (this.closed || this.recovering) return;
        const operationId = randomUUID(), started = performance.now();
        this.statusBaselines.clear();
        this.cursor = this.opening.eventSnapshot().cursor;
        console.warn('[Workbench observation]', {operation: 'workbench.observe', stage: 'reconcile', result: 'failure', code, operationId, durationMs: 0});
        this.recovering = this.opening.readNavigation({projectId: null, resetStatuses: true}).then(view => {
            if (this.closed) return;
            this.navigation(view);
            for (const [projectId, rows] of Object.entries(view.statuses)) this.deliver({sequence: 0, topic: 'remoteStatus', value: {projectId, rows}});
            this.deliver({sequence: 0, topic: 'repository', value: undefined});
            this.deliver({sequence: 0, topic: 'mounts', value: undefined});
            const resourceId = this.opening.activeNativeResourceId ?? this.opening.native?.resourceId;
            if (resourceId) this.deliver({sequence: 0, topic: 'conversation', value: {resourceId}});
        }).catch(error => {
            const raw = (error as {code?: unknown})?.code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'WORKBENCH_RECONCILE_FAILED';
            console.warn('[Workbench observation]', {operation: 'workbench.observe', operationId, stage: 'reconcile', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        })
            .finally(() => {this.recovering = undefined;});
    }
    services(source: ApplicationServices): ApplicationServices {
        const bound = bindViewSources(source, (topic, listener) => this.on(topic, listener));
        return {...bound, projects: this.projects(bound.projects)};
    }

    private statusRow(projectId: string, profileId: string, sessionId: string) {
        const snapshot = this.statuses.get(projectId);
        if (!snapshot) return;
        snapshot.index ??= indexStatuses(snapshot.rows);
        return snapshot.index.get(profileId)?.get(sessionId);
    }
    private projects(source: ApplicationServices['projects']): ApplicationServices['projects'] {
        const remote = source.remoteMounts, status = remote?.sessionStatus;
        const sessionStatus = status && delegate(status, {
            subscribe: (projectId, listener) => this.on('remoteStatus', event => {if (event.projectId === projectId) listener();}),
            records: projectId => this.statuses.get(projectId)?.rows ?? [],
            record: (projectId, profileId, sessionId) => this.statusRow(projectId, profileId, sessionId),
            get: (projectId, profileId, sessionId) => this.statusRow(projectId, profileId, sessionId)?.observation,
        });
        return delegate(source, {remoteMounts: remote && delegate(remote, {sessionStatus})});
    }
    files(source: IFileSystem): IFileSystem {
        return delegate(source, {onAny: listener => this.on('navigation', listener),
            on: (type, listener) => this.on('navigation', event => {if (event.type === type) listener(event as Parameters<typeof listener>[0]);})});
    }
    chat(source: NonNullable<WorkbenchView['chat']>): NonNullable<WorkbenchView['chat']> {
        const configuration = source.configuration, skills = source.sessionSkills;
        return {...source, configuration: configuration && delegate(configuration, {subscribe: listener => this.on('configuration', listener)}),
            sessionSkills: delegate(skills, {onChange: (id, listener) => this.skills.has(id)
                ? Promise.resolve(this.on('skills', event => {if (event.sessionId === id) listener();}))
                : skills.onChange(id, listener)})};
    }
    async session(id: string, backend: ApplicationBackend) {
        if (!this.opening.openSession) return backend.openSessionView(id);
        return this.trackSession(id, await this.opening.openSession(id));
    }
    trackSession(id: string, session: SessionOpenView): SessionOpenView {
        this.skills.set(id, (this.skills.get(id) ?? 0) + 1);
        let disposed = false;
        return delegate(session, {activate: async (branch, presentation) => this.currentPresentation(await session.activate(branch, presentation)),
            dispose: async () => {
            if (disposed) return; disposed = true;
            const remaining = (this.skills.get(id) ?? 1) - 1;
            if (remaining) this.skills.set(id, remaining); else this.skills.delete(id);
            await session.dispose();
        }});
    }
    private currentPresentation(initial: SessionEditorInitialData): SessionEditorInitialData {
        const cursor = initial.presentationCursor;
        if (cursor === undefined) return initial;
        const changed = (...topics: (keyof ApplicationViewSources)[]) => topics.some(topic => (this.changes.get(topic) ?? 0) > cursor);
        return {...initial,
            targets: changed('configuration', 'agents') ? undefined : initial.targets,
            independentCalls: changed('kernel', 'repository') ? undefined : initial.independentCalls,
            skills: changed('skills', 'agents') ? undefined : initial.skills,
            instructionQueue: changed('session') ? undefined : initial.instructionQueue,
            taskAttachment: changed('kernel') ? undefined : initial.taskAttachment};
    }
    conversation(prepared: PreparedConversation): PreparedConversation {
        return {...prepared, conversation: delegate(prepared.conversation, {
            subscribe: listener => this.on('conversation', event => {if (event.resourceId === prepared.resourceId) listener();}),
        })};
    }
    navigation(view: WorkbenchNavigationView): WorkbenchNavigationView {
        for (const [projectId, rows] of Object.entries(view.statuses)) this.statuses.set(projectId, {rows});
        return view;
    }
    initialNavigation(path: string): WorkbenchNavigationView | undefined {
        const view = this.opening.initialNavigation;
        if (this.initialNavigationUsed || !view || this.opening.resourceId !== path) return;
        this.initialNavigationUsed = true;
        if (this.recovering || (['navigation', 'repository', 'files', 'favorites', 'mounts'] as const)
            .some(topic => this.changes.has(topic))) return;
        const statuses = {...view.statuses};
        for (const projectId of Object.keys(statuses)) statuses[projectId] = this.statuses.get(projectId)?.rows ?? statuses[projectId];
        return {...view, statuses};
    }
}

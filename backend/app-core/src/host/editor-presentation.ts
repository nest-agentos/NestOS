import {createModuleLogger, randomUUID} from '@nestos/common';
import {IndependentCallCommand, SessionCommand, type IndependentCallView, type RootTargetCatalog, type SessionInstructionQueue} from '@nestos/llm-session/contracts';
import type {LocalApplicationServices, SessionEditorInitialData, SessionPresentationState, WorkbenchChatControls} from '@nestos/app-contracts/services';
import {agentProjectScopes} from '../configuration/agent-project-scope';
import {SESSION_ATTACHMENT_KEY} from '@nestos/app-contracts/services';
import {readSessionExecution} from './session-execution-view';
import {readTaskAttachment} from './task-attachment';
import type {ViewObservation} from './view-observation';

const log = createModuleLogger('session-editor-presentation');

export async function prepareEditorPresentation(services: LocalApplicationServices, observation: ViewObservation,
    chat: Pick<WorkbenchChatControls, 'sessionSkills' | 'configuration'>, initial: SessionEditorInitialData, projectId?: string | null, taskAttachmentKey?: string, management = false): Promise<SessionPresentationState> {
    const sessionId = initial.sessionId, cursor = observation.getViewCursor();
    const operationId = randomUUID(), started = performance.now();
    const key = taskAttachmentKey ?? (management ? SESSION_ATTACHMENT_KEY : undefined);
    const [metadata, activity] = await Promise.all([
        Promise.allSettled([readEditorTargets(services, projectId), chat.sessionSkills.list(sessionId),
            chat.configuration ? undefined : readModelConnections(services.agentService)]),
        readActivity(services, initial, key),
    ]);
    const [targets, skills, models] = metadata;
    const changes = activityChanges(observation, cursor, sessionId);
    const refresh = changes.tasks || changes.calls || changes.queue;
    const baseline = refresh ? observation.getViewCursor() : cursor;
    const current = refresh ? await readActivity(services, initial, key, {changes, activity}) : activity;
    const invalid = refresh ? activityChanges(observation, baseline, sessionId) : changes;
    const fields = {operationId, sessionId, sharedConfiguration: !!chat.configuration, durationMs: Math.round(performance.now() - started)};
    reportPresentation(fields, {targets, skills, models, ...current});
    if (refresh) reportRefresh(fields, changes, invalid);
    return {
        presentationCursor: cursor, ...projectActivity(current, invalid, sessionId),
        modelConnections: models.status === 'fulfilled' && !observation.changedSince(cursor, ['agents', 'configuration']) ? models.value : undefined,
        targets: targets.status === 'fulfilled' && !observation.changedSince(cursor, ['configuration', 'agents']) ? targets.value : undefined,
        skills: skills.status === 'fulfilled' && !observation.changedSince(cursor, ['skills', 'agents'], sessionId) ? skills.value : undefined,
    };
}

function activityChanges(source: ViewObservation, cursor: number, sessionId: string) {
    const kernel = source.changedSince(cursor, ['kernel'], sessionId);
    const session = source.changedSince(cursor, ['session'], sessionId);
    return {tasks: kernel || session, calls: kernel || source.changedSince(cursor, ['repository'], sessionId), queue: session};
}

type Changes = ReturnType<typeof activityChanges>;
type Activity = {
    independentCalls: PromiseSettledResult<IndependentCallView[]>;
    recovery: PromiseSettledResult<SessionPresentationState['taskAttachment']>;
    queue: PromiseSettledResult<SessionInstructionQueue | undefined>;
    execution: PromiseSettledResult<NonNullable<SessionPresentationState['executionTasks']>>;
};

async function readSection<T>(read: () => T | Promise<T>, retained?: PromiseSettledResult<T>): Promise<PromiseSettledResult<T>> {
    if (retained) return retained;
    try {return {status: 'fulfilled', value: await read()};}
    catch (reason) {return {status: 'rejected', reason};}
}

// Reconcile a concurrent change once inside the original read. Never replay a write or an unrelated catalog.
async function readActivity(services: LocalApplicationServices, initial: SessionEditorInitialData, key?: string,
    retry?: {changes: Changes; activity: Activity}): Promise<Activity> {
    const sessionId = initial.sessionId, branchId = initial.manifest.currentBranch;
    const keep = (section: keyof Changes) => retry && !retry.changes[section] ? retry.activity : undefined;
    const [independentCalls, recovery, queue, execution] = await Promise.all([
        readSection(() => services.commandBus.execute<IndependentCallView[]>(IndependentCallCommand.List, {sessionId, branchId}), keep('calls')?.independentCalls),
        readSection(() => key !== undefined ? readTaskAttachment(services, sessionId, key) : undefined, keep('tasks')?.recovery),
        readSection(() => (retry ? undefined : initial.snapshot.instructionQueue)
            ?? services.commandBus.execute<SessionInstructionQueue>(SessionCommand.GetInstructionQueue), keep('queue')?.queue),
        readSection(() => retry || initial.snapshot.sessions.some(group => group.execution)
            ? readSessionExecution(services.kernel.kernel, sessionId) : [], keep('tasks')?.execution),
    ]);
    return {independentCalls, recovery, queue, execution};
}

function projectActivity({independentCalls, execution, recovery, queue}: Activity, invalid: Changes, sessionId: string) {
    return {
        executionTasks: execution.status === 'fulfilled' && !invalid.tasks ? execution.value : undefined,
        taskAttachment: recovery.status === 'fulfilled' && !invalid.tasks ? recovery.value : undefined,
        independentCalls: independentCalls.status === 'fulfilled' && !invalid.calls ? independentCalls.value : undefined,
        instructionQueue: queue.status === 'fulfilled' && queue.value?.sessionId === sessionId && !invalid.queue ? queue.value : undefined,
    };
}

function reportRefresh(fields: {operationId: string; sessionId: string; durationMs: number}, changes: Changes, invalid: Changes) {
    const stale = invalid.tasks || invalid.calls || invalid.queue;
    log.info('session.editor.prepare', {...fields, stage: 'activity.refresh', ...changes,
        result: stale ? 'stale' : 'success', code: stale ? 'EDITOR_ACTIVITY_CHANGED' : undefined});
}

async function readModelConnections(service: LocalApplicationServices['agentService']) {
    const [connections, fallback] = await Promise.all([service.getConnections(), service.getDefaultConnection()]);
    return {connections, defaultConnectionId: fallback?.id};
}

async function readEditorTargets(services: LocalApplicationServices, projectId?: string | null): Promise<RootTargetCatalog> {
    const catalog = await services.commandBus.execute<RootTargetCatalog>(SessionCommand.ListTargets);
    if (projectId === null) return catalog;
    const ids = [...new Set(catalog.entries.filter(entry => entry.target.kind === 'agent').map(entry => entry.target.id))];
    if (!ids.length) return catalog;
    const scopes = await agentProjectScopes(services.vfs, services.projects).read(ids);
    return {...catalog, entries: catalog.entries.filter(({target}) => {
        const scope = scopes[target.id];
        return target.kind !== 'agent' || scope?.kind !== 'selected' || !!projectId && scope.projectIds.includes(projectId);
    })};
}

function reportPresentation(fields: {operationId: string; sessionId: string; durationMs: number}, sections: Record<string, PromiseSettledResult<unknown>>): void {
    let failed = false;
    for (const [stage, result] of Object.entries(sections)) {
        if (result.status === 'fulfilled') continue;
        failed = true;
        const code = (result.reason as {code?: unknown} | undefined)?.code;
        log.warn('session.editor.prepare', {...fields, stage, result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'EDITOR_PRESENTATION_READ_FAILED'});
    }
    if (!failed) log.debug('session.editor.prepare', {...fields, stage: 'metadata', result: 'success'});
}

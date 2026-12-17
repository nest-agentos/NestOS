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
    chat: Pick<WorkbenchChatControls, 'sessionSkills'>, initial: SessionEditorInitialData, projectId?: string | null, taskAttachmentKey?: string, management = false): Promise<SessionPresentationState> {
    const sessionId = initial.sessionId, cursor = observation.getViewCursor();
    const operationId = randomUUID(), started = performance.now();
    const [targets, independentCalls, skills, recovery, queue, execution, models, committed] = await Promise.allSettled([
        readEditorTargets(services, projectId),
        services.commandBus.execute<IndependentCallView[]>(IndependentCallCommand.List, {sessionId, branchId: initial.manifest.currentBranch}),
        chat.sessionSkills.list(sessionId),
        management || taskAttachmentKey ? readTaskAttachment(services, sessionId, taskAttachmentKey ?? SESSION_ATTACHMENT_KEY) : undefined,
        initial.snapshot.instructionQueue ?? services.commandBus.execute<SessionInstructionQueue>(SessionCommand.GetInstructionQueue),
        initial.snapshot.sessions.some(group => group.execution)
            ? readSessionExecution(services.kernel.kernel, sessionId) : [],
        readModelConnections(services.agentService),
        readCommittedSubmissions(services, initial),
    ]);
    const fields = {operationId, sessionId, durationMs: Math.round(performance.now() - started)};
    reportPresentation(fields, {targets, independentCalls, skills, recovery, queue, execution, models, committed});
    return {
        presentationCursor: cursor,
        executionTasks: execution.status === 'fulfilled' && !observation.changedSince(cursor, ['kernel', 'session'], sessionId) ? execution.value : undefined,
        modelConnections: models.status === 'fulfilled' && !observation.changedSince(cursor, ['agents', 'configuration']) ? models.value : undefined,
        targets: targets.status === 'fulfilled' && !observation.changedSince(cursor, ['configuration', 'agents']) ? targets.value : undefined,
        independentCalls: independentCalls.status === 'fulfilled' && !observation.changedSince(cursor, ['kernel', 'repository'], sessionId) ? independentCalls.value : undefined,
        skills: skills.status === 'fulfilled' && !observation.changedSince(cursor, ['skills', 'agents'], sessionId) ? skills.value : undefined,
        taskAttachment: recovery.status === 'fulfilled' && !observation.changedSince(cursor, ['kernel', 'session'], sessionId) ? recovery.value : undefined,
        instructionQueue: queue.status === 'fulfilled' && queue.value?.sessionId === sessionId
            && !observation.changedSince(cursor, ['session'], sessionId) ? queue.value : undefined,
        committedSubmissionIds: committed.status === 'fulfilled' && !observation.changedSince(cursor, ['session', 'repository'], sessionId) ? committed.value : undefined,
    };
}

async function readCommittedSubmissions(services: LocalApplicationServices, initial: SessionEditorInitialData): Promise<string[]> {
    const records = (initial.manifest.uiState as {operationRecords?: unknown[]} | undefined)?.operationRecords;
    if (!Array.isArray(records) || !records.length) return [];
    const checks = records.flatMap(item => {
        const record = item as {kind?: string; conversationId?: string; context?: {operationId?: string}; input?: {sessionRequest?: {submission?: unknown}; request?: {submission?: unknown}}};
        const id = record.context?.operationId;
        if (record.kind !== 'send' || !id || (record.conversationId && record.conversationId !== initial.sessionId)) return [];
        const submission = record.input?.sessionRequest?.submission ?? record.input?.request?.submission
            ?? {id, source: {kind: 'conversation', ownerId: initial.sessionId, id}};
        return [{id, submission}];
    });
    if (!checks.length) return [];
    const results = await Promise.all(checks.map(async ({id, submission}) =>
        await services.commandBus.execute<boolean>(SessionCommand.HasCommittedSubmission, {sessionId: initial.sessionId, submission}) ? id : undefined));
    return results.filter((id): id is string => id !== undefined);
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

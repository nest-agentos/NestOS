import {FSError} from '@nestos/vfs-core';
import {FlowInvocationCommand, SessionCommand} from '@nestos/llm-session/contracts';
import type {SessionPresentationState, ApplicationBackend, LocalApplicationServices, OpenedApplicationView, OpenViewRequest, WorkbenchView} from '@nestos/app-contracts/services';
import {ViewObservation} from './view-observation';
import {ResourceWorkbench} from './conversation-workbench';
type WorkbenchOpener = (request: import('@nestos/app-contracts/services').WorkbenchOpenRequest) => Promise<ResourceWorkbench>;
import {taskAttachment} from './task-attachment';
import {readStartup} from './startup-read';
import {prepareEditorPresentation} from './editor-presentation';

/** A cold view can activate immediately because it cannot replace an existing editor binding. */
export async function openView(services: LocalApplicationServices, backend: ApplicationBackend, request: OpenViewRequest, createWorkbench?: WorkbenchOpener): Promise<OpenedApplicationView> {
    if (request.workbench.initialSessionId && services.sessionManager.getSnapshot().sessionId)
        throw new FSError('EBUSY', 'Cold view opening requires an unbound client');
    const sessionId = request.workbench.initialSessionId;
    if (request.managementSession && (!sessionId || sessionId.length > 256 || request.resourceId || typeof request.managementSession.sidebar !== 'boolean')) throw new FSError('EINVAL', 'Management startup requires one session');
    const sharedEventHints = services.events ? true : undefined;
    if (request.resourceId) {
        const [events, view] = await Promise.allSettled([
            resourceEventBaseline(services),
            openResourceView(services, backend, request, createWorkbench),
        ]);
        if (view.status === 'rejected') throw view.reason;
        if (events.status === 'rejected') {
            await view.value.dispose();
            throw events.reason;
        }
        return {...view.value, ...events.value, sharedEventHints};
    }
    const eventBaseline = await services.events?.eventBaseline();
    const observation = new ViewObservation(services);
    let workbench: WorkbenchView | undefined;
    try {
        const managementProject = request.managementSession && typeof services.superadmin?.workbenchProject === 'function'
            && (await services.superadmin.capabilities()).canView;
        const options = request.managementSession ? {...request.workbench, initialNavigation: false, initialSessionScope: 'superadmin' as const,
            managementProject} : request.workbench;
        const results = await Promise.allSettled([
            backend.workbenchView(options), backend.readUiDocuments(request.documents),
            request.managementSession ? readStartup(backend, services, {superadmin: {tab: 'sessions', sessionId, includeSessionList: request.managementSession.sidebar}}) : undefined,
        ] as const);
        if (results[0].status === 'fulfilled') workbench = results[0].value;
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
        await observation.addChat(workbench!, workbench?.initialSession?.manifest.id);
        const management = results[2].status === 'fulfilled' ? results[2].value?.superadmin : undefined;
        const authorized = !request.managementSession || management?.value?.capabilities.canView === true;
        const initial = authorized && workbench?.initialSession ? await prepareInitial(services, workbench, request, observation) : undefined;
        const projectId = workbench?.initialSession?.project?.project.id;
        const connectionInterests = projectId && services.projects.remoteMounts?.list(projectId).length ? [projectId] : [];
        await workbench?.connections?.update(connectionInterests, 0);
        const cursor = observation.getViewCursor();
        // This synchronous projection and cursor form the baseline for subsequent Session events.
        if (initial) alignSnapshot(services, initial);
        return {eventBaseline, sharedEventHints, management, documents: (results[1] as PromiseFulfilledResult<Record<string, unknown>>).value, workbench: workbench!, initial, observation, cursor,
            taskAttachmentKey: request.taskAttachmentKey,
            connectionInterests,
            dispose: () => closeOpenedView(observation, workbench)};
    } catch (error) {
        const cleanup = await Promise.allSettled([closeOpenedView(observation, workbench), rollbackBinding(services, workbench)]);
        const failures = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (failures.length) throw new AggregateError([error, ...failures], 'View opening and cleanup failed');
        throw error;
    }
}

async function resourceEventBaseline(services: LocalApplicationServices): Promise<Pick<OpenedApplicationView, 'eventBaseline' | 'initialUnreadNotifications'>> {
    const events = services.events;
    if (!events?.notificationSummary) return {eventBaseline: await events?.eventBaseline()};
    try {
        const summary = await events.notificationSummary();
        return {eventBaseline: summary.head, initialUnreadNotifications: summary.unread};
    } catch (error) {
        const code = error instanceof FSError ? error.code : 'EVENT_BASELINE_SUMMARY_FAILED';
        console.warn('[workbench.events]', {operation: 'workbench.open', stage: 'event-summary', result: 'failure', code});
    }
    return {eventBaseline: await events.eventBaseline()};
}

function alignSnapshot(services: LocalApplicationServices, initial: NonNullable<OpenedApplicationView['initial']>): void {
    const snapshot = structuredClone(services.sessionManager.getSnapshot());
    if (snapshot.sessionId !== initial.sessionId) throw new FSError('EBUSY', 'Initial view binding changed');
    initial.snapshot = snapshot;
    if (snapshot.view) {
        initial.manifest = snapshot.view.manifest;
        initial.settings = snapshot.view.settings;
        initial.title = snapshot.view.manifest.title;
    }
}

async function rollbackBinding(services: LocalApplicationServices, view?: WorkbenchView): Promise<void> {
    const id = view?.initialSession?.manifest.id;
    if (id && services.sessionManager.getSnapshot().sessionId === id) await services.commandBus.execute(SessionCommand.Unbind);
}

async function prepareInitial(services: LocalApplicationServices, view: WorkbenchView, request: OpenViewRequest, observation: ViewObservation) {
    const initial = await view.initialSession!.activate(request.branch), sessionId = initial.sessionId;
    const before = observation.getViewCursor();
    if (request.managementSession && view.chat) {
        const presentation = await prepareEditorPresentation(services, observation, view.chat, initial, null, request.taskAttachmentKey, true);
        return {...initial, ...presentation};
    }
    if (view.chat) {
        const projectId = view.initialSession?.project?.project.id;
        const [presentation, flowInvocations] = await Promise.all([
            prepareEditorPresentation(services, observation, view.chat, initial, projectId, request.taskAttachmentKey, false),
            services.commandBus.execute<NonNullable<SessionPresentationState['flowInvocations']>>(FlowInvocationCommand.List, {sessionId}),
        ]);
        if (!observation.changedSince(before, ['kernel', 'repository'], sessionId)) presentation.flowInvocations = flowInvocations;
        return {...initial, ...presentation};
    }
    const [recovery, flowInvocations] = await Promise.all([
        request.taskAttachmentKey ? taskAttachment(services, sessionId, request.taskAttachmentKey) : undefined,
        services.commandBus.execute<NonNullable<SessionPresentationState['flowInvocations']>>(FlowInvocationCommand.List, {sessionId}),
    ]);
    const presentation: SessionPresentationState = {};
    if (!observation.changedSince(before, ['kernel', 'session'], sessionId)) presentation.taskAttachment = recovery;
    if (!observation.changedSince(before, ['kernel', 'repository'], sessionId)) presentation.flowInvocations = flowInvocations;
    return {...initial, ...presentation};
}

async function closeOpenedView(observation: ViewObservation, view?: WorkbenchView): Promise<void> {
    const results = await Promise.allSettled([observation.dispose(), view?.connections?.dispose(), view?.initialSession?.dispose(),
        view?.chat?.configuration?.dispose(), view?.browser.dispose()]);
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Opened view cleanup failed');
}

async function openResourceView(services: LocalApplicationServices, backend: ApplicationBackend, request: OpenViewRequest,
    createWorkbench: WorkbenchOpener = input => new ResourceWorkbench(services).initialize(backend, input)): Promise<OpenedApplicationView> {
    const opening = await createWorkbench({resourceId: request.resourceId!, documents: request.documents, displayedFilesPolicy: request.workbench.displayedFilesPolicy,
        initialPage: request.initialPage ?? {sidebar: true, composer: true}});
    return {documents: opening.documents, workbench: opening.workbench, conversationWorkbench: opening,
        observation: opening.observation, cursor: opening.cursor, dispose: () => opening.dispose()};
}

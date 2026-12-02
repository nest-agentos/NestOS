import {resolveBrowserTarget} from '@nestos/app-contracts';
import type {
    ApplicationBackend, ConversationWorkbenchView, ProjectConversationPort, ProjectService,
} from '@nestos/app-contracts/services';
import {createModuleLogger, t} from '@nestos/common';
import {
    SessionCommand, type ICommandBus, type ISessionRepository, type RootCallTarget,
    type RootTargetCatalog, type SubmissionReceipt, type SubmissionRequest,
} from '@nestos/llm-session/contracts';

const log = createModuleLogger('session-monitor');

export interface MonitorSendTarget {
    sessionId: string;
    path: string;
    branch?: string;
}

export interface MonitorSendDeps {
    backend: Pick<ApplicationBackend, 'submitSession'>;
    repository: Pick<ISessionRepository, 'getManifest' | 'readDocument'>;
    commandBus?: ICommandBus;
    projects?: ProjectService;
    opening?: Pick<ConversationWorkbenchView, 'openConversation'>;
}

export type SendMonitorInstruction = (target: MonitorSendTarget, text: string, operationId: string) => Promise<void>;

function errorCode(error: unknown): string {
    const raw = (error as {code?: unknown} | null)?.code;
    return typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'SESSION_MONITOR_SEND_FAILED';
}

async function resolveLocalTarget(deps: MonitorSendDeps, sessionId: string, branch: string): Promise<RootCallTarget> {
    if (!deps.commandBus) throw Object.assign(new Error(t('callable.catalog.unavailable')), {code: 'CALL_TARGET_UNAVAILABLE'});
    const [catalog, manifest] = await Promise.all([
        deps.commandBus.execute<RootTargetCatalog>(SessionCommand.ListTargets),
        deps.repository.getManifest(sessionId),
    ]);
    const draft = manifest.uiState?.branchDrafts?.[branch];
    let selected: {kind: 'agent' | 'flow'; id: string} | undefined = draft?.inputTarget
        ?? (draft?.inputAgentId ? {kind: 'agent', id: draft.inputAgentId} : undefined);
    const head = manifest.branches[branch];
    if (!selected && head) {
        const content = await deps.repository.readDocument(sessionId, `round-${head}.json`);
        const round = content ? JSON.parse(content) as {agentId?: string; target?: {kind: 'agent' | 'flow'; id: string}} : undefined;
        selected = round?.target ?? (round?.agentId ? {kind: 'agent', id: round.agentId} : undefined);
    }
    selected ??= manifest.createdWithAgentId ? {kind: 'agent', id: manifest.createdWithAgentId} : undefined;
    const choice = catalog.entries.find(entry => entry.target.kind === selected?.kind && entry.target.id === selected.id)
        ?? catalog.entries.find(entry => entry.target.kind === 'agent' && entry.target.id === 'default')
        ?? catalog.entries.find(entry => entry.target.kind === 'agent');
    if (!choice) throw Object.assign(new Error(t('callable.catalog.unavailable')), {code: 'CALL_TARGET_UNAVAILABLE'});
    return choice;
}

async function sendLocal(deps: MonitorSendDeps, sessionId: string, text: string, operationId: string, hintedBranch?: string): Promise<void> {
    const manifest = await deps.repository.getManifest(sessionId);
    const branch = hintedBranch || manifest.currentBranch;
    const choice = await resolveLocalTarget(deps, sessionId, branch);
    const request: SubmissionRequest = {
        expectedSessionId: sessionId,
        expectedBranch: branch,
        target: {kind: choice.target.kind, id: choice.target.id, version: choice.target.version},
        expectedTarget: {...choice.target},
        source: {kind: 'composer', text, attachments: [], values: {}},
        submission: {id: operationId, source: {kind: 'conversation', ownerId: sessionId, id: operationId}},
    };
    const inspect = () => deps.commandBus?.execute<SubmissionReceipt>(SessionCommand.InspectSubmissionReceipt, request);
    if ((await inspect())?.status === 'accepted') return;
    let receipt: SubmissionReceipt;
    try {
        receipt = await deps.backend.submitSession(request);
    } catch (error) {
        const observed = await inspect()?.catch(() => undefined);
        if (observed?.status === 'accepted') return;
        throw error;
    }
    if (receipt.operationId !== operationId || receipt.status !== 'accepted')
        throw Object.assign(new Error(t('workbench.monitor.sendUnknown')), {code: 'SUBMISSION_UNKNOWN'});
}

async function openRemotePort(deps: MonitorSendDeps, path: string, target: Extract<ReturnType<typeof resolveBrowserTarget>, {kind: 'remote'}>): Promise<ProjectConversationPort> {
    if (deps.opening?.openConversation) return (await deps.opening.openConversation(path)).conversation;
    const mounts = deps.projects?.remoteMounts;
    const project = mounts && await deps.projects?.forFolder(target.folder);
    if (!mounts || !project || !target.profileId || !target.nativeSessionId)
        throw Object.assign(new Error(t('toolbox.unavailable')), {code: 'REMOTE_CONVERSATION_UNAVAILABLE'});
    return mounts.projectConversation(project.project.id, target.profileId, target.nativeSessionId, {timeoutMs: 8000}, target.archived);
}

async function sendRemote(deps: MonitorSendDeps, path: string, target: Extract<ReturnType<typeof resolveBrowserTarget>, {kind: 'remote'}>,
    text: string, operationId: string): Promise<void> {
    const port = await openRemotePort(deps, path, target);
    try {
        const state = await port.read({includeUsage: false});
        if (state.disconnected) throw Object.assign(new Error(t('harness.disconnected')), {code: 'REMOTE_OFFLINE'});
        const activeTurnId = state.observation?.activeTurnId;
        if (activeTurnId && state.canSteer && port.steer) {
            await port.steer(text, activeTurnId, [], operationId);
            return;
        }
        if (state.canQueue && port.enqueue) {
            await port.enqueue(text, [], undefined, operationId);
            return;
        }
        if (state.canSend === false) throw Object.assign(new Error(t('workbench.monitor.inputBusy')), {code: 'EBUSY'});
        await port.send(text, [], undefined, operationId);
    } finally {
        await port.close();
    }
}

export function createMonitorSender(deps: MonitorSendDeps): SendMonitorInstruction {
    return async (target, text, operationId) => {
        const trimmed = text.trim();
        if (!trimmed) return;
        const started = performance.now();
        let stage = 'resolve';
        try {
            const route = resolveBrowserTarget(target.path);
            if (route.kind === 'session') {
                stage = 'local.submit';
                await sendLocal(deps, route.sessionId, trimmed, operationId, target.branch);
            } else if (route.kind === 'remote' && route.profileId && route.nativeSessionId) {
                stage = 'remote.send';
                await sendRemote(deps, target.path, route, trimmed, operationId);
            } else {
                throw Object.assign(new Error(t('toolbox.unavailable')), {code: 'UNSUPPORTED_SESSION_TARGET'});
            }
            log.info('session-monitor.send', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            log.warn('session-monitor.send', {operationId, stage, result: 'failure', code: errorCode(error), durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    };
}

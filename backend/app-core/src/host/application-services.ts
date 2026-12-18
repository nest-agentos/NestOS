import type { LocalApplicationServices } from '@nestos/app-contracts/services';
import type { ApplicationRuntime } from '../runtime/create-application-runtime';

/** Only the host owns dispose(), recovery and client execution contexts. */
export function bindLocalApplicationServices(runtime: ApplicationRuntime): LocalApplicationServices {
    const { vfs, llmDriver, agentService, configuration, sessionRepository, flowEngine, sessionFiles, flowInstallations, toolPackages,
        directoryMounts, projects, projectSync, digitalTwin, dream, superadmin, kanban, kanbanHarnessDefaults, dreamHarnessDefaults, kernel, sessionManager, commandBus } = runtime;
    const workflows = runtime.roomWorkflows;
    const roomWorkflows = workflows && {
        inspectSession: workflows.inspectSession.bind(workflows),
        previewRevision: workflows.previewRevision.bind(workflows),
        previewAppend: workflows.previewAppend.bind(workflows),
        readSnapshot: workflows.readSnapshot.bind(workflows),
        readSource: workflows.readSource.bind(workflows),
        listRuns: workflows.listRuns.bind(workflows),
        preview: workflows.preview.bind(workflows),
        readBranch: workflows.readBranch.bind(workflows),
        readEntries: workflows.readEntries.bind(workflows),
        fetchBlobLines: workflows.fetchBlobLines.bind(workflows),
        listAudit: workflows.listAudit.bind(workflows),
        readAudit: workflows.readAudit.bind(workflows),
        change: workflows.change.bind(workflows),
    };
    const directory = runtime.managedAgents, root = '/home/admin/agents';
    const managedAgentVisibility: LocalApplicationServices['managedAgentVisibility'] = directory && {
        includes: id => directory.includes(id), refresh: () => directory.refresh(),
        includesPath: path => !path.startsWith(root + '/') || directory.includesPath(path.slice(root.length), id => agentService.getAgentResourceId(id)),
    };
    return { sessionHandoffs:runtime.sessionHandoffs, managedAgentVisibility, roomWorkflows,roomBackend:runtime.roomBackend, sessionArchiveFiles: runtime.sessionArchiveFiles, roomExecution: runtime.roomExecution, roomChainService: runtime.roomChainService, events: runtime.events, diagnostics: runtime.diagnostics, serviceControl:runtime.serviceControl,editorSwapStore: runtime.editorSwapStore, vfs, llmDriver, agentService, configuration, sessionRepository, flowEngine, sessionFiles, flowInstallations, toolPackages,
        directoryMounts, projects, projectSync, digitalTwin, dream, superadmin, kanban, kanbanHarnessDefaults, dreamHarnessDefaults, kernel, sessionManager, commandBus,
        sessionLifecycle: runtime.sessionLifecycle, archivedNativeDeletion: runtime.archivedNativeDeletion,
        recordProjectFileChange: (...args) => projects.recordBrowserFileChange(...args),
        acquireConversation: id => runtime.openConversation(id),
        prepareSession: async id => {
            const conversation = await runtime.openConversation(id);
            try { return await runtime.prepareSession?.(id) ?? true; } finally { await conversation.dispose(); }
        }, startBackground: runtime.startBackground?.bind(runtime) };
}

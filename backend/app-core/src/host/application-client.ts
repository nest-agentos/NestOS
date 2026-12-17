import {openCalendarView} from '../calendar/view';
import {projectFileReadingPositions} from './file-reading-positions';
import {SeqProjectTagStore} from '../projects/tags/store';
import {RoomService} from '../rooms/service';
import {RoomStore} from '../rooms/store';
import {roomSummaries} from '../rooms/summaries';
import {listGameSaves, readGameSave, writeGameSave} from './game-archive';
import {projectDiagnosticAccess} from './project-diagnostic-access';
import {agentProjectScopes} from '../configuration/agent-project-scope';
import {mailView} from './mail-view';
import {kanbanConfigurationResources} from '../presets/kanban-configuration-resources';
import {swarmRecovery} from '../presets/swarm-recovery';
import {KanbanExamples} from '../presets/kanban-examples';
import {openPersonalKanbanStore} from '../kanban/store';
import {studyPrompts} from '../resources/catalog';
import {createTextGeneration, listTextModels} from '../configuration/text-generation';
import {readRecentProjectSessions} from './recent-project-sessions';
import {readWorkbenchTags} from './workbench-tags';
import {readSessionMonitor} from './session-monitor';
import {sessionResponse} from '../session/session-response';
import {reportClientDiagnostic} from './client-diagnostic';
import {assistantOverview} from '../assistant/overview';
import {publicConfiguration} from './configuration-access';
import {DocumentChatFileView} from '../document-chat/file';
import {documentChatBacklinks} from '../document-chat/backlinks';
import {submitSession, prepareSessionBranch} from '../session/submit-session';
import { navigationView, warmNavigation } from './navigation-view';
import { createNestosProviderTemplates } from '@nestos/kernel-adapters/llm/presets';
import { createFileSystemView, FSError } from '@nestos/vfs-core';
import { createToolboxFiles } from '../configuration/toolbox-files';
import { withConfigurationImport } from '../configuration/configuration-import';
import { SettingsService } from '../settings/SettingsService';
import { OcrService } from '../configuration/ocr-service';
import { NestosInitialFiles } from '../presets/initial-files';
import { createNestosFlowDrawers } from '../presets/flow-library';
import { PrivilegedCommandService } from '../kernel/privileged-command-service';
import {configuredToolCatalog} from '../kernel/tool-commands';
import { createSessionSkillControls } from '@nestos/kernel-adapters';
import { ProjectSessions } from '../projects/project-sessions';
import { SessionLifecycleService } from '@nestos/llm-session';
import { WorkbenchArchiveExporter } from '../projects/workbench-archive';
import { WorkbenchArchiveImporter } from '../projects/workbench-import';
import { exportSessionBundle } from '../session/session-bundle';
import { exportRemoteSession } from '../session/remote-session-export';
import { resolveProjectFavorite } from '../projects/favorites/routes';
import { manageRemoteSession, manageRemoteSessions } from '../session/remote-session-management';
import { unmountRemoteProject } from '../projects/unmount-project';
import { ToolboxInventory } from '../configuration/toolbox-catalog';
import { SkillsEngine } from '../configuration/skills-files';
import { ToolboxResources } from '../configuration/toolbox-resources';
import { listRemoteHarnessAgents } from '../projects/remote-agent-catalog';
import { conversationBranches } from '@nestos/cells-driver';
import { prepareWorkbenchView } from './workbench-view';
import { openSessionView } from './session-view';
import { openProjectDraft } from './project-draft-opening';
import { observeConnections } from './connection-observation';
import { listPinnedWindows, readUiDocuments, setPinnedWindow, writeUiDocuments } from './ui-documents';
import {changeDiscussionGroup, discussionGroups} from '../rooms/discussion-groups';
import { ViewScope } from './view-scope';
import {ResourceWorkbench} from './conversation-workbench';
import { taskDetails, taskEvents, sessionTasks } from './task-view';
import { createSessionDraft } from '../session/create-session-draft';
import { createChatConfigurationView } from '../configuration/chat-configuration';
import { taskAttachment } from './task-attachment';
import {createSessionBlackboardPort} from '../session/blackboard';
import {openView} from './open-view';
import {managementSessionViews} from './management-session-view';
import {managedAgentConfiguration, managedAgentFiles} from './managed-agent-access';
import {readSessionExecution} from './session-execution-view';
import {authorizeManagementManifestRead, authorizeManagementSessionRead, protectManagementLifecycle, protectManagementRepository} from '../superadmin/session-access';
import type { ApplicationClient, ApplicationBackend, LocalApplicationServices, LocalBackendOptions, RuntimeServiceProject, ToolboxView } from '@nestos/app-contracts/services';

export interface ApplicationViewOptions extends LocalBackendOptions { preload?: boolean; configurationReadonly?: boolean; allowsSwarms?: () => boolean; diagnosticProjects?:readonly RuntimeServiceProject[] }
/** Bind construction dependencies once, inside the host rather than across the UI port. */
export function createApplicationClient(services: LocalApplicationServices, options: ApplicationViewOptions = {}): ApplicationClient & { close(): Promise<void> } {
    const scope = new ViewScope(), directory = services.managedAgentVisibility;
    if (directory) services = {...services, agentService: managedAgentConfiguration(services.agentService, directory),
        vfs: managedAgentFiles(services.vfs, directory, scope)};
    if (options.configurationReadonly) services = {...services, agentService: publicConfiguration(services.agentService), llmDriver: publicConfiguration(services.llmDriver)};
    const backend = bindApplicationBackend(services, options, scope);
    const { managedAgentVisibility: _visibility, acquireConversation: _acquireConversation, roomExecution: _roomExecution, roomBackend:_roomBackend, roomChainService: _roomChainService, roomWorkflows: _roomWorkflows, editorSwapStore: _editorSwapStore, diagnostics: _diagnostics, events: _events, serviceControl: _serviceControl, kanbanHarnessDefaults: _kanbanHarnessDefaults, dreamHarnessDefaults: _dreamHarnessDefaults, ...publicServices } = services;
    delete publicServices.sessionLifecycle;
    delete publicServices.archivedNativeDeletion;
    return { services: { ...publicServices, agentService: withConfigurationImport(services.agentService),
        llmDriver: withConfigurationImport(services.llmDriver), flowEngine: { engine: services.flowEngine.engine }, kernel: { kernel: services.kernel.kernel,
            toolCatalog: {...services.kernel.toolCatalog, describeTools: async () => configuredToolCatalog(services.kernel.toolCatalog, await services.agentService.getMCPServers())} } },
        backend, close: () => scope.close() };
}
export function bindApplicationBackend(services: LocalApplicationServices, options: ApplicationViewOptions = {}, scope = new ViewScope()): ApplicationBackend {
    const canReadSession = (id: string) => authorizeManagementSessionRead(services.sessionRepository, services.superadmin, id);
    const canReadManifest = (manifest: Parameters<typeof authorizeManagementManifestRead>[1]) => authorizeManagementManifestRead(services.superadmin, manifest);
    const guardedRepository = protectManagementRepository(services.sessionRepository, services.superadmin);
    const { vfs, agentService, sessionRepository: repository, projects, kernel, commandBus } = services;
    const lifecycle = () => services.sessionLifecycle ?? new SessionLifecycleService({ repository, kernel: kernel.kernel });
    let rooms: Promise<RoomService> | undefined;
    const roomService = () => rooms ??= scope.own(new RoomService(services));
    const textGeneration = scope.own(createTextGeneration(services));
    const prepareChat = async (owned?: ViewScope) => ({
        privilegedCommands: new PrivilegedCommandService(kernel.kernel, agentService,
            {sessions: kernel.sessions, mcpServers: () => agentService.getMCPServers(), prepareSession: services.prepareSession?.bind(services)}),
        sessionSkills: createSessionSkillControls(kernel.kernel, kernel.sessions),
        configuration: options.preload ? await ownChatConfiguration(owned) : undefined,
    });
    const ownChatConfiguration = async (owned?: ViewScope) => {
        const configuration = await createChatConfigurationView(agentService, listener => agentProjectScopes(vfs, projects).subscribe(listener));
        return owned ? owned.own(configuration) : configuration;
    };
    const listProjectRooms = projects && vfs
        ? async (project: import('@nestos/app-contracts/services').ProjectFolder) =>
            options.allowsSwarms?.() === false ? [] :
                services.roomBackend?.listRooms?.(project.project.id) ?? roomSummaries(new RoomStore(await vfs.openFileSystem('/')), kernel.kernel, project.project.id)
        : undefined;
    const createWorkbench = (request: Parameters<NonNullable<ApplicationBackend['openWorkbench']>>[0]) =>
        new ResourceWorkbench(services, () => prepareChat()).initialize(backend, request);
    const openWorkbench: NonNullable<ApplicationBackend['openWorkbench']> = async request => scope.own(await createWorkbench(request));
    const managementViews = managementSessionViews(services, view => scope.own(view),
        () => ({sessionSkills: createSessionSkillControls(kernel.kernel, kernel.sessions)}));
    let opening = false;
    const backend: ApplicationBackend = {
        swarmsAvailable: options.allowsSwarms?.(),
        ...services.kanbanHarnessDefaults,
        ...services.dreamHarnessDefaults,
        events: services.events,
        blackboard: createSessionBlackboardPort({kernel: kernel.kernel, repository: guardedRepository, superadmin: services.superadmin}),
        projectFileReadingPositions: projectFileReadingPositions(vfs),
        superadmin: services.superadmin,
        diagnostics: services.diagnostics,
        projectDiagnosticAccess: options.configurationReadonly?undefined:projectDiagnosticAccess(services,options.diagnosticProjects),
        flowInstallations: services.flowInstallations,
        assistantOverview: () => assistantOverview(services),
        readRecentProjectSessions: (ids, request) => readRecentProjectSessions(services, ids, request),
        ...(listProjectRooms && {readWorkbenchTags: query => readWorkbenchTags(services,
            protectManagementRepository(repository, services.superadmin, 'all'), query, listProjectRooms)}),
        readSessionMonitor: interests => readSessionMonitor(services, interests),
        sessionResponse: (id, query) => sessionResponse(repository, id, query, canReadManifest),
        reportClientDiagnostic: async diagnostic => {
            reportClientDiagnostic(diagnostic);
            services.diagnostics?.record?.({module: 'application', operation: diagnostic.operation, operationId: diagnostic.operationId,
                stage: diagnostic.stage, result: diagnostic.result === 'failure' ? 'failure' : 'started', level: 'warn', code: diagnostic.code,
                sessionId: diagnostic.sessionId, requestId: diagnostic.requestId, durationMs: diagnostic.durationMs});
        },
        editorSwaps: services.editorSwapStore ? {openEditorSwap: async request => {
            const node = await request.files.driver.getNode(request.path);
            if (!node || node.type !== 'file') throw new FSError('ENOENT', 'Swap source file is unavailable');
            return scope.own(services.editorSwapStore!.open({namespaceId: request.files.viewId, path: request.path}));
        }} : undefined,
        documentChatFile: request => scope.own(new DocumentChatFileView(services, request)),
        documentChatBacklinks: (sessionId, branch) => documentChatBacklinks(services, sessionId, branch),
        openView: async request => {
            if (opening) throw new FSError('EBUSY', 'A view is already opening');
            opening = true;
            try { return await scope.own(await openView(services, backend, request, createWorkbench)); }
            finally { opening = false; }
        },
        prepareSessionBranch: request => prepareSessionBranch(services, request),
        submitSession: request => submitSession(services, request),
        createSessionDraft: request => createSessionDraft(projects, repository, request),
        calendarView: () => openCalendarView(vfs, services.toolPackages?.connections).then(view => scope.own(view)),
        mailView: () => mailView(vfs).then(view => scope.own(view)),
        navigationView: options => navigationView(vfs, options),
        warmNavigation: roots => warmNavigation(vfs, roots),
        openWorkbench,
        openConversationWorkbench: openWorkbench,
        workbenchView: async settings => {
            const owned = new ViewScope();
            try {
                const management = settings?.managementProject ? services.superadmin : undefined;
                const scopeProject = await management?.workbenchProject?.();
                if (settings?.managementProject && !scopeProject) throw new FSError('EACCES', 'Management project unavailable');
                const repository = management ? protectManagementRepository(services.sessionRepository, management, true) : protectManagementRepository(services.sessionRepository, services.superadmin, 'all');
                const view = await prepareWorkbenchView({ ...settings, repository, scopeProject,
                    lifecycle: protectManagementLifecycle(lifecycle(), repository, services.superadmin, event => services.diagnostics?.record?.({module: 'application', ...event})),
                    files: services.sessionFiles, kernel: kernel.kernel, projects, listProjectRooms,
                    recordProjectFileChange: services.recordProjectFileChange, archivedNativeDeletion: services.archivedNativeDeletion },
                    !!options.preload, settings?.initialNavigation !== false,
                    settings?.initialSessionId ? () => prepareInitialSession(services, settings.initialSessionId!, settings.initialSessionScope) : undefined,
                    settings?.chatControls ? () => prepareChat(owned) : undefined);
                const browser = await owned.own(view.browser);
                const initialSession = view.initialSession && (settings?.initialSessionScope === 'superadmin'
                    ? await managementViews.wrap(view.initialSession, resource => owned.own(resource)) : await owned.own(view.initialSession));
                const connections = projects?.remoteMounts ? await owned.own(observeConnections(projects.remoteMounts)) : undefined;
                await scope.own({dispose: () => owned.close()});
                return {...view, browser, initialSession, connections, scopeProject};
            } catch (error) {
                try {await owned.close();} catch (cleanup) {throw new AggregateError([error, cleanup], 'Workbench preparation cleanup failed');}
                throw error;
            }
        },
        openManagementSession: request => managementViews.open(request),
        readSessionExecution: async id => {await canReadSession(id); return readSessionExecution(kernel.kernel, id);},
        openSessionView: async id => scope.own(await openSessionView(services, id)),
        openProjectDraft: path => openProjectDraft(projects, path),
        readAgentProjectScopes: ids => agentProjectScopes(vfs, projects).read(ids),
        saveAgentProjectScope: (id, value) => {
            if (options.configurationReadonly) throw new FSError('EACCES', 'Configuration is read-only');
            return agentProjectScopes(vfs, projects).save(id, value);
        },
        ...(projects && vfs ? {
            ...(options.allowsSwarms?.() !== false && {
                listRooms: async (id: string) => (await roomService()).listRooms(id),
                roomTargets: async (id: string) => (await roomService()).roomTargets(id),
                roomMentions: async (request: Parameters<NonNullable<ApplicationBackend['roomMentions']>>[0]) => (await roomService()).roomMentions(request),
                previewRoomReferences: async (request: Parameters<NonNullable<ApplicationBackend['previewRoomReferences']>>[0]) => (await roomService()).previewRoomReferences(request),
                readRoom: async (request: import('@nestos/app-contracts/services').RoomScope) => (await roomService()).readRoom(request),
                changeRoom: async (request: import('@nestos/app-contracts/services').RoomChange) => (await roomService()).changeRoom(request),
                ...services.roomBackend,
                roomWorkflows: services.roomWorkflows,
                ...(services.roomChainService && {roomChains: services.roomChainService.read.bind(services.roomChainService),
                    changeRoomChain: services.roomChainService.change.bind(services.roomChainService)}),
            }),
            readProjectTags: async (projectIds?: string[]) => {
                const allowed = (await projects.list()).map(item => item.project.id);
                const allowedSet = new Set(allowed);
                const targets = projectIds?.length ? projectIds.filter(id => allowedSet.has(id)) : allowed;
                const store = new SeqProjectTagStore(await vfs.openFileSystem('/'));
                return store.readMany(targets);
            },
            mutateProjectTags: async (mutation: import('@nestos/app-contracts/services').ProjectTagsMutation) => {
                const allowed = (await projects.list()).some(item => item.project.id === mutation.projectId);
                if (!allowed) throw new FSError('EACCES', 'Project not accessible');
                const store = new SeqProjectTagStore(await vfs.openFileSystem('/'));
                return store.mutate(mutation);
            },
        } : {}),
        listGameSaves: request => listGameSaves(projects, request),
        readGameSave: request => readGameSave(projects, request),
        writeGameSave: request => writeGameSave(projects, request),
        readUiDocuments: names => readUiDocuments(vfs, names),
        writeUiDocuments: documents => writeUiDocuments(vfs, documents),
        discussionGroups: request => discussionGroups(vfs, request),
        changeDiscussionGroup: request => changeDiscussionGroup(vfs, request),
        listPinnedWindows: () => listPinnedWindows(vfs),
        setPinnedWindow: change => setPinnedWindow(vfs, change),
        settings: sources => settingsService(services, sources, options, scope),
        studyPromptPresets: async () => structuredClone(studyPrompts),
        listTextModels: options => listTextModels(agentService, options),
        generateText: async request => (await textGeneration).generateText(request),
        cancelTextGeneration: async id => (await textGeneration).cancelTextGeneration(id),
        ocr: async () => new OcrService(await vfs.openFileSystem('/etc'), agentService, kernel.llmService, options.configurationReadonly),
        initialFiles: async () => {
            const [notes, system] = await Promise.all([vfs.openFileSystem('/home/admin/notes'), vfs.openFileSystem('/')]);
            const examples = services.kanban ? new KanbanExamples(await openPersonalKanbanStore(system), services.kanban) : undefined;
            return new NestosInitialFiles(commandBus, notes, services.flowInstallations,
                swarmRecovery(vfs, notes, kanbanConfigurationResources(system, examples)));
        },
        projectSessions: async () => projects?.sessions ?? new ProjectSessions(repository),
        skillsFiles: () => scope.own(new SkillsEngine(agentService)),
        toolboxView: () => toolboxView(services, scope),
        archiveExporter: async () => new WorkbenchArchiveExporter(projects, repository),
        archiveImporter: async () => new WorkbenchArchiveImporter(projects, await lifecycle(), repository),
        exportSession: id => exportSessionBundle(repository, id, canReadManifest),
        exportRemoteSession: (...args) => exportRemoteSession(projects, ...args),
        openSystemPath: async (projectId, path, operationId) => {
            const opening = await projects.openSystemPath(projectId, path, operationId);
            return {...opening, workspace:await scope.own(opening.workspace)};
        },
        resolveFavorite: (folder, id) => resolveProjectFavorite(projects, repository, folder, id),
        manageRemoteSession: (folder, profile, session, command, options) =>
            manageRemoteSession(projects, folder, profile, session, command, options, services.sessionArchiveFiles),
        manageRemoteSessions: (items, kind, operationId, options) =>
            manageRemoteSessions(projects, items, kind, operationId, options, services.sessionArchiveFiles),
        requestArchivedNativeDeletion: services.archivedNativeDeletion?.request.bind(services.archivedNativeDeletion),
        unmountProject: id => unmountRemoteProject(projects, lifecycle(), id),
        conversationBranches: (folder, profile, session, settings) => conversationFamily(services, folder, profile, session, settings),
        taskDetails: async (session, task) => {await canReadSession(session); return taskDetails(kernel.kernel, session, task);},
        taskAttachment: (session, key) => taskAttachment({...services, sessionRepository: guardedRepository}, session, key),
        sessionTasks: async (session, settings) => {await canReadSession(session); return sessionTasks(kernel.kernel, session, settings);},
        taskEvents: async (session, task, settings) => {await canReadSession(session); return taskEvents(kernel.kernel, session, task, settings);},
    };
    return backend;
}
async function prepareInitialSession(services: LocalApplicationServices, id: string, scope?: 'superadmin') {
    try { return await openSessionView(services, id, scope); }
    catch (error) {
        if (isMissingSession(error) || scope === 'superadmin' && (error as {code?: string})?.code === 'EACCES') return undefined;
        throw error;
    }
}
function isMissingSession(error: unknown): boolean {
    const visited = new Set<unknown>();
    while (error instanceof Error && !visited.has(error)) {
        if (error instanceof FSError && error.code === 'ENOENT') return true;
        visited.add(error); error = error.cause;
    }
    return false;
}
async function toolboxView(services: LocalApplicationServices, scope: ViewScope): Promise<ToolboxView> {
    const { agentService, kernel, vfs, projects } = services;
    const inventory = new ToolboxInventory(() => agentService.getMCPServers(), kernel.toolCatalog, agentService,
        () => agentService.listSystemPrompts(), () => listRemoteHarnessAgents(projects?.remoteMounts), async () => ({total: 0, offline: 0, degraded: 0, unknown: 0}),
        () => projects?.remoteMounts?.connections().map(node => ({
            id: node.id, name: node.name, endpoint: node.endpoint,
            status: projects.remoteMounts!.connectionStatus(node.id),
            enabled: node.enabled !== false,
            principal: node.authorization?.principalId ?? node.username,
            serverId: node.serverId,
        })) ?? []);
    const resources = new ViewScope(); await resources.own(inventory);
    try {
        await inventory.init();
        const agents = await resources.own(createFileSystemView({ viewId: 'toolbox:agents', mounts: [
            { mountId: 'local', at: '/', fs: await vfs.openFileSystem('/home/admin/agents'), access: 'rw' },
            { mountId: 'remote', at: '/@remote', fs: inventory.remoteAgentSource, access: 'ro' }] }));
        const skills = await resources.own(new SkillsEngine(agentService));
        const toolbox = new ToolboxResources({ ...inventory.sources, agents, skills, flows: services.flowEngine.engine },
            agentService, services.commandBus, await vfs.openFileSystem('/etc'), inventory, createNestosFlowDrawers(), createNestosProviderTemplates(), {toolPackages: services.toolPackages, flowInstallations: services.flowInstallations},
            listener => {
                const remote = projects?.remoteMounts?.onChange(listener), policy = agentProjectScopes(vfs, projects).subscribe(listener);
                return () => {remote?.(); policy();};
            },
            (id, projectId) => agentProjectScopes(vfs, projects).save(id, {kind: 'selected', projectIds: [projectId]}));
        const files = await resources.own(createToolboxFiles(toolbox.sources));
        const initial = await toolbox.navigation(false);
        return scope.own({ inventory, resources: toolbox, files, initial, dispose: () => resources.close() });
    } catch (error) { await resources.close(); throw error; }
}
async function conversationFamily(services: LocalApplicationServices, folder: string, profile: string, session: string,
    options?: import('@nestos/vfs-core').OperationOptions) {
    const project = await services.projects.forFolder(folder), remote = services.projects.remoteMounts;
    if (!project || !remote) throw new FSError('ENOENT', 'Native project unavailable');
    const client = await remote.projectHarness(project.project.id, options ?? {});
    try {
        if (!client.inspect) throw new FSError('ECAPABILITY', 'Native inspection unavailable');
        const current = (await client.inspect(profile, session, options)).session;
        return await conversationBranches(client, profile, current, options ?? {});
    } finally { await client.close(); }
}

async function settingsService(services: LocalApplicationServices, sources: readonly import('@nestos/app-contracts/settings').SettingsWorkspaceSource[], options: ApplicationViewOptions, scope: ViewScope) {
    const service = new SettingsService(services.vfs, undefined, sources, options.snapshots?.(services.vfs));
    try { await service.init(); return await scope.own(service); }
    catch (error) { await service.dispose(); throw error; }
}

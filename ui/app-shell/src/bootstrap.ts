import {remoteSessionPath, workbenchHash, workbenchHarnessTarget, workbenchSessionProject} from '@nestos/app-contracts/routing';
import {ClientWorkbenchState} from './persistence/client-workbench-state';
import {LOOP_BOARD_PATH} from '@nestos/kanban-ui';
import {renderEntertainmentNavigation} from '@nestos/entertainment-ui';
import {openTaskDiscussion} from './kanban/task-discussion';
import {KanbanWindowWorkbench} from './kanban/windows';
import {folderBrowserPath, parseSessionRoute, resolveBrowserTarget} from '@nestos/app-contracts';
import {mountContentTitleBar} from './workbench/content-titlebar';
import {lazyScannerPackages} from './digital-twin/lazy-packages';
import {ACTION_ICONS, randomUUID} from '@nestos/common';
import {studyDraftStore} from './persistence/study-draft-store';
import {showFlowDependencies} from './configuration/flow-dependencies-dialog';
import {ShellApplicationEvents, workspaceConsumesEvent} from './lifecycle/application-events';
import {studySources} from './browser/study-sources';
import {studyGeneration} from './browser/study-generation';
import {loadStudyPrompts} from './browser/study-prompts';
import {beginNavigationTiming, type NavigationStage} from './navigation/navigation-timing';
import {withAssistantShortcut} from './navigation/assistant-actions';
import {installAssistantMenu} from './navigation/assistant-menu';
import {createEditorSwapFactory} from './browser/editor-swap';
import { WorkbenchWindows } from './workbench/windows';
import {WindowMaximizationState} from './workbench/window-maximization';
import {getFileRecoveryOwner} from './persistence/file-recovery-store';
import {mountApplicationNavigation, revealWorkspaceNavigation} from './navigation/window-navigation';
import {t as translate} from '@nestos/common';
import {rememberPagePresentation, writePageHistory, type PagePresentation} from './navigation/page-history';
import { FlowCommand } from '@nestos/llm-flow/contracts';
import {withInitialDirectory} from './browser/initial-directory';
import {OpenedViewProjection} from './lifecycle/opened-view';
import {overlay} from './lifecycle/view-sources';
import {openInitialView} from './lifecycle/initial-view';
import { ExecutorUsage } from './persistence/executor-usage';
import { APPLICATION_UI_DOCUMENTS, INITIAL_CHAT_DOCUMENTS, UI_LOCALE_DOCUMENT } from './persistence/documents';
import { observeNavigationVisibility } from './navigation/navigation-visibility';
import { cleanupGroup, type Cleanup } from './lifecycle/cleanup-group';
import { lazyResource } from './lifecycle/lazy-resource';
import { installStartPage, START_PAGE_ID, START_PAGE_SLUG } from './navigation/start-page';
import { workspaceStatus } from './navigation/workspace-status';
import {applyInterfaceLanguage, saveInterfaceLanguage} from './configuration/interface-language';
import { createSettingsAccess } from './configuration/settings-access';
import { twinSourceMenu } from './digital-twin/source-menu';
import { DEFAULT_HARNESS_TOOL_IDS } from '@nestos/app-contracts';
import { FSError } from '@nestos/vfs-core';
import { createFileChatHandler } from './projects/file-chat';
import { createOcrControls } from './configuration/ocr-controls';
import { ConfigurationDeletionDialog } from './configuration/delete-dialog';
import {createPageWindows} from './workspaces/page-windows';
import {unavailableConversationCleanup} from './kanban/unavailable-conversation';
import {sessionUrl, kanbanEntityPath, kanbanReferenceLink,projectDecisionsPath} from './kanban/links';
import {sessionInteractionDialog} from './kanban/session-interactions';
import { TOOLBOX_SCOPE, TOOLBOX_PREFERENCES_DOC } from './toolbox/documents';
import { TOOLBOX_KINDS, legacyToolboxRoute, toolboxSettingsRoute } from './toolbox/routes';
import { SESSION_BROWSER_SCOPE } from './persistence/documents';
import { VfsUIPersistence } from './persistence/vfs-ui-state-store';
import { VfsJsonStore } from './persistence/vfs-json-store';
import { setupHitlVfsBridge } from './workspaces/hitl-bridge';
import { createWorkspaceModule, initialWorkspaceResource, restoreWorkspaceResource, type WorkspaceHandle } from './workspaces/module';
import { mountWorkspaceLayout } from './workspaces/layout';
import { workspaceRoot, type WorkspaceController, type WorkspaceCreation } from '@nestos/app-contracts';
import { parseWorkspaceHash, resolveLegacyProjectResource } from './navigation/workspace-route';
import type { VFSNodeUI } from '@nestos/vfs-ui';
import type { EditorFileType as FileTypeDefinition } from './browser/types';
import { connectEditorLifecycle } from './browser/editor-connector';
import {NavigationRequest, NAVIGATION_EVENTS, formatDefaultFileTitle, traceBoot, setBootTraceEnabled} from '@nestos/common';
import { MenuItem } from '@nestos/ui-common-adapter';
import { EditorFactory, MOBILE_NAVIGATION_QUERY } from '@nestos/ui-common-adapter';
import { Workbench } from './core/Workbench';
import { setupMobileWorkspaceView } from './navigation/mobile-workspace-view';
import {entertainmentGames, isGameResource} from './entertainment/games';
import { installMobileViewport } from './navigation/mobile-viewport';
import { installMobileShellState } from './navigation/mobile-shell-state';

import { AppOptions, AppHandle, WorkspaceConfig } from './types';
import {createContentSelectionChat, createDocumentChatFactory} from './browser/document-chat';
import { lazyMdxEditorFactory as baseEditorFactory } from './browser/lazy-mdx';
import { FILE_REGISTRY, EditorTypeKey } from './config/file-registry';
import { themeService, ThemeMode } from './ThemeService';
import {SuperadminNavigation} from './superadmin/navigation';
import {managementSessionId, managementWorkbenchResource, superadminOverviewRequest} from './superadmin/route';
import {ConversationNavigation, confirmHandoff, conversationHandoffResource, reportConversationNavigation} from './navigation/conversation-navigation';

function isNativeConversationRoute(resourceId?: string): boolean {
    if (workbenchHarnessTarget(resourceId)) return true;
    const target = resourceId && resourceTarget(resourceId);
    return !!target && target.kind === 'remote' && !!target.nativeSessionId;
}

function resourceTarget(path: string): ReturnType<typeof resolveBrowserTarget> | undefined {
    try {
        return resolveBrowserTarget(parseSessionRoute(path).path);
    } catch {return undefined;}
}

export async function initApp(options: AppOptions): Promise<AppHandle> {
    let diagnostics = false;
    try { diagnostics = localStorage.getItem('vfs:debug') === '1'; } catch { /* Diagnostics remain opt-in when storage is unavailable. */ }
    setBootTraceEnabled(diagnostics);
    const { defaultSlug, routeAliases = {}, onProgress } = options;
    const t0 = performance.now();
    let t = t0;
    const cleanupFns: Array<() => void | Promise<void>> = [];
    const sourceCleanupFns: Array<() => void | Promise<void>> = [];
    const managerCache = new Map<string, WorkspaceHandle>();
    let recoveringView = false;
    try {
    const logStep = (label: string) => {
        const now = performance.now();
        if (diagnostics) console.debug(`[Boot] ${label}: +${(now - t).toFixed(0)}ms (累计 ${(now - t0).toFixed(0)}ms)`);
        t = now;
        onProgress?.(label);
    };

    // Mutable workspaces list — addWorkspace() appends here at services
    const workspaces: WorkspaceConfig[] = [...options.workspaces];

    const mentionableModules = (): string[] =>
        workspaces.filter(ws => ws.mentionAble === true).map(ws => ws.workspaceName);

    // ── Build route maps from workspace configs ────────────────────────────────

    // slug → elementId
    const routeMap: Record<string, string> = { ...routeAliases };
    // elementId → canonical slug (first mapping wins)
    const reverseRouteMap: Record<string, string> = {};

    const registerWorkspaceRoute = (ws: WorkspaceConfig) => {
        routeMap[ws.slug] = ws.elementId;
        if (!reverseRouteMap[ws.elementId]) reverseRouteMap[ws.elementId] = ws.slug;
    };

    workspaces.forEach(registerWorkspaceRoute);
    const workbench = workspaces.find(workspace => workspace.type === 'chat');
    if (workbench) {routeMap.chat ??= workbench.elementId; routeMap.workbench ??= workbench.elementId;}
    for (const workspace of workspaces) {const root = document.getElementById(workspace.elementId); if (root) root.inert = false;}
    if (options.startPage) { routeMap[START_PAGE_SLUG] = START_PAGE_ID; reverseRouteMap[START_PAGE_ID] = START_PAGE_SLUG; }
    document.querySelectorAll<HTMLElement>('[data-kanban-icon]').forEach(icon => {icon.innerHTML = ACTION_ICONS.kanbanView;});
    document.querySelectorAll<HTMLElement>('[data-calendar-icon]').forEach(icon => {icon.innerHTML = ACTION_ICONS.calendarView;});
    document.querySelectorAll<HTMLElement>('[data-superadmin-icon]').forEach(icon => {icon.innerHTML = ACTION_ICONS.superadminView;});
    const toolboxId = workspaces.find(ws => ws.type === 'toolbox')?.elementId;
    if (toolboxId) for (const slug of TOOLBOX_KINDS) routeMap[slug] = toolboxId;

    const resolvedDefault = defaultSlug ?? (options.startPage ? START_PAGE_SLUG : workspaces[0]?.slug) ?? '';

    if (!options.services || !options.backend) throw new Error('AppOptions.services and AppOptions.backend are required');
    let services = options.services, backend = options.backend;
    const eventSource = options.applicationEventSource ?? backend.events;
    const applicationEvents = eventSource ? new ShellApplicationEvents(overlay(eventSource, {
        onChange: listener => (options.applicationEventSource ?? backend.events ?? eventSource).onChange(listener),
    }), event => {
        for (const [id, manager] of managerCache) {
            const kind = workspaces.find(workspace => workspace.elementId === id)?.type;
            if (workspaceConsumesEvent(kind, event)) manager.invalidateFromEvents?.(event);
        }
    }, () => !document.hidden) : undefined;
    cleanupFns.push(() => applicationEvents?.close());
    const startupRoute = parseWorkspaceHash(location.hash, resolvedDefault);
    const startupWorkspace = workspaces.find(ws => ws.elementId === routeMap[startupRoute.slug]);
    let startupInbox = startupWorkspace?.type === 'mail' ? options.initialRead?.inbox?.value : undefined;
    let startupThread = startupInbox ? options.initialRead?.inboxThread?.value : undefined;
    let startupNotesNavigation = startupWorkspace?.slug === 'notes' ? options.initialNotesNavigation : undefined;
    let startupKanbanCatalog = startupWorkspace?.type === 'kanban' ? options.initialRead?.kanbanCatalog?.value : undefined;
    const initialDocuments = startupWorkspace?.type === 'chat'
        ? INITIAL_CHAT_DOCUMENTS : APPLICATION_UI_DOCUMENTS;
    const prefetchedDocuments = !options.initialRead?.documents?.value && !options.initialView && startupWorkspace?.type !== 'chat' ? new VfsJsonStore(backend) : undefined;
    const eventPreparation = applicationEvents?.prepare(!!options.initialView,options.initialView?.eventBaseline??options.initialRead?.eventBaseline?.value,
        options.initialView?.initialUnreadNotifications ?? options.initialRead?.unreadNotifications?.value);
    prefetchedDocuments?.prefetch(initialDocuments);
    await eventPreparation;
    const opened = options.initialView ?? (startupWorkspace?.type === 'chat' && typeof backend.openView === 'function' ? await openInitialView(backend, initialDocuments, startupRoute.resource) : undefined);
    const projection = opened ? new OpenedViewProjection(opened, services, backend) : undefined;
    if (projection) {
        cleanupFns.push(() => projection.dispose());
        await projection.start(); services = projection.services; backend = projection.backend;
    }
    const conversationNavigation = new ConversationNavigation({
        backend, projects: () => services.projects.list(), commands: services.commandBus,
        projectId: () => {
            const manager = workbench && managerCache.get(workbench.elementId);
            const resource = manager?.getActiveResourceId();
            return resource ? manager?.projectIdForResource?.(resource) : undefined;
        },
        navigate: request => handleNavigationRequest(request, true),
        onAdminVisibility: visible => superadminNav?.setCanView(visible),
    });
    const superadminNav = backend.superadmin && new SuperadminNavigation(document, backend.superadmin,
        visible => conversationNavigation.setAdminVisibility(visible));
    const initialSuperadminVisibility = options.initialRead?.superadminNavigation?.value;
    if (initialSuperadminVisibility !== undefined) superadminNav?.setCanView(initialSuperadminVisibility);
    cleanupFns.push(() => superadminNav?.close());
    let startupSuperadmin = startupWorkspace?.type === 'superadmin' ? opened?.management ?? options.initialRead?.superadmin : undefined;
    let startupManagement = opened?.management && opened.initial && opened.workbench.initialSession
        ? {prepared: opened.workbench.initialSession, data: opened.initial} : undefined;
    cleanupFns.push(installMobileViewport());
    cleanupFns.push(installMobileShellState());
    const { vfs, llmDriver, sessionRepository, flowEngine, sessionFiles,
        kernel, sessionManager, commandBus } = services;
    const agentService = services.agentService;
    // Shared UI preferences live beside the theme in `etc:/ui`.
    const uiDocs = prefetchedDocuments ?? new VfsJsonStore(backend);
    if(options.initialRead?.documents?.value)uiDocs.seed(options.initialRead.documents.value);
    if (opened) uiDocs.seed(opened.documents);
    else if (!prefetchedDocuments&&!options.initialRead?.documents?.value) uiDocs.prefetch(initialDocuments);
    const finishInitialPresentation = options.recovery || opened?.conversationWorkbench?.native ? uiDocs.begin() : undefined;
    if (finishInitialPresentation) cleanupFns.push(finishInitialPresentation);
    const executorUsage = new ExecutorUsage(uiDocs);
    cleanupFns.push(() => uiDocs.flush());
    const themeReady = themeService.init(uiDocs);
    cleanupFns.push(async () => { await themeReady.catch(() => {}); themeService.destroy(); });
    const uiState = new VfsUIPersistence(uiDocs);
    const windowState = new ClientWorkbenchState(getFileRecoveryOwner(), () => uiDocs.begin());
    cleanupFns.push(() => uiState.flush());
    logStep('初始化界面服务…');
    const preparedDocuments = options.initialRead?.documents?.value ?? opened?.documents;
    const selectedLanguage = preparedDocuments ? preparedDocuments[UI_LOCALE_DOCUMENT] : await uiDocs.read(UI_LOCALE_DOCUMENT);
    await Promise.all([themeReady, applyInterfaceLanguage(selectedLanguage)]);
    renderEntertainmentNavigation(document, {
        title: translate('application.entertainment'),
        icon: ACTION_ICONS.entertainmentView,
    });

    const defaultEditorFactory = createEditorSwapFactory(createDocumentChatFactory(baseEditorFactory, services, backend, options.ui.prepareChatSubmission, request => handleNavigationRequest(request)), backend);
    const chatFromFile = createFileChatHandler(backend, request => handleNavigationRequest(request));
    const ocr = createOcrControls(() => backend.ocr(), agentService, request => handleNavigationRequest(request));
    cleanupFns.push(() => ocr.dispose());
    const deletionDialog = new ConfigurationDeletionDialog(services.configuration, undefined, ocr.deletionImpact);
    const settings = createSettingsAccess(backend, () => workspaces, {
        cells: services.projects.remoteMounts,
        channelSettingsPath: options.channelSettingsPath,
        userPermissions: options.userPermissions,
        saveLanguage: locale => saveInterfaceLanguage(backend, locale),
        modelDefaultsSection: services.kanban?.boardSettings && backend.readKanbanHarnessDefaults && backend.saveKanbanHarnessDefaults ? async container =>
            (await import('./kanban/model-defaults-section')).mountKanbanHarnessSettings(container, services.kanban!, {
                readKanbanHarnessDefaults: () => backend.readKanbanHarnessDefaults!(),
                readKanbanHarnessModels: backend.readKanbanHarnessModels?.bind(backend),
                saveKanbanHarnessDefaults: request => backend.saveKanbanHarnessDefaults!(request),
            }) : undefined,
        dreamDefaultsSection: backend.readDreamHarnessDefaults && backend.saveDreamHarnessDefaults ? async container =>
            (await import('./dream/model-defaults-section')).mountDreamHarnessSettings(container, {
                readDreamHarnessDefaults: () => backend.readDreamHarnessDefaults!(),
                readDreamHarnessModels: backend.readDreamHarnessModels?.bind(backend),
                saveDreamHarnessDefaults: request => backend.saveDreamHarnessDefaults!(request),
            }) : undefined,
        ocr,
        agentService, connectionService: llmDriver, llmUiEditors: options.ui.llmUiEditors,
        excludedPages: [
            ...(toolboxId ? ['cells', 'providers', 'connections', 'mcp-servers', 'system-prompts'] : []),
            ...(options.channelSettingsPath ? [] : ['channel']),
            ...(options.userPermissions ? [] : ['user-permissions']),
        ],
        connectBrowser: (browser, fs, container, factory) => connectEditorLifecycle(browser, fs, container, factory, { readOnly: true }),
        restoreFlows: options.ui.restoreFlowLibrary ? () => options.ui.restoreFlowLibrary!(commandBus) : undefined,
        requestDelete: targets => deletionDialog.request(targets),
    });
    cleanupFns.push(() => settings.close());
    const createChatFactory = (controls?: import('@nestos/app-contracts/services').WorkbenchChatControls, inAdmin = false): EditorFactory => {
        const factory = options.ui.createChatEditor(agentService, {
            defaultHarnessToolIds: DEFAULT_HARNESS_TOOL_IDS, sessionManager, sessionRepository, ocr, commandBus,
            kernel: kernel.kernel, readSessionExecution: backend.readSessionExecution?.bind(backend), readTaskAttachment: backend.taskAttachment?.bind(backend), ...controls,
        });
        const withMarkdown = createEditorSwapFactory(createDocumentChatFactory(factory, services, backend, options.ui.prepareChatSubmission, request => handleNavigationRequest(request)), backend);
        return async (container, config) => {
            if (!('conversation' in config) || !config.conversation) {
                await Promise.all([options.prepareCatalogs?.(), executorUsage.load()]);
            }
            return withMarkdown(container, {...config, executorUsage, composerNavigation: conversationNavigation.composer,
                mountMoreMenu: root => {
                    const release = config.mountMoreMenu?.(root);
                    const remove = conversationNavigation.mountPicker(root);
                    return () => {release?.(); remove();};
                },
                mountConversationActions: inAdmin ? undefined : root => conversationNavigation.mountReturn(root),
            });
        };
    };
    const agentFactory = options.ui.createAgentEditor(agentService, { defaultToolIds: DEFAULT_HARNESS_TOOL_IDS,
        listFlows: () => commandBus.execute<import('@nestos/llm-flow/contracts').FlowDraft[]>(FlowCommand.DraftList),
        listFlowRevisions: id => commandBus.execute<import('@nestos/llm-flow/contracts').FlowRevision[]>(FlowCommand.RevisionList, {id}),
        getFlowRevision: (id, revision) => commandBus.execute<import('@nestos/llm-flow/contracts').FlowRevision | null>(FlowCommand.RevisionGet, {id, revision}),
        listConnections: () => agentService.getConnections(),
        openFlow: id => handleNavigationRequest({target: 'toolbox', resourceId: '/flows/' + id + '.flow'}),
    });

    // The backend owns the skill filesystem and its service subscriptions.
    const skillsFiles = lazyResource(() => backend.skillsFiles(), () => {});
    cleanupFns.push(() => skillsFiles.close());
    const skillsFactory = options.ui.createSkillEditor(agentService);

    // Workflows workspace: standalone design surface over the flows VFS module.
    const flowsFactory = options.ui.createFlowEditor({
        inspectDependencies: backend.flowInstallations ? (id, signal) => showFlowDependencies(backend.flowInstallations!, id, signal,
            () => handleNavigationRequest({target: 'toolbox', resourceId: '/tools'})) : undefined,
        sessionRepository,
        commands: commandBus,
        listConnections: async () => {
            const available = await agentService.getConnections();
            return available.map(connection => ({ id: connection.id, name: connection.name }));
        },
        listAgents: async () => (await agentService.getAgents()).map(agent => ({ id: agent.id, name: agent.name, description: agent.description })),
        listSystemPrompts: async () => (await agentService.listSystemPrompts()).map(prompt => ({ id: prompt.id, name: prompt.name, description: prompt.description })),
        listTools: async () => kernel.toolCatalog.describeTools ? kernel.toolCatalog.describeTools() : kernel.toolCatalog.getToolDefinitions().map(definition => {
            const id = definition.function?.name ?? definition.name ?? '';
            const rawDescription = definition.function?.description ?? definition.description;
            const description = typeof rawDescription === 'string' ? rawDescription : undefined;
            const parameters = definition.function?.parameters ?? definition.parameters;
            return { id, name: id, ...(description ? { description } : {}),
                ...(parameters && typeof parameters === 'object' ? {parameters: parameters as Record<string, unknown>} : {}) };
        }).filter(tool => Boolean(tool.id)),
        listSkills: async () => (await agentService.getSkills()).map(skill => ({ id: skill.id, name: skill.name, description: skill.description })),
    });

    // ── 4. Workspace strategies ────────────────────────────────────────────────

    const factories: Record<string, EditorFactory> = {
        standard: defaultEditorFactory, agent: defaultEditorFactory,
        settings: settings.factory,  skills: skillsFactory, flows: flowsFactory,
    };
    const workspaceFiles = new Map<string, import('@nestos/vfs-core').FileSystemContext>();
    const filesForWorkspace = async (workspace: WorkspaceConfig): Promise<import('@nestos/vfs-core').FileSystemContext> => {
        const cached = workspaceFiles.get(workspace.elementId);
        if (cached) return cached;
        const fs = workspace.files?.fs ?? (workspace.type === 'settings' ? settings.files()
            : workspace.type === 'skills' ? await skillsFiles.get()
            : workspace.type === 'flows' ? flowEngine.engine
            : ['twin', 'kanban'].includes(workspace.type ?? '') ? await vfs.openFileSystem('/home/admin')
            : workspace.type === 'toolbox' ? await vfs.openFileSystem(workspaceRoot('agents'))
            : await vfs.openFileSystem(workspaceRoot(workspace.workspaceName)));
        const files = workspace.files ?? { fs, cwd: '/' };
        workspaceFiles.set(workspace.elementId, files);
        return files;
    };

    const editorFactoryMap: Record<EditorTypeKey, EditorFactory | undefined> = {
        standard: defaultEditorFactory,
        agent:    agentFactory as EditorFactory,
        flow:     flowsFactory,
    };

    // ── 5. File type resolver ──────────────────────────────────────────────────

    // contentParser for .agent files — embeds connectionId in searchableText
    // so all agents (even unopened) are searchable by connection/provider ID.
    const agentFileParser = (content: string) => {
        try {
            const def = JSON.parse(content);
            const parts = [def.name, def.description, def.config?.connectionId].filter(Boolean);
            return { summary: '', searchableText: parts.join(' '), headings: [] };
        } catch {
            return { summary: '', searchableText: '', headings: [] };
        }
    };

    // searchFilter for agent workspace — extends default corpus with ai_connectionLabel
    // so searching by human-readable provider/connection name works for opened agents.
    const agentSearchFilter = (item: VFSNodeUI, tokens: string[]) => {
        const connectionLabel = item.metadata.custom.ai_connectionLabel;
        const corpus = [
            item.metadata?.title ?? '',
            item.content?.summary ?? '',
            item.content?.searchableText ?? '',
            typeof connectionLabel === 'string' ? connectionLabel : '',
        ].join(' ').toLowerCase();
        return tokens.every(t => corpus.includes(t));
    };

    const fileRegistry = { ...FILE_REGISTRY, ...Object.fromEntries((options.fileTypes ?? []).map(type => [type.id, type])) };
    const getFileTypeDef = (typeId: string): FileTypeDefinition | null => {
        const def = fileRegistry[typeId];
        if (!def) { console.warn(`[app-shell] Unknown file type: ${typeId}`); return null; }
        const factory = def.editorType !== 'standard' ? editorFactoryMap[def.editorType] : undefined;
        const parser  = def.id === 'agent' ? agentFileParser
                      : undefined;
        return {
            extensions:           [def.extension.toLowerCase()],
            contentFormat:        def.contentFormat,
            icon:                 def.icon,
            editorFactory:        factory,
            contentParser:        parser,
            duplicateTransformer: def.duplicateTransformer,
        };
    };

    // ── 6. Manager cache + workspace loader ────────────────────────────────────

    const navigationObservers = new Map<WorkspaceController, () => void>();
    let visibleWorkspaceId: string | undefined;
    const windows = new WorkbenchWindows(mountApplicationNavigation, backend.listPinnedWindows && backend.setPinnedWindow ? {
        list: () => backend.listPinnedWindows!(),
        set: change => backend.setPinnedWindow!(change),
        navigate: async window => {
            const workspace = workspaces.find(candidate => candidate.elementId === window.workspace);
            if (!workspace) throw new Error(translate('workbench.pinnedWorkspaceUnavailable'));
            await handleNavigationRequest({target: workspace.slug, resourceId: window.resource}, true);
        },
    } : undefined);
    windows.query = options.recovery?.openedQuery ?? '';
    const windowMaximization = new WindowMaximizationState(getFileRecoveryOwner(), options.recovery?.maximizedWindow);
    let navigationRevision = 0, closed = false;
    // Deduplicate concurrent loads: if the same workspace is loading, reuse the promise.
    const pendingLoads = new Map<string, Promise<WorkspaceHandle | undefined>>();

    const doLoadWorkspace = async (
        wsConfig: WorkspaceConfig,
        own: (cleanup: Cleanup) => void,
        initialResource?: string,
        openingTrace?: import('@nestos/app-contracts').ConversationOpenTrace,
    ): Promise<WorkspaceHandle | undefined> => {
        const { elementId } = wsConfig;
        const windowBinding = {registry: windows, id: elementId, isActive: () => visibleWorkspaceId === elementId, maximization: windowMaximization,
            recoveryResource: () => navigationRevision === 1 && initialPresentation?.mobileView !== 'list' ? initialResource : undefined,
            navigate: (id: string) => handleNavigationRequest({target: wsConfig.slug, resourceId: id}),
            showNavigation: () => showWorkspaceNavigation(elementId)};

        const container = document.getElementById(elementId);
        if (!container) {
            console.warn(`[Shell] doLoadWorkspace: container #${elementId} not found in DOM`);
            return undefined;
        }

        const {layout: layoutEl, sidebar: sidebarEl, editor: editorEl} = mountWorkspaceLayout(container, !!initialResource);
        if (visibleWorkspaceId === elementId) options.onWorkspaceMounted?.({ editor: editorEl });
        const hasDetail = wsConfig.type === 'mail' || wsConfig.type === 'kanban' || wsConfig.type === 'superadmin' ? () => {
            const resource = managerCache.get(elementId)?.getActiveResourceId();
            return !!resource && resource !== '/';
        } : undefined;
        own(setupMobileWorkspaceView(layoutEl, sidebarEl, editorEl, !!initialResource, hasDetail));

        const strategyType = wsConfig.type ?? 'standard';
        const factory = factories[strategyType] ?? defaultEditorFactory;

        if (strategyType === 'mail') {
            const {createMailModule, mailStartupClient} = await import('./mail');
            const inbox = startupInbox, thread = startupThread; startupInbox = undefined; startupThread = undefined;
            const module = createMailModule({client: inbox ? mailStartupClient(() => backend.mailView(), inbox, thread) : await backend.mailView(),
                mountTitleBar: (container, parts) => mountContentTitleBar(container, parts, () => () => {}).destroy,
                onContentSelection: options.ui.prepareChatSubmission ? createContentSelectionChat(services, backend, options.ui.prepareChatSubmission, handleNavigationRequest) : undefined,
                sidebar: sidebarEl, editor: editorEl, selected: path => selectionHistory(elementId, path, 'push'),
                scanners: () => handleNavigationRequest({target: 'twin', resourceId: '/sources'})});
            own(module.dispose); await module.workbench.start(); managerCache.set(elementId, module.workbench);
            if (visibleWorkspaceId !== elementId || document.hidden) module.workbench.setVisible?.(false);
            else options.onWorkspaceReady?.({editor: editorEl});
            return module.workbench;
        }

        if (strategyType === 'calendar') {
            const {CalendarWorkbench} = await import('./calendar');
            const toolbox = await backend.toolboxView(); own(() => toolbox.dispose());
            const files = await vfs.openFileSystem(workspaceRoot(wsConfig.workspaceName));
            const module = createPageWindows({sidebar: sidebarEl, editor: editorEl, title: translate('calendar.title'), windows: windowBinding, initialResource,
                titleFor: path => `${translate('calendar.title')}${path.split('/')[1] ? ' · ' + path.split('/')[1] : ''}`,
                selected: path => selectionHistory(elementId, path, 'push'), create: host => new CalendarWorkbench({...host, files, showNavigationTitle: false,
                sourceNames: async () => Object.fromEntries((await toolbox.resources.toolPackages?.connections?.snapshot())?.connections.map(connection => [connection.id, connection.name]) ?? []),
                scanners: () => handleNavigationRequest({target: 'twin', resourceId: '/sources'})})});
            own(module.dispose); await module.workbench.start(); managerCache.set(elementId, module.workbench);
            if (visibleWorkspaceId !== elementId || document.hidden) module.workbench.setVisible?.(false);
            else options.onWorkspaceReady?.({editor: editorEl});
            return module.workbench;
        }

        if (strategyType === 'kanban') {
            const initial=options.initialRead;
            const initialCatalog = startupKanbanCatalog;
            startupKanbanCatalog = undefined;
            const {createKanbanWorkspace} = await import('./kanban');
            const module = createKanbanWorkspace({initialCatalog,initialDecision:initial?.request.decision?{...initial.request.decision,...initial.decision}:undefined,
                initialTask:initial?.request.task&&initial.task?{...initial.request.task,...initial.task}:undefined,service: services.kanban,
                sidebar: sidebarEl, editor: editorEl,
                windows: windowBinding, initialResource, sessionUrl, referenceLink: kanbanReferenceLink(services.projects),
                openVerificationSession: async (title,inputText) => {
                    const local=(await services.projects.list()).find(project=>project.protected);
                    if(!local)throw Object.assign(new Error('Local project unavailable'),{code:'VERIFICATION_LOCAL_PROJECT_UNAVAILABLE'});
                    await handleNavigationRequest({target:'chat',action:'create',create:{title,parentPath:folderBrowserPath(local.path)},state:{inputText}},true);
                },
                openTaskDiscussion: async (boardId,item,inputText) => {
                    const id=await openTaskDiscussion(services,backend,boardId,item,inputText);
                    await handleNavigationRequest({target:'chat',resourceId:id,options:{newTab:true}});
                },
                openSessionInteraction:sessionInteractionDialog(services.projects,id=>handleNavigationRequest({target:'chat',resourceId:id,options:{newTab:true}})),
                selected: path => selectionHistory(elementId, path, 'push'),
                openSession: id => handleNavigationRequest({target: 'chat', resourceId: id, options: {newTab: true}},false,'kanban-link')});
            own(module.dispose); await module.workbench.start(); managerCache.set(elementId, module.workbench);
            if (visibleWorkspaceId !== elementId || document.hidden) await module.workbench.setVisible?.(false);
            else options.onWorkspaceReady?.({editor: editorEl});
            return module.workbench;
        }

        if (strategyType === 'superadmin' && (!backend.superadmin?.workbenchProject || startupSuperadmin?.value?.capabilities.canView === false)) {
            const { SuperadminWorkspace } = await import('./superadmin/SuperadminWorkspace');
            const workspace = new SuperadminWorkspace({
                sidebar: sidebarEl,
                editor: editorEl,
                windows: windowBinding,
                superadmin: backend.superadmin,
                backend,
                createChatEditor: createChatFactory(undefined, true),
                observe: superadminNav?.observe.bind(superadminNav),
                setCanView: superadminNav?.setCanView.bind(superadminNav),
                selected: path => {
                    conversationNavigation.rememberAdminSession(path);
                    selectionHistory(elementId, path, 'push');
                },
                missingSession: sessionId => {
                    const route = parseWorkspaceHash(location.hash, resolvedDefault);
                    if (!closed && visibleWorkspaceId === elementId && route.slug === 'superadmin'
                        && (routingRevision === undefined || route.resource === sessionId || !route.resource)) updateHistory(elementId, null, 'replace', 'list');
                },
                openSessionUrl: (url, signal) => {
                    const resource = conversationHandoffResource(url);
                    if (resource) void conversationNavigation.handoff(resource, signal).catch(reportConversationNavigation);
                },
                startDecision: services.kanban?.startRecordConversation ? async (boardId, signal) => {
                    if (!await confirmHandoff('conversationNavigation.decision', 'conversationNavigation.startDecision')) return;
                    signal.throwIfAborted();
                    await handleNavigationRequest({target: 'kanban', resourceId: `/board/${encodeURIComponent(boardId)}/@decision`}, true);
                    const kanban = managerCache.get(routeMap.kanban);
                    if (!(kanban instanceof KanbanWindowWorkbench)) throw new Error(translate('kanban.errors.DECISION_SESSION_UNAVAILABLE'));
                    await kanban.openDecisionCreation(boardId, false);
                } : undefined,
            });
            own(() => workspace.destroy());
            const requested = options.initialRead?.request.superadmin, expected = superadminOverviewRequest(initialResource);
            const initial = initialResource === startupRoute.resource && opened?.management
                || requested?.tab === expected.tab && requested.sessionId === expected.sessionId ? startupSuperadmin : undefined;
            const prepared = startupManagement;
            startupSuperadmin = undefined;
            startupManagement = undefined;
            if (prepared && prepared.data.sessionId !== initialResource) await prepared.prepared.dispose();
            await workspace.start(initialResource, initial, prepared?.data.sessionId === initialResource ? prepared : undefined);
            managerCache.set(elementId, workspace);
            conversationNavigation.rememberAdminSession(workspace.getActiveResourceId());
            if (visibleWorkspaceId !== elementId || document.hidden) await workspace.setVisible?.(false);
            else options.onWorkspaceReady?.({ editor: editorEl });
            return workspace;
        }

        if (strategyType === 'twin') {
            const {TwinWorkbench} = await import('./digital-twin');
            if (!services.digitalTwin) throw new Error('Digital twin is unavailable in this services');
            const service = services.digitalTwin;
            let pendingToolbox: ReturnType<typeof backend.toolboxView> | undefined;
            const toolbox = () => pendingToolbox ??= backend.toolboxView().then(value => {own(() => value.dispose()); return value;})
                .catch(error => {pendingToolbox = undefined; throw error;});
            const module = createPageWindows({sidebar: sidebarEl, editor: editorEl, title: translate('twin.title'), windows: windowBinding, initialResource, initializeAtResource: true,
                selected: path => selectionHistory(elementId, path, 'push'), create: host => new TwinWorkbench({...host, service, showNavigationTitle: false,
                packages: lazyScannerPackages(async () => (await toolbox()).resources.toolPackages, own),
                projects: async () => (await services.projects.list()).map(project => ({id: project.project.id, name: project.name})),
                connections: async () => (await agentService.getConnections()).filter(connection => connection.enabled)
                    .map(connection => ({ id: connection.id, name: connection.name }))})});
            own(module.dispose); await module.workbench.start(); managerCache.set(elementId, module.workbench);
            if (visibleWorkspaceId !== elementId || document.hidden) await module.workbench.setVisible?.(false);
            else options.onWorkspaceReady?.({ editor: editorEl });
            return module.workbench;
        }

        if (strategyType === 'toolbox') {
            const {createToolboxModule} = await import('./toolbox');
            await executorUsage.load();
            const [storedPreferences, uiPersistence, workbenchState] = await Promise.all([
                uiDocs.read(TOOLBOX_PREFERENCES_DOC), uiState.port(TOOLBOX_SCOPE), windowState.port(TOOLBOX_SCOPE),
            ]);
            const module = await createToolboxModule({ services, backend, ocr, ui: options.ui, sidebar: sidebarEl, editor: editorEl,
                factories: { agents: agentFactory, skills: skillsFactory, flows: flowsFactory },
                uiPersistence, workbenchState, executorUsage, windows: windowBinding,
                agentsInWorkbench: workspaces.some(workspace => workspace.type === 'chat'),
                uiPreferences: { load: () => storedPreferences, save: value => uiDocs.write(TOOLBOX_PREFERENCES_DOC, value) },
                navigate: handleNavigationRequest, onBeforeNavigate: () => {if (visibleWorkspaceId === elementId) rememberCurrentPage();},
                selected: path => selectionHistory(elementId, path, 'push') });
            const toolbox = module.workbench;
            own(module.dispose); await toolbox.start(); managerCache.set(elementId, toolbox);
            // The toolbox renders inside the editor area, so both stages are already painted.
            if (visibleWorkspaceId !== elementId || document.hidden) await toolbox.setVisible?.(false);
            else options.onWorkspaceReady?.({ editor: editorEl });
            return toolbox;
        }

        if (strategyType === 'chat' || strategyType === 'superadmin') {
            const {createProjectModule} = await import('./projects');
            const management = strategyType === 'superadmin' && backend.superadmin ? {
                port: backend.superadmin, ...(startupSuperadmin?.value?.capabilities ?? await backend.superadmin.capabilities()),
                observe: superadminNav?.observe.bind(superadminNav),
                openUrl: (url: string) => {
                    const resource = conversationHandoffResource(url);
                    if (resource) void conversationNavigation.handoff(resource, navigationSignal).catch(reportConversationNavigation);
                },
                startDecision: services.kanban?.startRecordConversation ? async (boardId: string) => {
                    if (!await confirmHandoff('conversationNavigation.decision', 'conversationNavigation.startDecision')) return;
                    navigationSignal.throwIfAborted();
                    await handleNavigationRequest({target: 'kanban', resourceId: `/board/${encodeURIComponent(boardId)}/@decision`}, true);
                    const kanban = managerCache.get(routeMap.kanban);
                    if (!(kanban instanceof KanbanWindowWorkbench)) throw new Error(translate('kanban.errors.DECISION_SESSION_UNAVAILABLE'));
                    await kanban.openDecisionCreation(boardId, false);
                } : undefined,
                startup: opened?.workbench.scopeProject && startupManagement?.data.sessionId === managementSessionId(initialResource)
                    ? {...opened.workbench, initialData: opened.initial} : undefined,
                confirmations: startupManagement?.data.sessionId === managementSessionId(initialResource) ? startupSuperadmin?.value?.pendingConfirmations : undefined,
            } : undefined;
            if (management) {
                superadminNav?.setCanView(management.canView);
                if (!management.startup) await startupManagement?.prepared.dispose();
                startupManagement = undefined; startupSuperadmin = undefined;
                if (initialResource) initialResource = managementWorkbenchResource(initialResource);
            }
            const contentFirst = !!initialResource && !window.matchMedia?.(MOBILE_NAVIGATION_QUERY)?.matches;
            let sidebarReady = false;
            const revealSidebar = () => {
                if (sidebarReady || (visibleWorkspaceId && visibleWorkspaceId !== elementId)) return false;
                sidebarReady = true;
                if (!contentFirst) requestAnimationFrame(() => { if (!closed) services.startBackground?.(); });
                options.onWorkspaceReady?.({ editor: editorEl });
                options.onSidebarInteractive?.();
                return true;
            };
            const resourcePath = initialResource && !initialResource.startsWith('@') && !initialResource.startsWith('draft:')
                ? parseSessionRoute(initialResource).path : undefined;
            const target = resourcePath ? resourceTarget(resourcePath) : undefined;
            const initialOpening = projection?.opening ?? opened?.conversationWorkbench;
            const preparedLocal = !!target && target.kind === 'session' && opened?.initial?.sessionId === target.sessionId;
            const trace = target?.kind==='remote'&&target.nativeSessionId&&openingTrace
                ? {...openingTrace,operationId:randomUUID(),parentOperationId:openingTrace.operationId}:undefined;
            const opening = management ? undefined : initialOpening && (initialOpening.resourceId ?? initialOpening.native?.resourceId ?? initialOpening.failure?.resourceId) === (resourcePath ?? initialResource) ? initialOpening
                : target && !preparedLocal && backend.openWorkbench
                ? await backend.openWorkbench({resourceId: resourcePath!, documents: [`${SESSION_BROWSER_SCOPE}.ui`], displayedFilesPolicy: 'gitignore',
                    ...(target.kind === 'remote' && target.nativeSessionId && {initialPage: {sidebar: contentFirst, composer: false, sidebarDocument: `${SESSION_BROWSER_SCOPE}.ui`, ...(!contentFirst && {historyWindow: 'compact' as const})}}), ...(trace ? {trace} : {})})
                : target && target.kind === 'remote' && target.nativeSessionId && backend.openConversationWorkbench
                ? await backend.openConversationWorkbench({resourceId: initialResource!, documents: [`${SESSION_BROWSER_SCOPE}.ui`], displayedFilesPolicy: 'gitignore',
                    initialPage: {sidebar: contentFirst, composer: false, sidebarDocument: `${SESSION_BROWSER_SCOPE}.ui`, ...(!contentFirst && {historyWindow: 'compact' as const})}, ...(trace ? {trace} : {})}) : undefined;
            if (opening) uiDocs.seed(opening.documents);
            const scope = management ? elementId : SESSION_BROWSER_SCOPE;
            const [uiPersistence, workbenchState] = await traceBoot('workspace.chatState (parallel)', () => Promise.all([
                uiState.port(scope), windowState.port(scope),
            ]));
            const module = createProjectModule({ services, backend, opening, management, createFactory: controls => createChatFactory(controls, !!management), initialResource, deferNavigation: !!initialResource, projectSyncSetup: options.projectSyncSetup, projectSyncDirectory: options.projectSyncDirectory, sidebar: sidebarEl, container: editorEl,
                onUnavailableResource:services.kanban?unavailableConversationCleanup(services.kanban):undefined,
                createLoopFromSession:services.kanban?.startRecordConversation?async source=>{
                    await handleNavigationRequest({target:'kanban',resourceId:LOOP_BOARD_PATH},true);
                    const kanban=managerCache.get('kanban-workspace');
                    if (!(kanban instanceof KanbanWindowWorkbench)) throw new Error(translate('kanban.errors.DECISION_SESSION_UNAVAILABLE'));
                    await kanban.openLoopCreation(source);
                }:undefined,
                projectDream: services.dream && {service: services.dream,
                    openSession: id => handleNavigationRequest({target: 'chat', resourceId: id, options: {newTab: true}}, true),
                    openTask: (board, item) => handleNavigationRequest({target: 'kanban', resourceId: kanbanEntityPath(board, item, 'task')}, true),
                    openDecision: (board, record) => handleNavigationRequest({target: 'kanban', resourceId: kanbanEntityPath(board, record, 'decision')}, true),
                    ...(backend.readDreamHarnessDefaults ? {harness: {
                        readDefaults: () => backend.readDreamHarnessDefaults!(),
                        readModels: backend.readDreamHarnessModels?.bind(backend),
                    }} : {})},
                openProjectDecisions:services.kanban?id=>handleNavigationRequest({target:'kanban',resourceId:projectDecisionsPath(id)}):undefined,
                executorUsage, agentFactory,
                fileFactory: defaultEditorFactory, createFlowContextMenu: options.ui.createFlowContextMenu,
                onSidebarReady: revealSidebar,
                uiPersistence, workbenchState, windows: windowBinding,
                onBeforeNavigate: () => {if (visibleWorkspaceId === elementId) rememberCurrentPage();},
                onSelect: (id, mode = 'push') => {
                    if (management) conversationNavigation.rememberAdminSession(managementSessionId(id) ?? null);
                    selectionHistory(elementId, id, mode);
                },
                hostContext: { chatFromFile, toggleSidebar: collapsed => sidebarEl.classList.toggle('is-collapsed', collapsed ?? !sidebarEl.classList.contains('is-collapsed')), navigate: handleNavigationRequest } });
            own(module.dispose);
            await module.workbench.start(); managerCache.set(elementId, module.workbench);
            if (document.hidden || visibleWorkspaceId && visibleWorkspaceId !== elementId) {
                await module.workbench.setVisible?.(false); return module.workbench;
            }
            if (!contentFirst) revealSidebar();
            return module.workbench;
        }

        const { workspaceName: _workspaceName, plugins, mentionScope, aiEnabled, supportedFileTypes, showFileExtensions, ...uiPassThrough } = wsConfig;

        const fileTypes: FileTypeDefinition[] = (supportedFileTypes ?? [])
            .map(id => getFileTypeDef(id))
            .filter((x): x is FileTypeDefinition => !!x);

        const primaryType = supportedFileTypes?.[0];
        const primaryDef = primaryType ? fileRegistry[primaryType] : undefined;

        const flowContextMenu = options.ui.createFlowContextMenu<VFSNodeUI>({
            commands: commandBus,
            navigate: sessionId => handleNavigationRequest({ target: 'chat', resourceId: sessionId }),
        });
        const twinMenuLifetime = new AbortController(); own(() => twinMenuLifetime.abort());
        const uiOptions = {
            ...uiPassThrough,
            defaultExtension: primaryDef?.extension,
            fileCreation: {
                ...uiPassThrough.fileCreation,
                label:           uiPassThrough.fileCreation?.label           ?? primaryDef?.label           ?? 'File',
                title:           uiPassThrough.fileCreation?.title           ?? formatDefaultFileTitle(),
                content:         uiPassThrough.fileCreation?.content ?? (primaryType ? options.fileTemplates?.[primaryType] : undefined) ?? primaryDef?.defaultContent,
            },
            contextMenu: {
                items: withAssistantShortcut((_item: VFSNodeUI, defaults: MenuItem<VFSNodeUI>[]) => {
                    if (uiPassThrough.readOnly) return [];
                    if (strategyType === 'flows') return flowContextMenu.items?.(_item, defaults) ?? defaults;
                    if (services.digitalTwin && ['emails', 'notes', 'home', 'projects'].includes(wsConfig.workspaceName)) return [...defaults,
                        ...twinSourceMenu(services.digitalTwin, async () => ({ kind: 'file', target: workspaceRoot(wsConfig.workspaceName) + '/' + _item.id.replace(/^\//, ''),
                            directory: _item.type === 'directory', label: _item.metadata.title || _item.id }),
                            async () => { await handleNavigationRequest({ target: 'twin', resourceId: '/sources' }); }, twinMenuLifetime.signal)];
                    return defaults;
                }, item => ({title: item.metadata.title || item.id, context: wsConfig.title || wsConfig.slug, target: {kind: 'resource', workspace: wsConfig.slug, resource: item.id}})),
            },
            // Skills workspace: summary=skill ID, tags="disabled" pill, dot=enabled.
            ...(strategyType === 'skills' && {
                defaultUiSettings: { showSummary: true, showTags: true, showBadges: false },
            }),
            // Agent workspace: include ai_connectionLabel in search corpus.
            ...(strategyType === 'agent' && {
                searchFilter: agentSearchFilter,
            }),
        };

        const preparedNavigation = wsConfig.slug === 'notes' ? startupNotesNavigation : undefined;
        if (wsConfig.slug === 'notes') startupNotesNavigation = undefined;
        const navigation = !initialResource && !wsConfig.files && ['standard', 'agent'].includes(strategyType)
            ? preparedNavigation ?? await backend.navigationView({root: workspaceRoot(wsConfig.workspaceName), scope: elementId}) : undefined;
        if (navigation) uiDocs.seed(navigation.documents);
        const [files, uiPersistence, workbenchState] = await Promise.all([
            navigation ? {...navigation.files, fs: withInitialDirectory(navigation.files.fs, navigation.directory)} : filesForWorkspace(wsConfig),
            uiState.port(elementId), windowState.port(elementId),
        ]);
        const games = wsConfig.slug === 'entertainment'
            ? entertainmentGames(backend, wsConfig.slug, resourceId => handleNavigationRequest({target: wsConfig.slug, resourceId}), services)
            : undefined;
        const manager = new Workbench({
            virtualViews: games?.virtualViews,
            sidebarContainer: sidebarEl,
            editorContainer: editorEl,
            files,
            editorFactory: factory,
            studyGeneration: {recovery: studyDraftStore(elementId), ...studyGeneration(backend, services.sessionRepository), sources: studySources(services, workspaces.filter(workspace => workspace.mentionAble || workspace.workspaceName === 'notes').map(workspace => ({id: workspace.workspaceName, label: workspace.title || workspace.workspaceName, files: async () => workspace.files?.fs ?? vfs.openFileSystem(workspaceRoot(workspace.workspaceName))}))), ...(plugins?.includes('cloze:cloze') && !options.studyGeneration?.prompts ? {loadPrompts: () => loadStudyPrompts(backend)} : {}), ...options.studyGeneration},
            scopeId:       elementId, deferNavigation: !!initialResource,
            defaultWindowId: wsConfig.workspaceName === 'notes' ? 'notebook' : undefined,
            uiPersistence, workbenchState, windows: windowBinding,
            fileTypes,
            uiOptions: games ? {...uiOptions, navigationLinks: games.navigationLinks} : uiOptions,
            showFileExtensions,
            editorConfig: {
                plugins:      plugins ?? [],
                readOnly:     false,
                mentionScope: mentionScope?.[0] === '*' ? mentionableModules() : mentionScope,
            },
            chatFromFile,
            aiConfig: { enabled: aiEnabled ?? true },
            beforeResourceNavigation: strategyType === 'settings'
                ? path => {
                    const replacement = options.beforeViewNavigation?.(wsConfig.slug, path);
                    if (replacement && visibleWorkspaceId === elementId && routingRevision === undefined)
                        updateHistory(elementId, path, 'push');
                    return replacement;
                } : undefined,
            onNavigate:      async (req: NavigationRequest) => handleNavigationRequest(req),
            onBeforeNavigate: () => {if (visibleWorkspaceId === elementId) rememberCurrentPage();},
            onSessionChange: (sessionId) => selectionHistory(elementId, sessionId, 'push'),
            onResourceRelocated: resourceId => selectionHistory(elementId, resourceId, 'replace'),
            onSidebarToggle: (collapsed) => {
                if (collapsed) {
                    sidebarEl.classList.add('is-collapsed');
                } else {
                    sidebarEl.classList.remove('is-collapsed');
                }
                setTimeout(() => window.dispatchEvent(new Event('resize')), 310);
            },
        });

        const controller: WorkspaceHandle & WorkspaceCreation = {
            start: () => manager.start(), destroy: () => manager.destroy(),
            invalidateFromEvents: () => manager.invalidateFromEvents(),
            captureRecovery: () => manager.captureRecovery(), restoreRecovery: state => manager.restoreRecovery(state),
            suspendForRecovery: () => manager.suspendForRecovery(), assertRecovery: () => manager.assertRecovery(),
            setVisible: visible => manager.setVisible?.(visible),
            expandNavigation: () => manager.expandNavigation(),
            ...(manager.setNavigationVisible ? {setNavigationVisible: (visible: boolean) => manager.setNavigationVisible(visible)} : {}),
            firstSidebarResource: () => manager.firstSidebarResource(),
            openResource: id => manager.openFile(id), createResource: options => manager.createAndOpenFile(options),
            getActiveResourceId: () => manager.getActiveFilePath(),
        };
        // Start without resourceId to avoid double sessionSelected race with LLMFactory.
        let releaseHitl: (() => void) | undefined;
        const module = createWorkspaceModule(controller, async () => { releaseHitl?.(); await manager.destroy(); });
        own(module.dispose);
        await module.workbench.start();
        managerCache.set(elementId, module.workbench);
        if (document.hidden || visibleWorkspaceId && visibleWorkspaceId !== elementId) {
            await module.workbench.setVisible?.(false); return module.workbench;
        }

        // Bridge: session HITL status → vfs-ui session list highlight.
        // Calls manager.setWaitingInput() which delegates to VFSUIShell internally,
        // keeping bootstrap decoupled from the concrete VFSUIShell type.
        if (strategyType !== 'settings' && wsConfig.slug !== 'notes')
            releaseHitl = setupHitlVfsBridge(sessionManager, (id, waiting) => manager.setNodeWaitingInput(id, waiting));

        // Sidebar is rendered; the editor mounts only if a resource is opened below.
        options.onWorkspaceReady?.({ editor: editorEl });
        return module.workbench;
    };

    /** Keep workspace creation independent of resource navigation; only the latest route may open content. */
    const loadWorkspace = (wsConfig: WorkspaceConfig, initialResource?: string, navigation?: import('@nestos/app-contracts').ConversationOpenTrace): Promise<WorkspaceHandle | undefined> => {
        const { elementId } = wsConfig;
        if (pendingLoads.has(elementId)) return pendingLoads.get(elementId)!;
        if (managerCache.has(elementId)) return Promise.resolve(managerCache.get(elementId));
        const owned = cleanupGroup(() => recoveringView);
        const eventGeneration = applicationEvents?.generation;
        const loading = doLoadWorkspace(wsConfig, owned.own, initialResource, navigation).then(manager => {
            if (options.recovery?.workspaces.has(elementId)) {
                managerCache.get(elementId)?.restoreRecovery?.(options.recovery.workspaces.get(elementId));
            }
            if (applicationEvents?.generation !== eventGeneration) managerCache.get(elementId)?.invalidateFromEvents?.();
            cleanupFns.push(owned.close); return manager;
        }).catch(async error => {
            if (options.recovery) managerCache.get(elementId)?.suspendForRecovery?.();
            managerCache.delete(elementId); await owned.close(); throw error;
        }).finally(() => pendingLoads.delete(elementId));
        pendingLoads.set(elementId, loading);
        return loading;
    };

    // ── 7. Routing helpers ─────────────────────────────────────────────────────

    const resolveTarget = (target: string, resource?: string): string => {
        if (toolboxId && (target === 'settings' || target === routeMap.settings) && toolboxSettingsRoute(resource)) return toolboxId;
        if (toolboxId && legacyToolboxRoute(target)) return toolboxId;
        if (routeMap[target]) return routeMap[target];
        if (document.getElementById(target)) return target;
        const ws = workspaces.find(w => w.workspaceName === target);
        if (ws) return ws.elementId;
        return routeMap[resolvedDefault] ?? workspaces[0]?.elementId ?? '';
    };

    const updateHistory = (wsId: string, resourceId: string | null, mode: 'push' | 'replace', mobileView?: string): void => {
        if (closed) return;
        const slug = reverseRouteMap[wsId] ?? wsId;
        const path = resourceId && slug === 'entertainment' && isGameResource(resourceId) ? resourceId : resourceId && encodeURIComponent(resourceId);
        const manager = managerCache.get(wsId);
        const projectId = slug === 'workbench' && resourceId
            ? manager?.projectIdForResource?.(resourceId) ?? workbenchSessionProject(location.hash, resourceId) : undefined;
        const hash = slug === 'workbench' ? workbenchHash(resourceId, projectId) : path ? `#/${slug}/${path}` : `#/${slug}`;
        const view = mobileView ?? (mode === 'replace' && visibleWorkspaceId === wsId
            ? document.getElementById(wsId)?.querySelector<HTMLElement>('.mm-layout')?.dataset.mobileView : resourceId ? 'detail' : 'list');
        writePageHistory(wsId, resourceId, hash, mode, view);
    };

    let replayingHistory: symbol | undefined;
    let routingRevision: number | undefined;
    const rememberCurrentPage = (): void => {
        if (closed || replayingHistory || !visibleWorkspaceId) return;
        const layout = document.getElementById(visibleWorkspaceId)?.querySelector<HTMLElement>('.mm-layout');
        rememberPagePresentation({mobileView: layout?.dataset.mobileView,
            navigationScope: managerCache.get(visibleWorkspaceId)?.getNavigationScope?.()});
    };
    const selectionHistory = (id: string, resource: string | null, mode: 'push' | 'replace'): void => {
        if (!closed && !replayingHistory && routingRevision === undefined && visibleWorkspaceId === id) updateHistory(id, resource, mode);
    };

    const initialMobile = window.matchMedia?.(MOBILE_NAVIGATION_QUERY)?.matches === true;
    const initialPresentation = options.recovery?.presentation
        ?? (initialMobile ? history.state as ({workspaceId: string} & PagePresentation) | null : undefined);
    const performNavigation = async (workspaceId: string, resourceId?: string, sourceSlug?: string, historyReplay?: symbol, openOptions?: import('@nestos/app-contracts').WorkspaceOpenOptions, failOnError = false, openSource?: import('@nestos/app-contracts').ConversationOpenSource): Promise<void> => {
        if (replayingHistory !== historyReplay) replayingHistory = undefined;
        const revision = ++navigationRevision;
        const requestedResource = resourceId;
        if (closed) return;
        let projectRouteError: FSError | undefined;
        const movedSettings = toolboxId && (sourceSlug === 'settings' || workspaceId === routeMap.settings) ? toolboxSettingsRoute(resourceId) : undefined;
        if (movedSettings) { workspaceId = toolboxId!; resourceId = movedSettings; }
        const legacyToolbox = toolboxId ? legacyToolboxRoute(sourceSlug ?? workspaceId, resourceId) : undefined;
        if (legacyToolbox) { workspaceId = toolboxId!; resourceId = legacyToolbox.path ?? '/' + legacyToolbox.kind; }
        const destination = resourceId ?? (workspaceId === visibleWorkspaceId ? managerCache.get(workspaceId)?.getActiveResourceId() ?? undefined : undefined);
        const resume = options.beforeViewNavigation?.(reverseRouteMap[workspaceId] ?? workspaceId, destination);
        if (resume) {
            try {if (await resume) return;}
            catch (error) {
                const current = visibleWorkspaceId && document.getElementById(visibleWorkspaceId);
                workspaceStatus(current || null, error, () => {
                    void performNavigation(workspaceId, resourceId, sourceSlug, historyReplay, openOptions, false, openSource);
                }, true);
                if (failOnError) throw error;
                return;
            }
        }
        if (closed || revision !== navigationRevision) return;
        routingRevision = revision;
        const completeNavigation = beginNavigationTiming(managerCache.has(workspaceId), diagnostic => backend.reportClientDiagnostic?.(diagnostic));
        let navigationFailure: {stage: NavigationStage; error: unknown} | undefined;
        let stage: NavigationStage = 'catalogs';
        visibleWorkspaceId = workspaceId; windows.changed();
        for (const [id, workbench] of managerCache) {
            const visible = id === workspaceId && !document.hidden;
            void Promise.resolve(workbench.setVisible?.(visible)).catch(error => console.error('[Shell] Workspace visibility update failed', {workspaceId: id, visible}, error));
        }
        if (diagnostics) console.debug(`[Shell] performNavigation: ${workspaceId} resourceId=${resourceId ?? '—'} cached=${managerCache.has(workspaceId)}`);
        document.querySelectorAll('.workspace-view').forEach(ws => {
            ws.classList.toggle('active', ws.id === workspaceId);
        });
        document.querySelectorAll('.app-nav-btn').forEach(btn => {
            btn.classList.toggle('active', (btn as HTMLElement).dataset.target === workspaceId);
        });

        const container = document.getElementById(workspaceId);
        const targetLayout = container?.querySelector<HTMLElement>('.mm-layout');
        if (targetLayout) {
            if (resourceId) { targetLayout.dataset.workspaceOpening = 'true'; targetLayout.dataset.mobileView = 'detail'; }
            else delete targetLayout.dataset.workspaceOpening;
        }
        const dismissLoading = workspaceId !== START_PAGE_ID ? workspaceStatus(container) : () => {};
        try {
            if (revision !== 1 && options.prepareCatalogs && workspaceId !== routeMap.superadmin && !(isProjectWorkspace(workspaceId) && isNativeConversationRoute(resourceId))) {
                await options.prepareCatalogs();
                if (closed || revision !== navigationRevision) return;
            }
            stage = 'workspace';
            if (sourceSlug === 'projects' && resourceId && workspaces.some(ws => ws.elementId === workspaceId && ws.type === 'chat')) {
                try { resourceId = await resolveLegacyProjectResource(resourceId, services.projects); }
                catch (error) {
                    if (!(error instanceof FSError) || !('reason' in error) || error.reason !== 'PROJECT_ROOT_OVERLAP') throw error;
                    projectRouteError = error; resourceId = undefined;
                    console.warn('[Project route]', { stage: 'legacy-root-overlap', error });
                }
            }
            if (closed || revision !== navigationRevision) return;
            const harness = isProjectWorkspace(workspaceId) && workbenchHarnessTarget(resourceId);
            if (harness) {
                const prepared = revision === 1 && resourceId === startupRoute.resource ? opened?.conversationWorkbench : undefined;
                resourceId = prepared?.resourceId ?? remoteSessionPath((await services.projects.get(harness.projectId)).path,
                    harness.profileId, harness.sessionId, harness.archived);
                if (closed || revision !== navigationRevision) return;
            }
            const wsConfig = workspaces.find(w => w.elementId === workspaceId);
            const navigation = {operationId:completeNavigation.operationId, source:openSource??(historyReplay?'history-restore' as const:'navigation' as const)};
            const mgr = wsConfig ? await loadWorkspace(wsConfig, resourceId, navigation) : undefined;
            if (closed || revision !== navigationRevision) return;
            if (mgr && !resourceId && workspaceId === routeMap.superadmin && backend.superadmin?.workbenchProject)
                resourceId = 'sessions';
            if (mgr && revision === 1 && !initialMobile) resourceId = initialWorkspaceResource(mgr, resourceId);
            if (mgr && resourceId) {
                stage = 'resource';
                const wasAlreadyOpen = mgr.getActiveResourceId() === resourceId;
                if (revision === 1 && mgr.openInitialResource) await mgr.openInitialResource(resourceId);
                else await restoreWorkspaceResource(mgr, resourceId, isNativeConversationRoute(resourceId)?{...openOptions,navigation}:openOptions);
                if (closed || revision !== navigationRevision) return;
                // A retained editor needs the anchor forwarded explicitly.
                if (wasAlreadyOpen) {
                    const raw = sessionStorage.getItem('settings_anchor');
                    if (raw) {
                        try {
                            const { anchor } = JSON.parse(raw) as { anchor: string };
                            sessionStorage.removeItem('settings_anchor');
                            document.getElementById(workspaceId)?.dispatchEvent(
                                new CustomEvent('consume-anchor', { detail: { anchor } }),
                            );
                        } catch {
                            sessionStorage.removeItem('settings_anchor');
                        }
                    }
                }
            }
            options.onEditorReady?.();
        } catch (error) {
            navigationFailure = {stage, error};
            if (!closed && revision === navigationRevision) {
                workspaceStatus(container, error, () => { void performNavigation(workspaceId, resourceId, sourceSlug); });
                if (failOnError || revision === 1 && options.recovery) throw error;
            }
        } finally {
            if (routingRevision === revision) routingRevision = undefined;
            dismissLoading();
            const manager = managerCache.get(workspaceId), layout = container?.querySelector<HTMLElement>('.mm-layout');
            if (!closed && revision === navigationRevision) {
                if (layout) delete layout.dataset.workspaceOpening;
                delete document.body.dataset.appStarting;
            }
            const sidebar = layout?.querySelector<HTMLElement>('.mm-sidebar');
            if (manager?.setNavigationVisible && layout && sidebar && !navigationObservers.has(manager)) {
                const stop = observeNavigationVisibility(layout, sidebar, visible => {
                    void Promise.resolve().then(() => manager.setNavigationVisible!(visible)).catch(error => {
                        console.error('[Navigation]', error);
                        workspaceStatus(sidebar, error, () => { void Promise.resolve().then(() => manager.setNavigationVisible!(true)).catch(console.error); });
                    });
                }, !!resourceId && !navigationFailure && (isProjectWorkspace(workspaceId) || workspaceId === routeMap.superadmin));
                navigationObservers.set(manager, stop);
                cleanupFns.push(() => {stop(); navigationObservers.delete(manager);});
            }
            completeNavigation(closed || revision !== navigationRevision ? 'superseded' : navigationFailure ? 'failure' : 'success', navigationFailure);
        }
        if (closed || revision !== navigationRevision) return;
        requestAnimationFrame(() => { if (!closed) services.startBackground?.(); });
        if (movedSettings || legacyToolbox) updateHistory(workspaceId, resourceId ?? null, 'replace');
        if (!historyReplay && !navigationFailure && revision !== 1 && requestedResource && isProjectWorkspace(workspaceId)
            && history.state?.workspaceId === workspaceId && history.state.resourceId === requestedResource) {
            const active = managerCache.get(workspaceId)?.getActiveResourceId();
            if (active) updateHistory(workspaceId, active, 'replace');
        }
        if (!historyReplay) rememberCurrentPage();
        if (projectRouteError) {
            const workspace = document.getElementById(workspaceId);
            workspace?.querySelector('[data-project-route-error]')?.remove();
            const notice = document.createElement('p'); notice.setAttribute('role', 'alert'); notice.dataset.projectRouteError = '';
            notice.textContent = projectRouteError.message;
            (workspace?.querySelector('.workbench-tabs__panel:not([hidden])') ?? workspace)?.append(notice);
        }
    };

    const isProjectWorkspace = (id: string) => workspaces.some(ws => ws.elementId === id && ws.type === 'chat');
    const handleNavigationRequest = async (req: NavigationRequest, failOnError = false, source?: import('@nestos/app-contracts').ConversationOpenSource): Promise<void> => {
        rememberCurrentPage();
        const moved = toolboxId && req.target === 'settings' ? toolboxSettingsRoute(req.resourceId, req.state?.anchor) : undefined;
        if (moved) req = { ...req, target: 'toolbox', resourceId: moved, state: undefined };
        const targetWsId = resolveTarget(req.target, req.resourceId);
        const action = req.action ?? 'open';
        console.log(`[Shell] handleNavigationRequest: action=${action} target=${req.target} → wsId=${targetWsId}`);

        switch (action) {
            case 'create': {
                const recover = options.beforeViewNavigation?.(reverseRouteMap[targetWsId] ?? req.target, req.resourceId,
                    replacement => replacement.requestNavigation(req, failOnError, source));
                if (recover && await recover) return;
                updateHistory(targetWsId, null, 'push');
                await performNavigation(targetWsId, undefined, req.target);
                const mgr = managerCache.get(targetWsId);
                console.log(`[Shell] create: mgr found=${!!mgr} wsId=${targetWsId}`);
                if (mgr?.createResource) {
                    try {
                        const newId = await mgr.createResource({
                            title:    req.create?.title,
                            content:  req.create?.content,
                            parentPath: req.create?.parentPath,
                            initialInputState: req.state ? { agentId: req.state.agentId, text: req.state.inputText } : undefined,
                        });
                        console.log(`[Shell] createAndOpenFile ok: newId=${newId}`);
                        selectionHistory(targetWsId, newId, 'replace');
                    } catch (err) {
                        if(failOnError)throw err;
                        console.error('[Shell] createAndOpenFile failed:', err);
                    }
                } else {
                    if(failOnError)throw new Error('Workspace creation unavailable');
                    console.warn(`[Shell] create skipped: no manager for wsId=${targetWsId}`);
                }
                break;
            }
            case 'reveal':
                updateHistory(targetWsId, req.resourceId ?? null, 'replace');
                await performNavigation(targetWsId, undefined, req.target);
                break;
            case 'focus':
                updateHistory(targetWsId, null, 'replace');
                await performNavigation(targetWsId, undefined, req.target);
                break;
            default: {
                if (req.state?.anchor) {
                    sessionStorage.setItem('settings_anchor', JSON.stringify({
                        target: req.target,
                        anchor: req.state.anchor,
                        timestamp: Date.now(),
                    }));
                }
                const resourceId = req.resourceId ?? (isProjectWorkspace(targetWsId) ? '/' : undefined);
                updateHistory(targetWsId, resourceId ?? null, 'push');
                await performNavigation(targetWsId, resourceId, req.target, undefined, req.options?.newTab?{newTab:true}:undefined, failOnError, source);
            }
        }
    };

    // ── 8. Event bindings ──────────────────────────────────────────────────────

    // Navigation listeners are global and outlive workspace managers. Keep them
    // on an AbortController so destroy() and startup failure can unregister them.
    const navigationAbort = new AbortController();
    cleanupFns.push(() => navigationAbort.abort());
    const navigationSignal = navigationAbort.signal;
    document.addEventListener('visibilitychange', () => {
        for (const [id, workbench] of managerCache)
            void Promise.resolve(workbench.setVisible?.(id === visibleWorkspaceId && !document.hidden))
                .catch(error => {
                    if ((error as {code?: string})?.code !== 'HTTP_VIEW_UPDATE_FAILED')
                        console.error('[Shell] Workspace visibility failed', error);
                });
    }, {signal: navigationSignal});
    const entryResource = (id: string) => id === routeMap.superadmin && backend.superadmin?.workbenchProject ? 'sessions'
        : isProjectWorkspace(id) ? '/' : managerCache.get(id)?.getActiveResourceId() ?? null;

    const retainedNavTypes = new Set<WorkspaceConfig['type']>(['kanban', 'calendar', 'mail', 'twin', 'toolbox', 'settings', 'superadmin']);
    const navigateWorkspace = async (targetId: string): Promise<void> => {
        rememberCurrentPage();
        const lastId = entryResource(targetId);
        const type = workspaces.find(workspace => workspace.elementId === targetId)?.type;
        const retained = retainedNavTypes.has(type) && managerCache.has(targetId);
        const mobileView = retained
            ? document.getElementById(targetId)?.querySelector<HTMLElement>('.mm-layout')?.dataset.mobileView
            : undefined;
        updateHistory(targetId, lastId, 'push', mobileView);
        await performNavigation(targetId, retained ? undefined : lastId ?? undefined);
    };
    const showWorkspaceNavigation = async (workspaceId: string): Promise<void> => {
        rememberCurrentPage();
        if (visibleWorkspaceId !== workspaceId) await performNavigation(workspaceId);
        if (closed) return;
        const layout = document.getElementById(workspaceId)?.querySelector<HTMLElement>('.mm-layout');
        const manager = managerCache.get(workspaceId); manager?.expandNavigation?.();
        revealWorkspaceNavigation(layout); updateHistory(workspaceId, null, 'push', 'list'); rememberCurrentPage();
        await manager?.setNavigationVisible?.(true);
    };
    document.querySelectorAll('.app-nav-btn[data-target]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation(); // prevent bubbling to delegated handler in app-specific main.ts
            const targetId = (e.currentTarget as HTMLElement).dataset.target;
            if (!targetId) return;
            void navigateWorkspace(targetId);
        }, { signal: navigationSignal });
    });

    document.addEventListener(NAVIGATION_EVENTS.NAVIGATE, (e) => {
        const req = (e as CustomEvent).detail as NavigationRequest;
        if (req?.target) void handleNavigationRequest(req).catch(error => console.error('[Shell] Navigation failed', error));
    }, { signal: navigationSignal });

    window.addEventListener('popstate', (e) => {
        const state = e.state as ({ workspaceId: string; resourceId?: string } & PagePresentation) | null;
        const expectedHash = location.hash;
        const {slug, resource} = parseWorkspaceHash(location.hash, resolvedDefault);
        const replay = Symbol(), operationId = randomUUID(), started = performance.now(); replayingHistory = replay;
        void performNavigation(state?.workspaceId ?? resolveTarget(slug, resource), state?.resourceId ?? resource, state ? undefined : slug, replay)
            .then(async () => {
                if (closed || replayingHistory !== replay || location.hash !== expectedHash) return;
                if (state?.mobileView === 'list') await managerCache.get(state.workspaceId)?.restoreNavigationScope?.(state.navigationScope ?? '/');
                const layout = visibleWorkspaceId && document.getElementById(visibleWorkspaceId)?.querySelector<HTMLElement>('.mm-layout');
                if (!closed && replayingHistory === replay && layout && location.hash === expectedHash && ['list', 'detail'].includes(state?.mobileView ?? '')) layout.dataset.mobileView = state!.mobileView;
            }).catch(error => {
                console.error('[Navigation]', {operation: 'navigation.replay', operationId, stage: 'restore', result: 'failure',
                    code: 'HISTORY_REPLAY_FAILED', errorType: error instanceof Error ? error.name : 'unknown', durationMs: Math.round(performance.now() - started)});
            }).finally(() => {if (replayingHistory === replay) replayingHistory = undefined;});
    }, { signal: navigationSignal });

    // ── 9. Initial navigation ──────────────────────────────────────────────────

    if (options.startPage) cleanupFns.push(installStartPage(workspaces, navigationSignal, id => {void navigateWorkspace(id);}));
    const initialRoute = parseWorkspaceHash(location.hash, resolvedDefault);
    const initWs = resolveTarget(initialRoute.slug, initialRoute.resource);
    const initialLoad = performNavigation(initWs, initialRoute.resource, initialRoute.slug);
    const initialRevision = navigationRevision;
    options.onShellReady?.();
    await initialLoad;
    const notificationBadge = backend.events?.notificationSummary
        ? {unread: opened?.initialUnreadNotifications ?? options.initialRead?.unreadNotifications?.value, read: backend.events.notificationSummary.bind(backend.events),
            subscribe: (opened?.sharedEventHints || options.applicationEventSource) && applicationEvents
                ? applicationEvents.subscribeNotificationCount.bind(applicationEvents) : undefined} : undefined;
    cleanupFns.push(installAssistantMenu({services, backend, events:applicationEvents, notificationBadge, documents: uiDocs, signal: navigationSignal,
        current: () => {
            const workspace = reverseRouteMap[visibleWorkspaceId ?? ''] ?? resolvedDefault;
            const resource = managerCache.get(visibleWorkspaceId ?? '')?.getActiveResourceId() ?? '';
            const active = windows.items().find(item => item.active);
            return {workspace, resource, title: active?.title ?? workspaces.find(item => item.elementId === visibleWorkspaceId)?.title ?? translate('assistant.currentPage')};
        }, navigate: request => handleNavigationRequest(request, true),
        home: options.startPage ? async () => {rememberCurrentPage(); updateHistory(START_PAGE_ID, null, 'push'); await performNavigation(START_PAGE_ID);} : undefined,
    }));
    if (options.recovery) managerCache.get(initWs)?.assertRecovery?.();
    if (initialRevision === navigationRevision) {
        const presentation = initialPresentation;
        if (presentation?.workspaceId === initWs) {
            if (presentation.mobileView === 'list') await managerCache.get(initWs)?.restoreNavigationScope?.(presentation.navigationScope ?? '/');
            const layout = document.getElementById(initWs)?.querySelector<HTMLElement>('.mm-layout');
            if (layout && ['list', 'detail'].includes(presentation.mobileView ?? '')) layout.dataset.mobileView = presentation.mobileView;
        }
        const mobileList = initialMobile && !initialRoute.resource;
        if (mobileList) {
            const layout = document.getElementById(initWs)?.querySelector<HTMLElement>('.mm-layout');
            if (layout) layout.dataset.mobileView = 'list';
        }
        const initialResource = mobileList ? null : managerCache.get(initWs)?.getActiveResourceId() ?? null;
        updateHistory(initWs, initialResource, 'replace', mobileList ? 'list' : undefined);
    }

    // ── AppHandle ──────────────────────────────────────────────────────────────

    projection?.finishHydration();
    if (finishInitialPresentation) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const frame = requestAnimationFrame(() => {timer = setTimeout(finishInitialPresentation, 0);});
        cleanupFns.push(() => {cancelAnimationFrame(frame); clearTimeout(timer);});
    }
    if (superadminNav) {
        const saTimer = setTimeout(() => superadminNav.start(), 1500);
        cleanupFns.push(() => clearTimeout(saTimer));
    }
    // Deferred catalogs are loaded on demand when navigating to chat/settings (see navigation hook above).
    if (applicationEvents) {
        const refresh = () => {if (!document.hidden) void applicationEvents.refresh();};
        window.addEventListener('online', refresh, {signal: navigationSignal});
        window.addEventListener('focus', refresh, {signal: navigationSignal});
        document.addEventListener('visibilitychange', refresh, {signal: navigationSignal});
        if(options.startRemoteEvents) {
            let timer:ReturnType<typeof setTimeout>|undefined;
            const frame=requestAnimationFrame(()=>{
                timer=setTimeout(()=>{void (async () => {
                    if (options.applicationEventSource) await Promise.all([options.startRemoteEvents!(), applicationEvents.start()]);
                    else {await options.startRemoteEvents!(); await applicationEvents.start();}
                })().catch(error=>{
                    console.warn('[Boot] Deferred event connection failed', {code:(error as {code?:string})?.code??'EVENT_FEED_FAILED'});
                });},0);
            });
            cleanupFns.push(()=>{cancelAnimationFrame(frame);clearTimeout(timer);});
        } else await applicationEvents.start();
    }
    return {
        vfs,
        sessionFiles,
        services,
        captureRecovery() {
            if (pendingLoads.size || document.querySelector('dialog[open]'))
                throw Object.assign(new Error(translate('httpApp.recoveryBusy')), {code: 'RECOVERY_BUSY'});
            const workspaces = new Map(options.recovery?.workspaces);
            for (const [id, manager] of managerCache) {
                // A workspace that cannot snapshot must not block recovery of the rest; it rebuilds fresh instead.
                if (!manager.captureRecovery) { workspaces.delete(id); continue; }
                try { workspaces.set(id, manager.captureRecovery()); }
                catch (error) {
                    const code = (error as {code?: string})?.code;
                    if (code !== 'RECOVERY_UNSUPPORTED_EDITOR' && code !== 'RECOVERY_UNSUPPORTED_WORKSPACE') throw error;
                    workspaces.delete(id);
                }
            }
            rememberCurrentPage();
            const id = visibleWorkspaceId;
            const layout = id && document.getElementById(id)?.querySelector<HTMLElement>('.mm-layout');
            return {workspaces, openedQuery: windows.query, maximizedWindow: windowMaximization.current,
                presentation: id ? {workspaceId: id, mobileView: layout ? layout.dataset.mobileView : undefined,
                navigationScope: managerCache.get(id)?.getNavigationScope?.()} : undefined};
        },
        suspendForRecovery() {
            applicationEvents?.close();
            recoveringView = true; uiDocs.suspend();
            navigationAbort.abort();
            for (const id of managerCache.keys()) {const root = document.getElementById(id); if (root) root.inert = true;}
            for (const manager of managerCache.values()) manager.suspendForRecovery?.();
        },

        requestNavigation: handleNavigationRequest,
        async navigate(slug: string, resourceId?: string): Promise<void> {
            rememberCurrentPage();
            const wsId = resolveTarget(slug, resourceId);
            resourceId ??= isProjectWorkspace(wsId) ? '/' : undefined;
            updateHistory(wsId, resourceId ?? null, 'push');
            await performNavigation(wsId, resourceId, slug);
        },

        async setTheme(mode: ThemeMode): Promise<void> {
            await themeService.setMode(mode);
        },

        addWorkspace(config: WorkspaceConfig): void {
            if (!config.files) throw new Error('Dynamic workspace requires a file context');
            workspaceFiles.set(config.elementId, config.files);
            workspaces.push(config);
            registerWorkspaceRoute(config);
        },

        async removeWorkspace(elementId: string): Promise<void> {
            const index = workspaces.findIndex(ws => ws.elementId === elementId);
            if (index < 0) return;
            const manager = managerCache.get(elementId);
            await manager?.destroy();
            if (manager) {navigationObservers.get(manager)?.(); navigationObservers.delete(manager);}
            managerCache.delete(elementId); workspaceFiles.delete(elementId);
            workspaces.splice(index, 1);
            for (const [slug, id] of Object.entries(routeMap)) if (id === elementId) delete routeMap[slug];
            delete reverseRouteMap[elementId];
        },
        onDestroy(cleanup: () => void | Promise<void>, phase: 'consumers' | 'sources' = 'consumers'): void {
            (phase === 'sources' ? sourceCleanupFns : cleanupFns).push(cleanup);
        },

        async destroy(): Promise<void> {
            applicationEvents?.close();
            closed = true; ++navigationRevision; navigationAbort.abort();
            await Promise.allSettled(pendingLoads.values());
            for (const fn of [...cleanupFns].reverse().concat([...sourceCleanupFns].reverse())) {
                try { await fn(); } catch (error) {
                    if (!recoveringView) console.error('[App] Cleanup failed', error);
                }
            }
            cleanupFns.length = 0; sourceCleanupFns.length = 0;
        },
    };
    } catch (error) {
        if (options.recovery) for (const manager of managerCache.values()) manager.suspendForRecovery?.();
        delete document.body.dataset.appStarting;
        for (const close of [...cleanupFns].reverse().concat([...sourceCleanupFns].reverse())) {
            try { await close(); } catch (cleanupError) { console.error('[App] Startup cleanup failed', cleanupError); }
        }
        throw error;
    }
}

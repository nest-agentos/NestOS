import {workspaceRoot} from '@nestos/app-contracts';
import {WorkbenchSources} from './workbench-sources';
import {t} from '@nestos/common';
import type { ApplicationServices } from '@nestos/app-contracts/services';
import type { AppUI } from '../types';
import { setupHitlVfsBridge } from '../workspaces/hitl-bridge';
import { createWorkspaceModule, type WorkspaceModule } from '../workspaces/module';
import { SessionWorkbench, type SessionWorkbenchOptions } from './SessionWorkbench';

interface ProjectModuleOptions extends Pick<SessionWorkbenchOptions, 'bindExplanation' | 'opening' | 'onUnavailableResource' | 'openProjectDecisions' | 'projectDream' | 'createLoopFromSession' | 'sidebar' | 'container' | 'factory' | 'preloadNativeEditor' | 'createFactory' | 'fileFactory' | 'onSelect' | 'onBeforeNavigate' | 'hostContext' | 'sessionSkills' | 'onSidebarReady' | 'initialResource' | 'deferNavigation' | 'uiPersistence' | 'workbenchState' | 'windows' | 'projectSyncSetup' | 'projectSyncDirectory' | 'ownCellsProjects'> {
    management?: SessionWorkbenchOptions['management'];
    backend: import('@nestos/app-contracts/services').ApplicationBackend;
    services: Pick<ApplicationServices, 'vfs' | 'sessionRepository' | 'sessionFiles' | 'kernel' | 'directoryMounts' | 'sessionManager' | 'flowEngine' | 'projects' | 'commandBus' | 'projectSync' | 'digitalTwin' | 'prepareSession' | 'agentService'>;
    executorUsage?: import('@nestos/ui-common-adapter').EditorOptions['executorUsage'];
    agentFactory: import('@nestos/ui-common-adapter').EditorFactory;
    createFlowContextMenu: AppUI['createFlowContextMenu'];
}

/** Project UI, memory interaction and event subscriptions share one lifetime. */
export function createProjectModule(options: ProjectModuleOptions): WorkspaceModule {
    const sources = options.opening && new WorkbenchSources(options.opening);
    const services = sources ? sources.services(options.services as ApplicationServices) : options.services, {sessionManager} = services;
    const workbench = new SessionWorkbench({ ...options, sources,studyStorage:()=>services.vfs.openFileSystem(workspaceRoot('notes')), repository: services.sessionRepository,
        files: services.sessionFiles, kernel: services.kernel.kernel, directoryMounts: services.directoryMounts,
        commandBus: services.commandBus, prepareSession: services.prepareSession,
        projects: services.projects, digitalTwin: services.digitalTwin, projectSync: services.projectSync,
        agents: {resourceId: id => services.agentService.getAgentResourceId?.(id), usage: options.executorUsage,
            read: id => services.agentService.getAgentConfig(id), createEditor: options.agentFactory,
            rename: async (id, name) => {
                const agent = await services.agentService.getAgentConfig(id);
                if (!agent) throw new Error(t('toolbox.unavailable'));
                await services.agentService.saveAgent({...agent, name});
            }, remove: id => services.agentService.deleteAgent(id)},
        manageTwin: services.digitalTwin ? async id => { await options.hostContext?.navigate({ target: 'twin', resourceId: '/overview/' + encodeURIComponent(id) }); } : undefined,
        manageMemory: async (id, signal) => {
            const [{showMemoryDialog}, controls] = await Promise.all([
                import('../files/memory-dialog'), sessionManager.memory.forSession(id),
            ]);
            if (!signal.aborted) await showMemoryDialog(controls, await sessionManager.getAvailableAgents(), signal);
        },
        flows: { fs: services.flowEngine.engine, menu: options.createFlowContextMenu({ commands: services.commandBus,
            navigate: id => options.hostContext?.navigate({ target: 'chat', resourceId: id }) ?? Promise.resolve() }) },
    });
    const release = setupHitlVfsBridge(sessionManager, (id, waiting) => workbench.setWaitingInput(id, waiting));
    return createWorkspaceModule(workbench, async () => { release(); sources?.close(); await workbench.destroy(); await options.opening?.dispose(); });
}

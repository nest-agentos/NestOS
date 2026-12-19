import {deferSidebar} from '../lifecycle/page-refresh';
import {createModuleLogger,ensureLocaleDomain,t} from '@nestos/common';
import '@nestos/kanban-ui/style.css';
import '../styles/kanban-theme.css';
import {folderBrowserPath} from '@nestos/app-contracts';
import {createWorkspaceModule} from '../workspaces/module';
import type {PageHost} from '../workspaces/page-entry';
import {kanbanReferenceLink, sessionUrl} from './links';
import {sessionInteractionDialog} from './session-interactions';
import {roomChainPath} from '@nestos/app-contracts';
import {openTaskDiscussion} from './task-discussion';
import {KanbanWindowWorkbench, type KanbanWorkspaceOptions} from './windows';

export {openTaskDiscussion, sessionInteractionDialog};

export function createKanbanWorkspace(options: KanbanWorkspaceOptions) {
    const controller = new KanbanWindowWorkbench(options);
    const module = createWorkspaceModule(controller);
    const workbench = Object.assign(module.workbench, {
        openDecisionCreation: controller.openDecisionCreation.bind(controller),
        openLoopCreation: controller.openLoopCreation.bind(controller),
    });
    return {...module, workbench};
}

export async function createPage(host: PageHost) {
    await ensureLocaleDomain('kanban');
    const {initialRead: initial, services, backend, navigate, sidebar, editor, windows, initialResource, selected} = host;
    const landing=initial?.landingDecision;
    const prepared=landing?.value ? {...landing,value:{...landing.value,boards:initial?.kanbanCatalog?.value}} : landing;
    const openChat = (resourceId: string) => navigate({target: 'chat', resourceId, options: {newTab: true}});
    return createKanbanWorkspace({
        deferSidebar: deferSidebar(initialResource), initialCatalog: initial?.kanbanCatalog?.value,
        initialDecision: initial?.request.decision ? {...initial.request.decision, ...initial.decision} : prepared,
        initialTask: initial?.request.task && initial.task ? {...initial.request.task, ...initial.task} : undefined,
        service: services.kanban, sidebar, editor, windows, initialResource, selected, sessionUrl,
        openGroupDiscussion:backend.roomWorkflows?async()=>{
            const project=await services.projects.personal();
            await openChat(roomChainPath(project.project.id));
        }:undefined,
        mountGoalTool:async (...args)=>(await import('./goal-tools')).mountGoalTool(host,...args),
        mountTaskPanel:(el,id,item)=>{
            const load=()=>void import('./swarm').then(({mountSwarmPanel})=>{
                if(el.isConnected)mountSwarmPanel(host,el,id,item);
            }).catch(()=>{
                createModuleLogger('kanban').warn('Task panel unavailable',{stage:'panel.load',code:'TASK_PANEL_LOAD_FAILED'});
                if(!el.isConnected)return;
                const retry=document.createElement('button');
                retry.type='button';retry.textContent=t('application.retry');
                retry.onclick=()=>{retry.remove();load();};
                el.hidden=false;el.append(retry);
            });
            load();
        },
        referenceLink: kanbanReferenceLink(services.projects),
        openVerificationSession: async (title, inputText) => {
            const local = (await services.projects.list()).find(project => project.protected && project.project.id !== 'root');
            if (!local) throw Object.assign(new Error('Local project unavailable'), {code: 'VERIFICATION_LOCAL_PROJECT_UNAVAILABLE'});
            await navigate({target: 'chat', action: 'create', create: {title, parentPath: folderBrowserPath(local.path)}, state: {inputText}}, true);
        },
        openTaskDiscussion: async (board, item, prompt) => openChat(await openTaskDiscussion(services, backend, board, item, prompt)),
        openSessionInteraction: sessionInteractionDialog(services.projects, openChat),
        openSession: resourceId => navigate({target: 'chat', resourceId, options: {newTab: true}}, false, 'kanban-link'),
    });
}

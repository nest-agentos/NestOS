import '@nestos/kanban-ui/style.css';
import '../styles/kanban-theme.css';
import {createWorkspaceModule} from '../workspaces/module';
import {KanbanWindowWorkbench, type KanbanWorkspaceOptions} from './windows';
export {openTaskDiscussion} from './task-discussion';
export {sessionInteractionDialog} from './session-interactions';

export function createKanbanWorkspace(options: KanbanWorkspaceOptions) {return createWorkspaceModule(new KanbanWindowWorkbench(options));}

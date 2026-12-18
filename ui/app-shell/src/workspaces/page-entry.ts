import type {ConversationOpenSource} from '@nestos/app-contracts';
import type {NavigationRequest} from '@nestos/common';
import type {Cleanup} from '../lifecycle/cleanup-group';
import type {AppOptions, AppUI, WorkspaceType} from '../types';
import type {WorkbenchWindowBinding} from '../workbench/windows';
import type {WorkspaceModule} from './module';

export interface PageHost extends Pick<AppOptions, 'backend' | 'services' | 'initialRead' | 'initialCalendar'> {
    sidebar: HTMLElement;
    editor: HTMLElement;
    windows: WorkbenchWindowBinding;
    workspaceName: string;
    initialResource?: string;
    sharedEvents?: boolean;
    createChatFactory?():import('@nestos/llm-ui-adapter/contracts').ChatEditorFactory;
    prepareChatSubmission?: AppUI['prepareChatSubmission'];
    own(cleanup: Cleanup): void;
    selected(path: string): void;
    navigate(request: NavigationRequest, failOnError?: boolean, source?: ConversationOpenSource): Promise<void>;
}

type PageEntry = {
    load(): Promise<{createPage(host: PageHost): WorkspaceModule | Promise<WorkspaceModule>}>;
    /** A root list has no active detail even if it renders inside the editor container. */
    rootList?: boolean;
};

/** Only resolve the chosen workspace. Each entry owns its dependencies and initial projection. */
export const pageEntries: Partial<Record<WorkspaceType, PageEntry>> = {
    mail: {load: () => import('../mail/workspace'), rootList: true},
    calendar: {load: () => import('../calendar')},
    kanban: {load: () => import('../kanban'), rootList: true},
    twin: {load: () => import('../digital-twin')},
};

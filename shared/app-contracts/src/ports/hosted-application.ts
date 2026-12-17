import type { ApplicationClient } from './application-client';
import type { FlowDraft } from '@nestos/llm-flow/contracts';
import type {StartupReadRequest, StartupReadResult} from './startup-read';

export interface HostedStartupRead {
    read: StartupReadRequest;
    notesRoot?: true;
    workspaceRoot?: 'toolbox' | 'private' | 'entertainment';
    /** Open an authorized file space without listing a hidden sidebar. */
    fileWorkspace?: 'notes' | 'private' | 'entertainment';
}

export interface HostedApplicationClient extends ApplicationClient {
    deferredCatalogs?: boolean;
    initialView?: import('./open-view').OpenedApplicationView;
    initialRead?: StartupReadResult;
    initialCalendar?: import('../calendar').CalendarView;
    initialWorkspace?: {kind: 'toolbox'; toolbox: import('./application-client').ToolboxView}
        | {kind: NonNullable<HostedStartupRead['fileWorkspace']>; files: import('./navigation').NavigationView['files']}
        | {kind: 'private' | 'entertainment'; navigation: import('./navigation').NavigationView};
    initialNotesNavigation?: import('./navigation').NavigationView;
    flowLibrary: FlowDraft[];
    fileTemplates: Readonly<Record<string, string>>;
}

import type { ApplicationClient } from './application-client';
import type { FlowDraft } from '@nestos/llm-flow/contracts';
import type {StartupReadRequest, StartupReadResult} from './startup-read';

export interface HostedStartupRead {
    read: StartupReadRequest;
    notesRoot?: true;
    workspaceRoot?: 'toolbox' | 'private' | 'entertainment';
    /** Open an authorized file space without listing a hidden sidebar. */
    fileWorkspace?: 'notes' | 'private' | 'entertainment';
    /** Canonical path for an explicit file target. Content stays on the versioned file port. */
    filePath?: string;
    /** Attach the initial file scope to the resumable view stream before the snapshot. */
    observeFiles?: true;
}

export interface HostedApplicationClient extends ApplicationClient {
    deferredCatalogs?: boolean;
    initialView?: import('./open-view').OpenedApplicationView;
    initialRead?: StartupReadResult;
    initialCalendar?: import('../calendar').CalendarView;
    initialWorkspace?: {kind: 'toolbox'; toolbox: import('./application-client').ToolboxView}
        | {kind: NonNullable<HostedStartupRead['fileWorkspace']>; files: import('./navigation').NavigationView['files'];
            metadata?: Pick<import('./navigation').NavigationDirectory, 'revision' | 'node'>}
        | {kind: 'private' | 'entertainment'; navigation: import('./navigation').NavigationView};
    initialNotesNavigation?: import('./navigation').NavigationView;
    releaseInitialFiles?: () => Promise<void>;
    flowLibrary: FlowDraft[];
    fileTemplates: Readonly<Record<string, string>>;
}

import type { ApplicationClient } from './application-client';
import type { FlowDraft } from '@nestos/llm-flow/contracts';
import type {StartupReadRequest, StartupReadResult} from './startup-read';

export interface HostedStartupRead {
    read: StartupReadRequest;
    notesRoot?: true;
    workspaceRoot?: 'toolbox' | 'private' | 'entertainment';
    /** Open an authorized file space without listing a hidden sidebar. */
    fileWorkspace?: 'notes' | 'private' | 'entertainment';
    /** Canonical path for an explicit file target. */
    filePath?: string;
    /** Request an uncached, versioned first read of a small text file. */
    fileText?: true;
    /** Attach the initial file scope to the resumable view stream before the snapshot. */
    observeFiles?: true;
    /** Replay both toolbox sources from the initial inventory read. */
    observeToolbox?: true;
}

export interface HostedFileText {
    kind: 'notes' | 'private';
    path: string;
    text: string;
    revision: string;
}

export interface HostedFileMetadata extends Pick<import('./navigation').NavigationDirectory, 'revision' | 'node'> {
    /** Received separately from the RPC graph, consumed by the first editor read. */
    initialText?: HostedFileText;
}

export interface HostedApplicationClient extends ApplicationClient {
    modules?: import('./module-startup').StartupModules;
    deferredCatalogs?: boolean;
    initialView?: import('./open-view').OpenedApplicationView;
    initialRead?: StartupReadResult;
    initialCalendar?: import('../calendar').CalendarView;
    initialWorkspace?: {kind: 'toolbox'; toolbox: import('./application-client').ToolboxView; observed?: boolean}
        | {kind: NonNullable<HostedStartupRead['fileWorkspace']>; files: import('./navigation').NavigationView['files'];
            metadata?: HostedFileMetadata}
        | {kind: 'private' | 'entertainment'; navigation: import('./navigation').NavigationView};
    initialNotesNavigation?: import('./navigation').NavigationView;
    releaseInitialFiles?: () => Promise<void>;
    flowLibrary: FlowDraft[];
    fileTemplates: Readonly<Record<string, string>>;
}

import type { ApplicationClient } from './application-client';
import type { FlowDraft } from '@nestos/llm-flow/contracts';
import type {StartupReadRequest, StartupReadResult} from './startup-read';

export interface HostedStartupRead {
    read: StartupReadRequest;
    notesRoot?: true;
}

export interface HostedApplicationClient extends ApplicationClient {
    deferredCatalogs?: boolean;
    initialView?: import('./open-view').OpenedApplicationView;
    initialRead?: StartupReadResult;
    initialNotesNavigation?: import('./navigation').NavigationView;
    flowLibrary: FlowDraft[];
    fileTemplates: Readonly<Record<string, string>>;
}

import type {ApplicationServices, ApplicationBackend} from './application-client';
import type {WorkbenchView, SessionEditorInitialData} from './session';

export interface OpenViewRequest {
    tagLanding?: 'list' | 'first';
    modules?: import('./module-startup').StartupSelection;
    incrementalStatuses?: boolean;
    resourceId?: string;
    documents: string[];
    workbench: NonNullable<Parameters<ApplicationBackend['workbenchView']>[0]>;
    branch?: string;
    taskAttachmentKey?: string;
    /** Legacy editors render a separate Flow panel. Omit its initial list when that panel is absent. */
    includeFlowInvocations?: boolean;
    managementSession?: {sidebar: boolean};
    initialPage?: import('./conversation-workbench').WorkbenchOpenRequest['initialPage'];
}
export interface ApplicationViewSources {
    repository: Parameters<Parameters<NonNullable<ApplicationServices['sessionRepository']['subscribe']>>[0]>[0];
    files: Parameters<Parameters<ApplicationServices['sessionFiles']['subscribe']>[0]>[0];
    favorites: undefined;
    kernel: Parameters<Parameters<ApplicationServices['kernel']['kernel']['onChanged']>[0]>[0];
    draft: Parameters<Parameters<ApplicationServices['projects']['drafts']['onPromoted']>[0]>[0];
    mounts: import('./projects').ProjectRemoteMountChange | undefined;
    navigation: import('@nestos/vfs-core').FSEvent;
    conversation: {resourceId: string};
    remoteStatus: {
        projectId: string;
        rows: readonly import('@nestos/cells-driver/harness').HarnessStatusRow[];
        revision?: number;
        /** Non-negative positions reuse baseline rows. Negative positions address new rows via -1-index. */
        delta?: {base: number; order: number[]; observedAt: [number, number][]};
    };
    session: Parameters<Parameters<ApplicationServices['sessionManager']['onEvent']>[0]>[0];
    global: Parameters<Parameters<ApplicationServices['sessionManager']['onGlobalEvent']>[0]>[0];
    applicationEvents: undefined;
    agents: undefined;
    configuration: undefined;
    skills: {sessionId: string};
}
export type ApplicationViewEvent = {[K in keyof ApplicationViewSources]: {
    sequence: number; topic: K; value: ApplicationViewSources[K];
}}[keyof ApplicationViewSources];
export interface ApplicationViewObservation {
    getViewCursor(): number;
    /** Synchronous read model and its cursor; consumers must not mutate the snapshot. */
    getSessionBaseline(): {cursor: number; snapshot: SessionEditorInitialData['snapshot']};
    observeView(after: number, listener: (event: ApplicationViewEvent) => void): Promise<() => void>;
    dispose(): Promise<void>;
}
export interface OpenedApplicationView {
    /** Global event cursor captured before preparing the initial snapshots. */
    eventBaseline?: import('@nestos/vfs-core').EventCursor;
    /** Present when the journal head still matches the opening baseline. */
    initialUnreadNotifications?: number;
    initialTags?: import('./tags').WorkbenchTagPage;
    sharedEventHints?: true;
    conversationWorkbench?: import('./conversation-workbench').ConversationWorkbenchView;
    connectionInterests?: string[];
    documents: Record<string, unknown>;
    workbench: WorkbenchView;
    initial?: SessionEditorInitialData;
    management?: import('./startup-read').StartupReadSection<import('../superadmin').SuperadminOverview>;
    taskAttachmentKey?: string;
    observation: ApplicationViewObservation;
    cursor: number;
    dispose(): Promise<void>;
}

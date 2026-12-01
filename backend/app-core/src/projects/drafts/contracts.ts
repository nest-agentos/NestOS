import type { ProjectDraftPromotion } from '@nestos/app-contracts/services';
export type { ProjectDraftComposer, ProjectDraftPromotion } from '@nestos/app-contracts/services';

export type RemoteDraftTarget = Omit<NonNullable<ProjectDraftPromotion['remote']>, 'nativeSessionId' | 'turnId'>;

export interface ProjectDraftRecord {
    version: 1; id: string; state: 'draft' | 'submitting'; data: string;
    sessionId?: string; submissionId?: string; title?: string;
    attachmentScopeId?: string;
    harnessConnectionId?: string;
    remoteTarget?: RemoteDraftTarget;
    submissionDraftHash?: string;
}
/** Transaction adapter used by project policy; no VFS types cross this port. */
export interface DraftStore {
    readonly remote?: boolean;
    readonly submissionLookupAllowed?: boolean;
    recoverPromotion?(): Promise<ProjectDraftPromotion | undefined>;
    putAttachment(content: ArrayBuffer): Promise<string>;
    readAttachment(id: string): Promise<ArrayBuffer>;
    load(): Promise<ProjectDraftRecord>;
    saveData(data: string): Promise<void>;
    reset(): Promise<void>;
    moveTo?(projectId: string): Promise<void>;
    begin(title: string, remoteTarget?: RemoteDraftTarget, harnessConnectionId?: string, data?: string): Promise<ProjectDraftRecord>;
    promote(remote?: ProjectDraftPromotion['remote']): Promise<ProjectDraftPromotion | undefined>;
    wasPromoted(): Promise<boolean>;
}

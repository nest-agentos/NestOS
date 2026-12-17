import type {SessionMonitorPhase} from '../session/monitor';

export const WORKBENCH_TAG_PAGE_SIZE = 50;
export const RESOURCE_TAGS_DOCUMENT = 'nestos_resource_tags_v1';

export type ProjectTaggedResourceKind = 'session' | 'swarm' | 'dream' | 'file' | 'directory';

export interface WorkbenchTagQuery {
    query: string;
    kind: 'all' | 'session' | 'swarm' | 'dream' | 'file';
    attentionOnly: 'all' | 'attention' | 'running';
    selectedTagId: string;
    /** Optional multi-tag selection; when present, supersedes selectedTagId. */
    selectedTagIds?: string[];
    /** When true, return archived sessions/swarms instead of active ones. */
    archived?: boolean;
    cursor?: string;
    /** Include direct child summaries only if the visible local row is already materialized in this page. */
    expandedSessionKey?: string;
    familyParent?: {projectId: string; path: string};
}

export interface WorkbenchTagRow {
    harnessKind?: string;
    key: string;
    path: string;
    kind: ProjectTaggedResourceKind;
    title: string;
    relativePath?: string;
    projectId: string;
    projectName: string;
    tags: string[];
    phase?: SessionMonitorPhase;
    progress?:string;
    createdAt?: number;
    activityAt: number;
    archived?: boolean;
    children?: WorkbenchTagRow[];
    hasChildren?: boolean;
}

export interface WorkbenchTagPage {
    rows: WorkbenchTagRow[];
    cursor?: string;
    facets?: {projects: Array<{id: string; name: string}>; tags: string[]; pinned: string[]; hasFiles: boolean};
    failures: Array<{projectId: string; code: string}>;
}

export function tagAttention(phase?: SessionMonitorPhase): 'attention' | 'failed' | 'running' | 'idle' {
    if (phase === 'waiting-approval' || phase === 'waiting-input' || phase === 'blocked' || phase === 'waiting') return 'attention';
    return phase === 'failed' || phase === 'running' ? phase : 'idle';
}

export interface ProjectTaggedEntry {
    key: string;
    kind: ProjectTaggedResourceKind;
    path: string;
    title: string;
    relativePath?: string;
    tags: string[];
    updatedAt: number;
}

export interface ProjectTagsSnapshot {
    projectId: string;
    entries: ProjectTaggedEntry[];
}

export type ProjectTagsMutation = {
    projectId: string;
    op: 'set';
    entry: Omit<ProjectTaggedEntry, 'updatedAt'>;
} | {
    projectId: string;
    op: 'batch';
    entries: Array<Omit<ProjectTaggedEntry, 'tags' | 'updatedAt'>>;
    add?: string[];
    remove?: string[];
} | {
    projectId: string;
    op: 'rename';
    from: string;
    to: string;
} | {
    projectId: string;
    op: 'delete';
    tag: string;
};

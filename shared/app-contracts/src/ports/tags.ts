export type ProjectTaggedResourceKind = 'session' | 'swarm' | 'dream' | 'file' | 'directory';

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

import type {ProjectFolder, RecentProjectSession, RoomSummary} from '@nestos/app-contracts/services';
import {roomPath} from '@nestos/app-contracts';
import {t} from '@nestos/common';
import type {TagChipItem, TagChipStatus} from '@nestos/ui-common';
import {projectDreamResource} from './navigation-policy';
import {resourceTagKey, type ResourceTagStore, type TaggedResourceKind} from './resource-tags';
import {monitorPhaseGroup, monitorPhaseLabel} from './session-monitor-status';

export type AttentionLevel = 'attention' | 'failed' | 'running' | 'idle';
export type TagKindFilter = 'all' | 'session' | 'swarm' | 'dream' | 'file';

export interface TaggedWorkbenchEntry {
    key: string;
    path: string;
    kind: TaggedResourceKind;
    title: string;
    relativePath?: string;
    projectId: string;
    projectName: string;
    /** System-derived default tag (e.g. project). Never persisted as user tag. */
    systemTagId: string;
    systemTagLabel: string;
    userTags: string[];
    attention: AttentionLevel;
    statusText?: string;
    progress?:string;
    createdAt?: number;
    activityAt: number;
    archived?: boolean;
    children?: TaggedWorkbenchEntry[];
    hasChildren?: boolean;
}

export interface TagFilterState {
    query: string;
    kind: TagKindFilter;
    attentionOnly: 'all' | 'attention' | 'running';
    selectedTagId: string;
    selectedTagIds?: string[];
    archived?: boolean;
}

export const TAG_ID_ALL = '@all';
export const TAG_ID_ALL_PROJECTS = '@all-projects';
export const TAG_ID_UNTAGGED = '@untagged';
export const projectTagId = (projectId: string): string => `@project:${projectId}`;
export const userTagId = (tag: string): string => `tag:${tag.toLowerCase()}`;

const ATTENTION_RANK: Record<AttentionLevel, number> = {attention: 0, failed: 1, running: 2, idle: 3};

export function attentionFromPhase(phase?: RecentProjectSession['phase']): AttentionLevel {
    if (!phase) return 'idle';
    const group = monitorPhaseGroup(phase);
    if (group === 'attention') return 'attention';
    if (group === 'failed') return 'failed';
    if (group === 'running') return 'running';
    return 'idle';
}

export function buildTaggedEntries(input: {
    projects: readonly ProjectFolder[];
    sessions: readonly RecentProjectSession[];
    roomsByProject: ReadonlyMap<string, readonly RoomSummary[]>;
    showDream: boolean;
    store: ResourceTagStore;
    localStatus?(path: string): {attention?: AttentionLevel; statusText?: string} | undefined;
}): TaggedWorkbenchEntry[] {
    const projectMap = new Map(input.projects.map(project => [project.project.id, project.displayName ?? project.name]));
    const entries: TaggedWorkbenchEntry[] = [];
    for (const session of input.sessions) {
        const ref = resourceTagKey(session.path);
        const projectName = projectMap.get(session.projectId);
        if (!ref || !projectName) continue;
        const local = input.localStatus?.(session.path);
        const phaseAttention = attentionFromPhase(session.phase);
        const attention = local?.attention && ATTENTION_RANK[local.attention] < ATTENTION_RANK[phaseAttention]
            ? local.attention : phaseAttention;
        const statusText = local?.statusText ?? (session.phase && phaseAttention !== 'idle' ? monitorPhaseLabel(session.phase) : undefined);
        entries.push({
            key: ref.key, path: session.path, kind: 'session', title: session.title,
            projectId: session.projectId, projectName,
            systemTagId: projectTagId(session.projectId), systemTagLabel: `#${projectName}`,
            userTags: input.store.getTags(ref.key), attention, statusText, createdAt: session.createdAt, activityAt: session.activityAt || 0,
        });
    }
    for (const [projectId, rooms] of input.roomsByProject) {
        const projectName = projectMap.get(projectId);
        if (!projectName) continue;
        for (const room of rooms) {
            const path = roomPath(projectId, room.id);
            const ref = resourceTagKey(path);
            if (!ref) continue;
            entries.push({
                key: ref.key, path, kind: 'swarm', title: room.title,
                projectId, projectName,
                systemTagId: projectTagId(projectId), systemTagLabel: `#${projectName}`,
                userTags: input.store.getTags(ref.key), attention: 'idle',
                ...(room.archivedAt !== undefined ? {archived: true} : {}),
                createdAt: room.createdAt, activityAt: room.activityAt ?? room.updatedAt ?? room.createdAt ?? 0,
            });
        }
    }
    if (input.showDream) {
        for (const project of input.projects) {
            const projectName = project.displayName ?? project.name;
            const path = projectDreamResource(project.project.id);
            const ref = resourceTagKey(path);
            if (!ref) continue;
            entries.push({
                key: ref.key, path, kind: 'dream', title: `${projectName} · ${t('dream.title')}`,
                projectId: project.project.id, projectName,
                systemTagId: projectTagId(project.project.id), systemTagLabel: `#${projectName}`,
                userTags: input.store.getTags(ref.key), attention: 'idle', activityAt: 0,
            });
        }
    }
    // Opt-in only: files and directories appear only when explicitly tagged by the user.
    for (const file of input.store.taggedFileEntries()) {
        const projectName = projectMap.get(file.projectId);
        if (!projectName || !file.tags.length) continue;
        entries.push({
            key: file.key, path: file.path, kind: file.kind, title: file.title,
            ...(file.relativePath ? {relativePath: file.relativePath} : {}),
            projectId: file.projectId, projectName,
            systemTagId: projectTagId(file.projectId), systemTagLabel: `#${projectName}`,
            userTags: [...file.tags], attention: 'idle', activityAt: file.updatedAt || 0,
        });
    }
    return entries.sort(compareTaggedEntries);
}

export function matchesKindFilter(kind: TaggedResourceKind, filter: TagKindFilter): boolean {
    if (filter === 'all') return true;
    if (filter === 'file') return kind === 'file' || kind === 'directory';
    return kind === filter;
}

export function compareTaggedEntries(a: TaggedWorkbenchEntry, b: TaggedWorkbenchEntry): number {
    const rank = ATTENTION_RANK[a.attention] - ATTENTION_RANK[b.attention];
    if (rank) return rank;
    if (b.activityAt !== a.activityAt) return b.activityAt - a.activityAt;
    return a.title.localeCompare(b.title);
}

export function activeTagIds(state: Pick<TagFilterState, 'selectedTagId' | 'selectedTagIds'>): string[] {
    const raw = state.selectedTagIds !== undefined ? state.selectedTagIds : [state.selectedTagId];
    return [...new Set(raw.filter(id => id && id !== TAG_ID_ALL))];
}

/** Toggles a tag id in multi-select mode: projects OR together, user/untagged tags OR together, project and tag groups AND together. */
export function toggleTagSelection(current: readonly string[], id: string): string[] {
    const next = current.filter(item => item && item !== TAG_ID_ALL && item !== TAG_ID_ALL_PROJECTS);
    if (!id || id === TAG_ID_ALL) return next.filter(item => item.startsWith('@project:'));
    if (id === TAG_ID_ALL_PROJECTS) return next.filter(item => !item.startsWith('@project:'));
    if (next.includes(id)) return next.filter(item => item !== id);
    return [...next, id];
}

/** Inverts selected project tags while preserving user tag and untagged filters. */
export function invertProjectSelection(current: readonly string[], allProjectTagIds: readonly string[]): string[] {
    const others = current.filter(id => id && id !== TAG_ID_ALL && id !== TAG_ID_ALL_PROJECTS && !id.startsWith('@project:'));
    const selected = new Set(current.filter(id => id.startsWith('@project:')));
    const inverted = allProjectTagIds.filter(id => !selected.has(id));
    return inverted.length === allProjectTagIds.length ? others : [...others, ...inverted];
}

export function filterTaggedEntries(entries: readonly TaggedWorkbenchEntry[], state: TagFilterState): TaggedWorkbenchEntry[] {
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const selectedIds = activeTagIds(state);
    return entries.filter(entry => {
        if (Boolean(entry.archived) !== Boolean(state.archived)) return false;
        if (!matchesKindFilter(entry.kind, state.kind)) return false;
        if (state.attentionOnly === 'attention' && entry.attention !== 'attention' && entry.attention !== 'failed') return false;
        if (state.attentionOnly === 'running' && entry.attention !== 'running') return false;
        if (!matchesSelectedTags(entry, selectedIds)) return false;
        if (!tokens.length) return true;
        const haystack = `${entry.title} ${entry.relativePath ?? ''} ${entry.projectName} ${entry.userTags.join(' ')} ${entry.statusText ?? ''}`.toLowerCase();
        return tokens.every(token => haystack.includes(token));
    });
}

function matchesSelectedTags(entry: TaggedWorkbenchEntry, selectedIds: readonly string[]): boolean {
    if (!selectedIds.length) return true;
    const projects = selectedIds.filter(id => id.startsWith('@project:'));
    if (projects.length && !projects.includes(entry.systemTagId)) return false;
    const untagged = selectedIds.includes(TAG_ID_UNTAGGED);
    const userTags = selectedIds.filter(id => id.startsWith('tag:')).map(id => id.slice(4));
    if (!untagged && !userTags.length) return true;
    if (untagged && entry.userTags.length === 0) return true;
    return userTags.some(target => entry.userTags.some(tag => tag.toLowerCase() === target));
}

function mergeChipStatus(current: TagChipStatus | undefined, next: AttentionLevel): TagChipStatus | undefined {
    if (next === 'idle') return current;
    if (current === 'attention' || next === 'attention') return 'attention';
    if (current === 'failed' || next === 'failed') return 'failed';
    return 'running';
}

export function buildTagChips(
    entries: readonly TaggedWorkbenchEntry[],
    store: ResourceTagStore,
    showProjects: boolean,
): {userChips: TagChipItem[]; projectChips: TagChipItem[]; attentionCount: number; runningCount: number} {
    let attentionCount = 0, runningCount = 0, untaggedCount = 0;
    let untaggedStatus: TagChipStatus | undefined;
    const userStats = new Map<string, {label: string; count: number; status?: TagChipStatus}>();
    const projectStats = new Map<string, {label: string; count: number; status?: TagChipStatus}>();
    for (const pinned of store.pinnedTags()) userStats.set(pinned.toLowerCase(), {label: pinned, count: 0});
    for (const entry of entries) {
        if (entry.attention === 'attention' || entry.attention === 'failed') attentionCount++;
        else if (entry.attention === 'running') runningCount++;
        if (!entry.userTags.length) {
            untaggedCount++;
            untaggedStatus = mergeChipStatus(untaggedStatus, entry.attention);
        }
        for (const tag of entry.userTags) {
            const key = tag.toLowerCase();
            const existing = userStats.get(key) ?? {label: tag, count: 0};
            existing.count++;
            existing.status = mergeChipStatus(existing.status, entry.attention);
            userStats.set(key, existing);
        }
        const project = projectStats.get(entry.systemTagId) ?? {label: entry.systemTagLabel, count: 0};
        project.count++;
        project.status = mergeChipStatus(project.status, entry.attention);
        projectStats.set(entry.systemTagId, project);
    }
    const sortedUsers = [...userStats.entries()].sort(([ak, av], [bk, bv]) => {
        const pinDiff = Number(store.isPinned(bv.label)) - Number(store.isPinned(av.label));
        if (pinDiff) return pinDiff;
        if (bv.count !== av.count) return bv.count - av.count;
        return ak.localeCompare(bk);
    });
    const userChips: TagChipItem[] = [
        {id: TAG_ID_ALL, label: t('workbench.tags.all'), count: entries.length},
        ...sortedUsers.map(([, stat]) => ({
            id: userTagId(stat.label), label: store.isPinned(stat.label) ? `★ ${stat.label}` : stat.label,
            count: stat.count, pinned: store.isPinned(stat.label), status: stat.status, title: stat.label,
        })),
        ...(untaggedCount > 0 ? [{id: TAG_ID_UNTAGGED, label: t('workbench.tags.untagged'), count: untaggedCount, status: untaggedStatus}] : []),
    ];
    const projectChips: TagChipItem[] = showProjects
        ? [...projectStats.entries()].sort((a, b) => b[1].count - a[1].count)
            .map(([id, stat]) => ({id, label: stat.label, count: stat.count, system: true, status: stat.status, title: stat.label}))
        : [];
    return {userChips, projectChips, attentionCount, runningCount};
}

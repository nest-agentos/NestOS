import {createModuleLogger, randomUUID} from '@nestos/common';
import {WORKSPACE_PATH, resolveBrowserTarget, roomRoute} from '@nestos/app-contracts';
import type {
    ApplicationBackend,
    ProjectTaggedEntry,
    ProjectTaggedResourceKind,
    ProjectTagsSnapshot,
} from '@nestos/app-contracts/services';
import {RESOURCE_TAGS_DOCUMENT} from '../persistence/documents';
import {isProjectDreamResource, projectIdFromDreamResource} from './navigation-policy';
import {displayRelativePath} from './path-display';

export type TaggedResourceKind = ProjectTaggedResourceKind;

export interface ResourceTagMeta {
    key: string;
    projectId?: string;
    kind: TaggedResourceKind;
    path: string;
    title: string;
    relativePath?: string;
}

export interface ResourceTagsDocument {
    version: 1;
    items: Record<string, string[]>;
    pinned: string[];
}

type TagBackendPort = Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments' | 'readProjectTags' | 'mutateProjectTags'>;
const log = createModuleLogger('workbench-tags');

export function normalizeTagName(raw: string): string {
    return raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 32);
}

export function normalizeTagList(raw: readonly string[]): string[] {
    const seen = new Set<string>(), out: string[] = [];
    for (const entry of raw) {
        const tag = normalizeTagName(entry);
        const key = tag.toLowerCase();
        if (!tag || seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}

/** Map a workbench route/path to a stable tag storage key, or undefined if not taggable. */
export function resourceTagKey(
    path: string,
    options?: {nodeType?: 'file' | 'directory'; projectId?: string},
): {key: string; kind: TaggedResourceKind; relativePath?: string} | undefined {
    if (isProjectDreamResource(path)) {
        return {key: `dream:${projectIdFromDreamResource(path)}`, kind: 'dream'};
    }
    const room = roomRoute(path);
    if (room?.roomId && !room.branchId) return {key: `swarm:${room.projectId}:${room.roomId}`, kind: 'swarm'};
    if (room) return undefined;
    try {
        const target = resolveBrowserTarget(path);
        if (target.kind === 'session') return {key: `session:${target.sessionId}`, kind: 'session'};
        if (target.kind === 'remote' && target.nativeSessionId) return {key: `remote:${path}`, kind: 'session'};
        if (target.kind === 'project-files' && target.path !== WORKSPACE_PATH) {
            const rel = displayRelativePath(target.path);
            if (!rel) return undefined;
            const kind = options?.nodeType === 'directory' ? 'directory' : 'file';
            const prefix = options?.projectId ? `${options.projectId}:` : '';
            return {key: `${kind}:${prefix}${rel}`, kind, relativePath: rel};
        }
    } catch { /* Non-taggable path. */ }
    return undefined;
}

function parseDocument(raw: unknown): ResourceTagsDocument {
    const doc = raw && typeof raw === 'object' ? raw as Partial<ResourceTagsDocument> : {};
    const items: Record<string, string[]> = {};
    if (doc.items && typeof doc.items === 'object') {
        for (const [key, value] of Object.entries(doc.items)) {
            if (!Array.isArray(value)) continue;
            const tags = normalizeTagList(value.filter((item): item is string => typeof item === 'string'));
            if (tags.length) items[key] = tags;
        }
    }
    const pinned = Array.isArray(doc.pinned)
        ? normalizeTagList(doc.pinned.filter((item): item is string => typeof item === 'string')) : [];
    return {version: 1, items, pinned};
}

/**
 * Resource tag store backed by per-project SeqFiles (/var/lib/projects/<id>/tags.seq)
 * when available, with pinned tag preferences in user UI documents and graceful fallback.
 */
export class ResourceTagStore {
    private doc: ResourceTagsDocument = {version: 1, items: {}, pinned: []};
    private readonly projectSnapshots = new Map<string, ProjectTaggedEntry[]>();
    private readonly seqIndex = new Map<string, {projectId: string; entry: ProjectTaggedEntry}>();
    private loaded = false;
    private loading?: Promise<void>;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly backend: TagBackendPort) {}

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    async ensureLoaded(force = false): Promise<void> {
        if (this.loaded && !force) return;
        this.loading ??= this.loadInternal().finally(() => { this.loading = undefined; });
        await this.loading;
    }

    getTags(key: string): string[] {
        const seq = this.seqIndex.get(key);
        if (seq) return [...seq.entry.tags];
        return [...(this.doc.items[key] ?? [])];
    }

    taggedFileEntries(): Array<ProjectTaggedEntry & {projectId: string}> {
        const out: Array<ProjectTaggedEntry & {projectId: string}> = [];
        for (const {projectId, entry} of this.seqIndex.values()) {
            if ((entry.kind === 'file' || entry.kind === 'directory') && entry.tags.length > 0) {
                out.push({...entry, projectId});
            }
        }
        return out;
    }

    commonTags(keys: readonly string[]): string[] {
        return this.tagDistribution(keys).common;
    }

    tagDistribution(keys: readonly string[]): {common: string[]; partial: Array<{tag: string; count: number; total: number}>} {
        const total = keys.length;
        if (!total) return {common: [], partial: []};
        const counts = new Map<string, {label: string; count: number}>();
        for (const key of keys) {
            for (const tag of this.getTags(key)) {
                const lower = tag.toLowerCase();
                const entry = counts.get(lower) ?? {label: tag, count: 0};
                entry.count++;
                counts.set(lower, entry);
            }
        }
        const common: string[] = [];
        const partial: Array<{tag: string; count: number; total: number}> = [];
        for (const {label, count} of counts.values()) {
            if (count === total) common.push(label);
            else partial.push({tag: label, count, total});
        }
        return {common, partial};
    }

    isPinned(tag: string): boolean {
        const lowered = normalizeTagName(tag).toLowerCase();
        return this.doc.pinned.some(item => item.toLowerCase() === lowered);
    }

    pinnedTags(): string[] {
        return [...this.doc.pinned];
    }

    allUserTags(): string[] {
        const seen = new Set<string>(), out: string[] = [];
        const add = (tag: string) => {
            const key = tag.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            out.push(tag);
        };
        for (const tag of this.doc.pinned) add(tag);
        for (const {entry} of this.seqIndex.values()) for (const tag of entry.tags) add(tag);
        for (const tags of Object.values(this.doc.items)) for (const tag of tags) add(tag);
        return out;
    }

    async setTags(key: string, tags: readonly string[], meta?: ResourceTagMeta): Promise<void> {
        await this.ensureLoaded();
        const next = normalizeTagList(tags);
        if (this.backend.mutateProjectTags && meta?.projectId) {
            const snapshot = await this.backend.mutateProjectTags({
                projectId: meta.projectId,
                op: 'set',
                entry: {
                    key, kind: meta.kind, path: meta.path, title: meta.title,
                    ...(meta.relativePath ? {relativePath: meta.relativePath} : {}),
                    tags: next,
                },
            });
            this.applyProjectSnapshot(snapshot);
            const hadLegacyTags = Object.hasOwn(this.doc.items, key);
            delete this.doc.items[key];
            if (hadLegacyTags) await this.persistDoc('tags.set', {tagCount: next.length});
            else this.notify();
            return;
        }
        if (next.length) this.doc.items[key] = next;
        else delete this.doc.items[key];
        await this.persistDoc('tags.set', {tagCount: next.length});
    }

    async updateTagsBatch(
        keys: readonly string[],
        delta: {add?: readonly string[]; remove?: readonly string[]},
        metas?: readonly ResourceTagMeta[],
    ): Promise<void> {
        await this.ensureLoaded();
        const add = normalizeTagList(delta.add ?? []);
        const removeSet = new Set(normalizeTagList(delta.remove ?? []).map(tag => tag.toLowerCase()));
        if (!keys.length || (!add.length && !removeSet.size)) return;
        const metaMap = new Map((metas ?? []).map(item => [item.key, item]));
        const byProject = new Map<string, ResourceTagMeta[]>();
        const fallbackKeys: string[] = [];
        for (const key of keys) {
            const meta = metaMap.get(key);
            if (this.backend.mutateProjectTags && meta?.projectId) {
                byProject.set(meta.projectId, [...(byProject.get(meta.projectId) ?? []), meta]);
            } else {
                fallbackKeys.push(key);
            }
        }
        if (byProject.size && this.backend.mutateProjectTags) {
            const results = await Promise.all([...byProject.entries()].map(([projectId, list]) =>
                this.backend.mutateProjectTags!({
                    projectId, op: 'batch',
                    entries: list.map(item => ({
                        key: item.key, kind: item.kind, path: item.path, title: item.title,
                        ...(item.relativePath ? {relativePath: item.relativePath} : {}),
                    })),
                    add, remove: [...removeSet],
                })));
            for (const snapshot of results) this.applyProjectSnapshot(snapshot);
        }
        if (fallbackKeys.length) {
            for (const key of fallbackKeys) {
                const current = this.doc.items[key] ?? [];
                const next = normalizeTagList([...current.filter(tag => !removeSet.has(tag.toLowerCase())), ...add]);
                if (next.length) this.doc.items[key] = next;
                else delete this.doc.items[key];
            }
            await this.persistDoc('tags.batch', {itemCount: fallbackKeys.length});
        } else {
            this.notify();
        }
    }

    async togglePin(tag: string): Promise<void> {
        await this.ensureLoaded();
        const normalized = normalizeTagName(tag);
        if (!normalized) return;
        const idx = this.doc.pinned.findIndex(item => item.toLowerCase() === normalized.toLowerCase());
        if (idx >= 0) this.doc.pinned.splice(idx, 1);
        else this.doc.pinned.push(normalized);
        await this.persistDoc('tags.pin', {pinnedCount: this.doc.pinned.length});
    }

    async renameTag(from: string, to: string): Promise<void> {
        await this.ensureLoaded();
        const src = normalizeTagName(from).toLowerCase(), dst = normalizeTagName(to);
        if (!src || !dst || src === dst.toLowerCase()) return;
        if (this.backend.mutateProjectTags && this.projectSnapshots.size) {
            const results = await Promise.all([...this.projectSnapshots.keys()].map(projectId =>
                this.backend.mutateProjectTags!({projectId, op: 'rename', from, to: dst})));
            for (const snapshot of results) this.applyProjectSnapshot(snapshot);
        }
        for (const [key, list] of Object.entries(this.doc.items)) {
            if (!list.some(item => item.toLowerCase() === src)) continue;
            this.doc.items[key] = normalizeTagList(list.map(item => item.toLowerCase() === src ? dst : item));
        }
        this.doc.pinned = normalizeTagList(this.doc.pinned.map(item => item.toLowerCase() === src ? dst : item));
        await this.persistDoc('tags.rename', {});
    }

    async deleteTag(tag: string): Promise<void> {
        await this.ensureLoaded();
        const target = normalizeTagName(tag).toLowerCase();
        if (!target) return;
        if (this.backend.mutateProjectTags && this.projectSnapshots.size) {
            const results = await Promise.all([...this.projectSnapshots.keys()].map(projectId =>
                this.backend.mutateProjectTags!({projectId, op: 'delete', tag})));
            for (const snapshot of results) this.applyProjectSnapshot(snapshot);
        }
        for (const [key, list] of Object.entries(this.doc.items)) {
            const filtered = list.filter(item => item.toLowerCase() !== target);
            if (filtered.length) this.doc.items[key] = filtered;
            else delete this.doc.items[key];
        }
        this.doc.pinned = this.doc.pinned.filter(item => item.toLowerCase() !== target);
        await this.persistDoc('tags.delete', {});
    }

    private applyProjectSnapshot(snapshot: ProjectTagsSnapshot): void {
        this.projectSnapshots.set(snapshot.projectId, snapshot.entries);
        this.rebuildSeqIndex();
    }

    private rebuildSeqIndex(): void {
        this.seqIndex.clear();
        for (const [projectId, entries] of this.projectSnapshots) {
            for (const entry of entries) this.seqIndex.set(entry.key, {projectId, entry});
        }
    }

    private notify(): void {
        for (const listener of this.listeners) listener();
    }

    private async loadInternal(): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        try {
            const [values, snapshots] = await Promise.all([
                this.backend.readUiDocuments([RESOURCE_TAGS_DOCUMENT]),
                this.backend.readProjectTags ? this.backend.readProjectTags() : Promise.resolve(undefined),
            ]);
            this.doc = parseDocument(values[RESOURCE_TAGS_DOCUMENT]);
            if (snapshots) {
                this.projectSnapshots.clear();
                for (const snapshot of snapshots) this.projectSnapshots.set(snapshot.projectId, snapshot.entries);
                this.rebuildSeqIndex();
            }
            this.loaded = true;
            log.debug('tags.load', {operationId, stage: 'read', result: 'success',
                projectCount: this.projectSnapshots.size, seqEntryCount: this.seqIndex.size,
                durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            log.warn('tags.load', {operationId, stage: 'read', result: 'failure',
                code: (error as {code?: string})?.code ?? 'TAG_READ_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private async persistDoc(operation: string, extra: Record<string, unknown>): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        try {
            await this.backend.writeUiDocuments({[RESOURCE_TAGS_DOCUMENT]: this.doc});
            log.info(operation, {operationId, stage: 'write', result: 'success', ...extra,
                durationMs: Math.round(performance.now() - started)});
            this.notify();
        } catch (error) {
            log.warn(operation, {operationId, stage: 'write', result: 'failure',
                code: (error as {code?: string})?.code ?? 'TAG_WRITE_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
}

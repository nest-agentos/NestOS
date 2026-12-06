import {createModuleLogger, randomUUID} from '@nestos/common';
import {resolveBrowserTarget, roomRoute} from '@nestos/app-contracts';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {RESOURCE_TAGS_DOCUMENT} from '../persistence/documents';
import {isProjectDreamResource, projectIdFromDreamResource} from './navigation-policy';

export type TaggedResourceKind = 'session' | 'swarm' | 'dream';

export interface ResourceTagsDocument {
    version: 1;
    /** User-defined tags keyed by stable resource identity. */
    items: Record<string, string[]>;
    /** Pinned user tag names shown first in the Tags sidebar. */
    pinned: string[];
}

type DocumentPort = Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'>;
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
export function resourceTagKey(path: string): {key: string; kind: TaggedResourceKind} | undefined {
    if (isProjectDreamResource(path)) {
        return {key: `dream:${projectIdFromDreamResource(path)}`, kind: 'dream'};
    }
    const room = roomRoute(path);
    if (room?.roomId) return {key: `swarm:${room.projectId}:${room.roomId}`, kind: 'swarm'};
    if (room) return undefined;
    try {
        const target = resolveBrowserTarget(path);
        if (target.kind === 'session') return {key: `session:${target.sessionId}`, kind: 'session'};
        if (target.kind === 'remote' && target.nativeSessionId) return {key: `remote:${path}`, kind: 'session'};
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

/** Host-backed store for user tags on sessions, swarms, and dreams. */
export class ResourceTagStore {
    private doc: ResourceTagsDocument = {version: 1, items: {}, pinned: []};
    private loaded = false;
    private loading?: Promise<void>;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly backend: DocumentPort) {}

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    async ensureLoaded(): Promise<void> {
        if (this.loaded) return;
        this.loading ??= this.loadInternal().finally(() => { this.loading = undefined; });
        await this.loading;
    }

    getTags(key: string): string[] {
        return [...(this.doc.items[key] ?? [])];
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

    async updateTagsBatch(keys: readonly string[], delta: {add?: readonly string[]; remove?: readonly string[]}): Promise<void> {
        await this.ensureLoaded();
        const add = normalizeTagList(delta.add ?? []);
        const removeSet = new Set(normalizeTagList(delta.remove ?? []).map(tag => tag.toLowerCase()));
        if (!keys.length || (!add.length && !removeSet.size)) return;
        for (const key of keys) {
            const current = this.doc.items[key] ?? [];
            const next = normalizeTagList([...current.filter(tag => !removeSet.has(tag.toLowerCase())), ...add]);
            if (next.length) this.doc.items[key] = next;
            else delete this.doc.items[key];
        }
        await this.persist('tags.batch', {itemCount: keys.length, addedCount: add.length, removedCount: removeSet.size});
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
        for (const tags of Object.values(this.doc.items)) for (const tag of tags) add(tag);
        return out;
    }

    async setTags(key: string, tags: readonly string[]): Promise<void> {
        await this.ensureLoaded();
        const next = normalizeTagList(tags);
        if (next.length) this.doc.items[key] = next;
        else delete this.doc.items[key];
        await this.persist('tags.set', {tagCount: next.length});
    }

    async togglePin(tag: string): Promise<void> {
        await this.ensureLoaded();
        const normalized = normalizeTagName(tag);
        if (!normalized) return;
        const idx = this.doc.pinned.findIndex(item => item.toLowerCase() === normalized.toLowerCase());
        if (idx >= 0) this.doc.pinned.splice(idx, 1);
        else this.doc.pinned.push(normalized);
        await this.persist('tags.pin', {pinnedCount: this.doc.pinned.length});
    }

    async renameTag(from: string, to: string): Promise<void> {
        await this.ensureLoaded();
        const src = normalizeTagName(from).toLowerCase(), dst = normalizeTagName(to);
        if (!src || !dst || src === dst.toLowerCase()) return;
        for (const [key, list] of Object.entries(this.doc.items)) {
            if (!list.some(item => item.toLowerCase() === src)) continue;
            this.doc.items[key] = normalizeTagList(list.map(item => item.toLowerCase() === src ? dst : item));
        }
        this.doc.pinned = normalizeTagList(this.doc.pinned.map(item => item.toLowerCase() === src ? dst : item));
        await this.persist('tags.rename', {});
    }

    async deleteTag(tag: string): Promise<void> {
        await this.ensureLoaded();
        const target = normalizeTagName(tag).toLowerCase();
        if (!target) return;
        for (const [key, list] of Object.entries(this.doc.items)) {
            const filtered = list.filter(item => item.toLowerCase() !== target);
            if (filtered.length) this.doc.items[key] = filtered;
            else delete this.doc.items[key];
        }
        this.doc.pinned = this.doc.pinned.filter(item => item.toLowerCase() !== target);
        await this.persist('tags.delete', {});
    }

    private async loadInternal(): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        try {
            const values = await this.backend.readUiDocuments([RESOURCE_TAGS_DOCUMENT]);
            this.doc = parseDocument(values[RESOURCE_TAGS_DOCUMENT]);
            this.loaded = true;
            log.debug('tags.load', {operationId, stage: 'read', result: 'success',
                itemCount: Object.keys(this.doc.items).length, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            log.warn('tags.load', {operationId, stage: 'read', result: 'failure',
                code: (error as {code?: string})?.code ?? 'TAG_READ_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private async persist(operation: string, extra: Record<string, unknown>): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        try {
            await this.backend.writeUiDocuments({[RESOURCE_TAGS_DOCUMENT]: this.doc});
            log.info(operation, {operationId, stage: 'write', result: 'success', ...extra,
                durationMs: Math.round(performance.now() - started)});
            for (const listener of this.listeners) listener();
        } catch (error) {
            log.warn(operation, {operationId, stage: 'write', result: 'failure',
                code: (error as {code?: string})?.code ?? 'TAG_WRITE_FAILED', durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
}

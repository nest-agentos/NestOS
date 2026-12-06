import {FSError, type IFileSystem} from '@nestos/vfs-core';
import type {
    ProjectTaggedEntry,
    ProjectTaggedResourceKind,
    ProjectTagsMutation,
    ProjectTagsSnapshot,
} from '@nestos/app-contracts/services';

const FILE_NAME = 'tags.seq';
const MAX_TAGGED_ENTRIES = 2000;
const VALID_KINDS = new Set<ProjectTaggedResourceKind>(['session', 'swarm', 'dream', 'file', 'directory']);

function normalizeTag(raw: string): string {
    return raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, 32);
}

function normalizeTags(raw: readonly string[]): string[] {
    const seen = new Set<string>(), out: string[] = [];
    for (const entry of raw) {
        const tag = normalizeTag(entry);
        const key = tag.toLowerCase();
        if (!tag || seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}

function decodeEntries(raw: string | null | undefined): ProjectTaggedEntry[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const out: ProjectTaggedEntry[] = [];
        for (const item of parsed) {
            if (!item || typeof item !== 'object') continue;
            const entry = item as Partial<ProjectTaggedEntry>;
            if (typeof entry.key !== 'string' || !entry.key || typeof entry.path !== 'string' || !entry.path) continue;
            if (!entry.kind || !VALID_KINDS.has(entry.kind)) continue;
            const tags = Array.isArray(entry.tags)
                ? normalizeTags(entry.tags.filter((t): t is string => typeof t === 'string')) : [];
            if (!tags.length) continue;
            out.push({
                key: entry.key,
                kind: entry.kind,
                path: entry.path,
                title: typeof entry.title === 'string' && entry.title ? entry.title : entry.path,
                ...(typeof entry.relativePath === 'string' && entry.relativePath ? {relativePath: entry.relativePath} : {}),
                tags,
                updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
            });
        }
        return out;
    } catch {
        return [];
    }
}

function applyMutation(previous: readonly ProjectTaggedEntry[], mutation: ProjectTagsMutation, now: number): ProjectTaggedEntry[] {
    const map = new Map(previous.map(entry => [entry.key, {...entry, tags: [...entry.tags]}]));
    if (mutation.op === 'set') {
        const tags = normalizeTags(mutation.entry.tags);
        if (tags.length) map.set(mutation.entry.key, {...mutation.entry, tags, updatedAt: now});
        else map.delete(mutation.entry.key);
    } else if (mutation.op === 'batch') {
        const add = normalizeTags(mutation.add ?? []);
        const remove = new Set(normalizeTags(mutation.remove ?? []).map(tag => tag.toLowerCase()));
        for (const meta of mutation.entries) {
            const current = map.get(meta.key);
            const next = normalizeTags([...(current?.tags ?? []).filter(tag => !remove.has(tag.toLowerCase())), ...add]);
            if (next.length) map.set(meta.key, {...meta, tags: next, updatedAt: now});
            else map.delete(meta.key);
        }
    } else if (mutation.op === 'rename') {
        const src = normalizeTag(mutation.from).toLowerCase(), dst = normalizeTag(mutation.to);
        if (src && dst && src !== dst.toLowerCase()) {
            for (const entry of map.values()) {
                if (!entry.tags.some(tag => tag.toLowerCase() === src)) continue;
                entry.tags = normalizeTags(entry.tags.map(tag => tag.toLowerCase() === src ? dst : tag));
                entry.updatedAt = now;
            }
        }
    } else if (mutation.op === 'delete') {
        const target = normalizeTag(mutation.tag).toLowerCase();
        if (target) {
            for (const [key, entry] of map) {
                const next = entry.tags.filter(tag => tag.toLowerCase() !== target);
                if (next.length) { entry.tags = next; entry.updatedAt = now; }
                else map.delete(key);
            }
        }
    }
    return [...map.values()];
}

/** Per-project atomic SeqFile tag store (/var/lib/projects/<projectId>/tags.seq). */
export class SeqProjectTagStore {
    constructor(private readonly fs: IFileSystem) {}

    async read(projectId: string): Promise<ProjectTagsSnapshot> {
        const path = this.path(projectId);
        if (!await this.fs.driver.exists(path)) return {projectId, entries: []};
        const entries = decodeEntries(await this.fs.meta.seq!.getEntry(path, 'items'));
        return {projectId, entries};
    }

    async readMany(projectIds: readonly string[]): Promise<ProjectTagsSnapshot[]> {
        return Promise.all(projectIds.map(id => this.read(id)));
    }

    async mutate(mutation: ProjectTagsMutation): Promise<ProjectTagsSnapshot> {
        const path = this.path(mutation.projectId);
        const now = Date.now();
        if (!await this.fs.driver.exists(path)) {
            if (!applyMutation([], mutation, now).length) return {projectId: mutation.projectId, entries: []};
            await this.create(mutation.projectId);
        }
        let nextEntries: ProjectTaggedEntry[] = [];
        await this.fs.meta.seq!.transaction!(async tx => {
            const previous = decodeEntries(await tx.getEntry(path, 'items'));
            nextEntries = applyMutation(previous, mutation, now);
            if (nextEntries.length > MAX_TAGGED_ENTRIES) {
                throw new FSError('ENOSPC', 'Project tag entry limit reached');
            }
            const encoded = JSON.stringify(nextEntries);
            if (encoded !== JSON.stringify(previous)) await tx.setEntry(path, 'items', encoded);
        });
        return {projectId: mutation.projectId, entries: nextEntries};
    }

    private async create(projectId: string): Promise<void> {
        try {
            await this.fs.driver.createFile({parentPath: this.directory(projectId), name: FILE_NAME, type: 'seqfile', recursive: true});
        } catch (error) {
            if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error;
        }
    }

    private directory(projectId: string): string {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) throw new FSError('EINVAL', 'Invalid project identity');
        return `/var/lib/projects/${projectId}`;
    }

    private path(projectId: string): string {
        return `${this.directory(projectId)}/${FILE_NAME}`;
    }
}

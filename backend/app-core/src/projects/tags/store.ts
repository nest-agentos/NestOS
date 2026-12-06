import {FSError, type IFileSystem, type ISeqFileReadTransaction, type ISeqFileTransaction} from '@nestos/vfs-core';
import type {SeqKeyPage} from '@nestos/vfs-core/seq';
import {mapConcurrent} from '../../utils/map-concurrent';
import type {
    ProjectTaggedEntry,
    ProjectTaggedResourceKind,
    ProjectTagsMutation,
    ProjectTagsSnapshot,
} from '@nestos/app-contracts/services';

const FILE_NAME = 'tags.seq';
const RESOURCE_PREFIX = 'resource/';
const TAG_PREFIX = 'tag/';
const FILE_PREFIX = 'file/';
const VERSION_KEY = 'version';
const resourceKey = (key: string) => RESOURCE_PREFIX + encodeURIComponent(key);
const tagKey = (tag: string) => TAG_PREFIX + encodeURIComponent(tag.toLowerCase());
const isFile = (entry: ProjectTaggedEntry) => entry.kind === 'file' || entry.kind === 'directory';

export function taggedFileOrderKey(entry: ProjectTaggedEntry) {
    const time = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(entry.updatedAt)));
    return `${FILE_PREFIX}${String(Number.MAX_SAFE_INTEGER - time).padStart(16, '0')}/${encodeURIComponent(entry.key)}`;
}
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
        const entries = await this.readAt(path, tx => readResources(tx, path));
        return {projectId, entries};
    }

    async readMany(projectIds: readonly string[]): Promise<ProjectTagsSnapshot[]> {
        return mapConcurrent(projectIds, 4, id => this.read(id));
    }

    async reader(projectId: string): Promise<ProjectTagReader> {
        const path = this.path(projectId), seq = this.fs.meta.seq!;
        if (!await this.fs.driver.exists(path)) return memoryReader([]);
        const version = await seq.getEntry(path, VERSION_KEY);
        if (version === null) return this.readAt(path, async tx => {
            if (await tx.getEntry(path, VERSION_KEY) === null) return memoryReader(decodeEntries(await tx.getEntry(path, 'items')));
            return this.indexedReader(path);
        });
        if (version !== '2') throw new FSError('EIO', 'Unknown project tag schema');
        return this.indexedReader(path);
    }

    private indexedReader(path: string): ProjectTagReader {
        return {
            tags: async keys => new Map((await readResourceKeys(this.fs.meta.seq!, path, keys)).map(entry => [entry.key, entry.tags])),
            catalog: () => this.readAt(path, tx => readCatalog(tx, path)),
            files: (after, limit) => this.readAt(path, tx => readFiles(tx, path, after, limit)),
        };
    }

    private readAt<T>(path: string, read: (tx: ISeqFileReadTransaction) => Promise<T>): Promise<T> {
        const seq = this.fs.meta.seq!;
        return seq.readTransaction ? seq.readTransaction(read, path) : seq.transaction!(read);
    }

    async mutate(mutation: ProjectTagsMutation): Promise<ProjectTagsSnapshot> {
        const path = this.path(mutation.projectId);
        const now = Date.now();
        if (!await this.fs.driver.exists(path)) {
            if (!applyMutation([], mutation, now).length) return {projectId: mutation.projectId, entries: []};
            await this.create(mutation.projectId);
        }
        const nextEntries = await this.fs.meta.seq!.transaction!(async tx => {
            await migrate(tx, path);
            const previous = await readResources(tx, path, mutationKeys(mutation));
            const next = applyMutation(previous, mutation, now);
            await updateResources(tx, path, previous, next);
            return readResources(tx, path);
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

export interface ProjectTagReader {
    tags(keys: string[]): Promise<Map<string, string[]>>;
    catalog(): Promise<{tags: string[]; hasFiles: boolean}>;
    files(after: string | undefined, limit: number): Promise<{entries: ProjectTaggedEntry[]; nextCursor?: string}>;
}

function mutationKeys(mutation: ProjectTagsMutation): string[] | undefined {
    if (mutation.op === 'set') return [mutation.entry.key];
    if (mutation.op === 'batch') return [...new Set(mutation.entries.map(entry => entry.key))];
}

async function readResourceKeys(tx: Pick<ISeqFileReadTransaction, 'getEntries'>, path: string, keys: string[]) {
    if (!keys.length) return [];
    const found = await tx.getEntries(path, keys.map(resourceKey));
    return Object.values(found).map(raw => JSON.parse(raw) as ProjectTaggedEntry);
}

async function readResources(tx: ISeqFileReadTransaction, path: string, keys?: string[]): Promise<ProjectTaggedEntry[]> {
    const version = await tx.getEntry(path, VERSION_KEY);
    if (version === null) return decodeEntries(await tx.getEntry(path, 'items'));
    if (version !== '2') throw new FSError('EIO', 'Unknown project tag schema');
    if (keys) return readResourceKeys(tx, path, keys);
    const entries: ProjectTaggedEntry[] = [];
    await tx.walkEntries(path, row => {entries.push(JSON.parse(row.value)); return true;}, {keyPrefix: RESOURCE_PREFIX, order: 'key'});
    return entries;
}

async function migrate(tx: ISeqFileTransaction, path: string): Promise<void> {
    const version = await tx.getEntry(path, VERSION_KEY);
    if (version === '2') return;
    if (version !== null) throw new FSError('EIO', 'Unknown project tag schema');
    await updateResources(tx, path, [], decodeEntries(await tx.getEntry(path, 'items')));
    await tx.setEntry(path, VERSION_KEY, '2');
    await tx.deleteEntry(path, 'items');
}

interface TagCount {label: string; count: number}

async function updateResources(tx: ISeqFileTransaction, path: string, previous: ProjectTaggedEntry[], next: ProjectTaggedEntry[]): Promise<void> {
    const prior = new Map(previous.map(entry => [entry.key, entry])), current = new Map(next.map(entry => [entry.key, entry]));
    const counts = new Map<string, TagCount>();
    for (const key of new Set([...prior.keys(), ...current.keys()])) {
        const before = prior.get(key), after = current.get(key);
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        if (before && isFile(before)) await tx.deleteEntry(path, taggedFileOrderKey(before));
        if (after && isFile(after)) await tx.setEntry(path, taggedFileOrderKey(after), after.key);
        if (after) await tx.setEntry(path, resourceKey(key), JSON.stringify(after));
        else await tx.deleteEntry(path, resourceKey(key));
        for (const tag of before?.tags ?? []) countTag(counts, tag, -1);
        for (const tag of after?.tags ?? []) countTag(counts, tag, 1);
    }
    for (const [key, change] of counts) if (change.count) await updateCount(tx, path, key, change);
}

function countTag(counts: Map<string, TagCount>, label: string, amount: number) {
    const key = tagKey(label), count = (counts.get(key)?.count ?? 0) + amount;
    counts.set(key, {label, count});
}

async function updateCount(tx: ISeqFileTransaction, path: string, key: string, change: TagCount) {
    const previous = JSON.parse(await tx.getEntry(path, key) ?? 'null') as TagCount | null;
    const count = (previous?.count ?? 0) + change.count;
    if (count > 0) await tx.setEntry(path, key, JSON.stringify({label: previous?.label ?? change.label, count}));
    else await tx.deleteEntry(path, key);
}

async function readCatalog(tx: ISeqFileReadTransaction, path: string) {
    const tags: string[] = [];
    await tx.walkEntries(path, row => {tags.push((JSON.parse(row.value) as TagCount).label); return true;}, {keyPrefix: TAG_PREFIX, order: 'key'});
    const files = await readFileKeys(tx, path, undefined, 1);
    return {tags, hasFiles: files.keys.length > 0};
}

async function readFiles(tx: ISeqFileReadTransaction, path: string, after: string | undefined, limit: number) {
    if (after !== undefined && !after.startsWith(FILE_PREFIX)) throw new FSError('EINVAL', 'Invalid file tag cursor');
    const page = await readFileKeys(tx, path, after, limit);
    const fileRecords = await tx.getEntries(path, page.keys);
    const keys = page.keys.map(key => fileRecords[key]!);
    if (keys.some(key => typeof key !== 'string')) throw new FSError('EIO', 'Missing file tag key in snapshot');
    const found = new Map((await readResourceKeys(tx, path, keys)).map(entry => [entry.key, entry]));
    const entries = keys.map(key => found.get(key));
    if (entries.some(entry => !entry)) throw new FSError('EIO', 'Missing indexed file tag');
    return {entries: entries as ProjectTaggedEntry[], nextCursor: page.next};
}

async function readFileKeys(tx: ISeqFileReadTransaction, path: string, after: string | undefined, limit: number): Promise<SeqKeyPage> {
    const query = {keyPrefix: FILE_PREFIX, after, limit};
    if (tx.keyPages && tx.ioctl) return await tx.ioctl(path, 'seq.keys.page.v1', query) as SeqKeyPage;
    const keys: string[] = [];
    await tx.walkEntries(path, row => {keys.push(row.key); return true;}, {...query, order: 'key', limit: limit + 1});
    return {keys: keys.slice(0, limit), next: keys.length > limit ? keys[limit - 1] : undefined};
}

function memoryReader(entries: ProjectTaggedEntry[]): ProjectTagReader {
    const byKey = new Map(entries.map(entry => [entry.key, entry.tags]));
    const files = entries.filter(isFile).map(entry => ({entry, key: taggedFileOrderKey(entry)})).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return {
        tags: async keys => new Map(keys.flatMap(key => byKey.has(key) ? [[key, byKey.get(key)!] as const] : [])),
        catalog: async () => ({tags: [...new Set(entries.flatMap(entry => entry.tags))], hasFiles: files.length > 0}),
        files: async (after, limit) => {
            const selected = files.filter(row => !after || row.key > after).slice(0, limit + 1);
            return {entries: selected.slice(0, limit).map(row => row.entry), nextCursor: selected[limit] && selected[limit - 1]!.key};
        },
    };
}

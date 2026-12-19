import {FSError, type IFileSystem, type ISeqFileReadTransaction, type ISeqFileTransaction} from '@nestos/vfs-core';
import type {SeqKeyPage} from '@nestos/vfs-core/seq';
import {mapConcurrent} from '../../utils/map-concurrent';
import type {
    ProjectTaggedEntry,
    ProjectTagsMutation,
    ProjectTagsSnapshot,
} from '@nestos/app-contracts/services';

const FILE_NAME = 'tags.seq';
const SCHEMA_VERSION = '3';
const RESOURCE_PREFIX = 'resource/';
const TAG_PREFIX = 'tag/';
const BY_TAG_PREFIX = 'by-tag/';
const FILE_PREFIX = 'file/';
const VERSION_KEY = 'version';
const NAVIGATION = 'navigation/1';
type TagNavigation = {tags:string[]; hasFiles:boolean; labels?:[string,string[]][]};

const resourceKey = (key: string) => RESOURCE_PREFIX + encodeURIComponent(key);
const tagKey = (tag: string) => TAG_PREFIX + encodeURIComponent(tag.toLowerCase());
const byTagPrefix = (tag: string) => `${BY_TAG_PREFIX}${encodeURIComponent(tag.toLowerCase())}/`;
const byTagKey = (tag: string, key: string) => byTagPrefix(tag) + encodeURIComponent(key);
const isFile = (entry: ProjectTaggedEntry) => entry.kind === 'file' || entry.kind === 'directory';

export function taggedFileOrderKey(entry: ProjectTaggedEntry) {
    const time = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(entry.updatedAt)));
    return `${FILE_PREFIX}${String(Number.MAX_SAFE_INTEGER - time).padStart(16, '0')}/${encodeURIComponent(entry.key)}`;
}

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

export interface ProjectTagReader {
    tags(keys: string[]): Promise<Map<string, string[]>>;
    byTags(tags: readonly string[]): Promise<ProjectTaggedEntry[]>;
    catalog(): Promise<{tags: string[]; hasFiles: boolean}>;
    files(after: string | undefined, limit: number): Promise<{entries: ProjectTaggedEntry[]; nextCursor?: string}>;
}

/** Per-project atomic SeqFile tag store v3 (/var/lib/projects/<projectId>/tags.seq) with inverted tag index. */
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

    private async headers(ids: string[]) {
        const paths = ids.map(id => this.path(id));
        const values = await this.fs.meta.seq!.getEntriesMany(paths.flatMap(fileIdOrPath =>
            [VERSION_KEY, NAVIGATION].map(key => ({fileIdOrPath, key}))));
        return paths.map((path,i) => ({path, id:ids[i]!, version:values[i*2], raw:values[i*2+1]}));
    }

    async migrateNavigation(ids: string[]) {
        for (const {path,version,raw} of await this.headers(ids)) {
            if (version !== SCHEMA_VERSION || raw) continue;
            await this.fs.meta.seq!.transaction!(async tx => {
                if (!await tx.getEntry(path,NAVIGATION)) await writeNavigation(tx,path,await readResources(tx,path));
            });
        }
    }

    async navigationReaders(ids: string[]) {
        const readers = new Map<string, ProjectTagReader>();
        for (const {path,id,version,raw} of await this.headers(ids)) {
            if (version === null && raw === null) readers.set(id,emptyReader());
            if (version !== SCHEMA_VERSION || !raw) continue;
            const {tags,hasFiles,labels} = JSON.parse(raw) as TagNavigation;
            const reader = this.liveReader(path);
            const index = labels && new Map(labels);
            readers.set(id, {...reader, catalog: async () => ({tags,hasFiles}),
                files: hasFiles ? reader.files : emptyReader().files,
                tags: !index ? reader.tags : async keys => new Map(keys.flatMap(key =>
                    index.has(key) ? [[key,index.get(key)!] as const] : []))});
        }
        return readers;
    }

    async reader(projectId: string): Promise<ProjectTagReader> {
        const path = this.path(projectId), seq = this.fs.meta.seq!;
        if (!await this.fs.driver.exists(path)) return emptyReader();
        const version = await seq.getEntry(path, VERSION_KEY);
        if (version !== SCHEMA_VERSION) throw new FSError('EIO', 'Unsupported project tag schema');
        return this.liveReader(path);
    }

    private liveReader(path:string):ProjectTagReader {
        const seq = this.fs.meta.seq!;
        return {
            tags: async keys => new Map((await readResourceKeys(seq, path, keys)).map(entry => [entry.key, entry.tags])),
            byTags: tags => this.readAt(path, tx => readByTags(tx, path, tags)),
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
            await ensureSchemaV3(tx, path);
            const targetKeys = await affectedKeys(tx, path, mutation);
            const previous = targetKeys.length ? await readResourceKeys(tx, path, targetKeys) : [];
            const next = applyMutation(previous, mutation, now);
            await updateResources(tx, path, previous, next);
            const entries = await readResources(tx,path);
            await writeNavigation(tx,path,entries);
            return entries;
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

async function ensureSchemaV3(tx: ISeqFileTransaction, path: string): Promise<void> {
    const version = await tx.getEntry(path, VERSION_KEY);
    if (version === SCHEMA_VERSION) return;
    if (version === null) { await tx.setEntry(path, VERSION_KEY, SCHEMA_VERSION); return; }
    throw new FSError('EIO', 'Unsupported project tag schema');
}

async function affectedKeys(tx: ISeqFileReadTransaction, path: string, mutation: ProjectTagsMutation): Promise<string[]> {
    if (mutation.op === 'set') return [mutation.entry.key];
    if (mutation.op === 'batch') return [...new Set(mutation.entries.map(entry => entry.key))];
    const tag = normalizeTag(mutation.op === 'rename' ? mutation.from : mutation.tag);
    return tag ? readTagResourceKeys(tx, path, [tag]) : [];
}

async function readTagResourceKeys(tx: ISeqFileReadTransaction, path: string, tags: readonly string[]): Promise<string[]> {
    const keys = new Set<string>();
    for (const raw of tags) {
        const tag = normalizeTag(raw);
        if (!tag) continue;
        await tx.walkEntries(path, row => { keys.add(row.value); return true; }, {keyPrefix: byTagPrefix(tag), order: 'key'});
    }
    return [...keys];
}

async function readByTags(tx: ISeqFileReadTransaction, path: string, tags: readonly string[]): Promise<ProjectTaggedEntry[]> {
    const keys = await readTagResourceKeys(tx, path, tags);
    return readResourceKeys(tx, path, keys);
}

async function readResourceKeys(tx: Pick<ISeqFileReadTransaction, 'getEntries'>, path: string, keys: string[]): Promise<ProjectTaggedEntry[]> {
    if (!keys.length) return [];
    const found = await tx.getEntries(path, keys.map(resourceKey));
    return Object.values(found).map(raw => JSON.parse(raw) as ProjectTaggedEntry);
}

async function readResources(tx: ISeqFileReadTransaction, path: string): Promise<ProjectTaggedEntry[]> {
    const version = await tx.getEntry(path, VERSION_KEY);
    if (version !== SCHEMA_VERSION) throw new FSError('EIO', 'Unsupported project tag schema');
    const entries: ProjectTaggedEntry[] = [];
    await tx.walkEntries(path, row => { entries.push(JSON.parse(row.value)); return true; }, {keyPrefix: RESOURCE_PREFIX, order: 'key'});
    return entries;
}

interface TagCount {label: string; count: number}

async function updateResources(tx: ISeqFileTransaction, path: string, previous: ProjectTaggedEntry[], next: ProjectTaggedEntry[]): Promise<void> {
    const prior = new Map(previous.map(entry => [entry.key, entry])), current = new Map(next.map(entry => [entry.key, entry]));
    const counts = new Map<string, TagCount>();
    for (const key of new Set([...prior.keys(), ...current.keys()])) {
        const before = prior.get(key), after = current.get(key);
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        await updateEntryIndexes(tx, path, key, before, after, counts);
    }
    for (const [key, change] of counts) if (change.count) await updateCount(tx, path, key, change);
}

async function updateEntryIndexes(
    tx: ISeqFileTransaction, path: string, key: string,
    before: ProjectTaggedEntry | undefined, after: ProjectTaggedEntry | undefined, counts: Map<string, TagCount>,
): Promise<void> {
    if (before && isFile(before)) await tx.deleteEntry(path, taggedFileOrderKey(before));
    if (after && isFile(after)) await tx.setEntry(path, taggedFileOrderKey(after), after.key);
    const beforeSet = new Map((before?.tags ?? []).map(tag => [tag.toLowerCase(), tag]));
    const afterSet = new Map((after?.tags ?? []).map(tag => [tag.toLowerCase(), tag]));
    for (const [lower, tag] of beforeSet) {
        if (!afterSet.has(lower)) { await tx.deleteEntry(path, byTagKey(tag, key)); countTag(counts, tag, -1); }
    }
    for (const [lower, tag] of afterSet) {
        if (!beforeSet.has(lower)) { await tx.setEntry(path, byTagKey(tag, key), key); countTag(counts, tag, 1); }
    }
    if (after) await tx.setEntry(path, resourceKey(key), JSON.stringify(after));
    else await tx.deleteEntry(path, resourceKey(key));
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
    await tx.walkEntries(path, row => { tags.push((JSON.parse(row.value) as TagCount).label); return true; }, {keyPrefix: TAG_PREFIX, order: 'key'});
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
    await tx.walkEntries(path, row => { keys.push(row.key); return true; }, {...query, order: 'key', limit: limit + 1});
    return {keys: keys.slice(0, limit), next: keys.length > limit ? keys[limit - 1] : undefined};
}

function emptyReader(): ProjectTagReader {
    return {
        tags: async () => new Map(),
        byTags: async () => [],
        catalog: async () => ({tags: [], hasFiles: false}),
        files: async () => ({entries: []}),
    };
}

async function writeNavigation(tx:ISeqFileTransaction, path:string, entries:ProjectTaggedEntry[]) {
    const navigation:TagNavigation = await readCatalog(tx,path);
    if (entries.length <= 64) {
        const labels = entries.filter(entry => !isFile(entry)).map(({key,tags}):[string,string[]] => [key,tags]);
        if (JSON.stringify(labels).length <= 8192) navigation.labels = labels;
    }
    await tx.setEntry(path,NAVIGATION,JSON.stringify(navigation));
}

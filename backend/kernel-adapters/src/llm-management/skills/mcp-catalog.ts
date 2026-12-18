import type {Client} from '@modelcontextprotocol/client';

export type CatalogKind = 'resources' | 'prompts' | 'templates';
export interface CatalogQuery {kind: CatalogKind; offset: number; limit: number; signal?: AbortSignal}
const encoder = new TextEncoder();
const size = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const MAX_BYTES = 8192;
type Entry = Record<string, unknown>;

function summary(entry: Entry, kind: CatalogKind) {
    const key = kind === 'resources' ? 'uri' : kind === 'templates' ? 'uriTemplate' : 'name';
    const value = { [key]: entry[key], name: entry.name, mimeType: entry.mimeType, size: entry.size,
        description: typeof entry.description === 'string' ? entry.description.slice(0, 256) : undefined,
        arguments: Array.isArray(entry.arguments) ? entry.arguments.map(({name, required}) => ({name, required})) : undefined };
    if (size(value) < MAX_BYTES - 128) return value;
    const minimal = {[key]: entry[key], truncated: true};
    if (size(minimal) >= MAX_BYTES - 128) throw new Error('MCP_CATALOG_IDENTIFIER_TOO_LARGE');
    return minimal;
}

export function boundedPage(entries: Entry[], start: number, query: CatalogQuery, more: boolean) {
    const {offset, limit, kind} = query;
    const items: Entry[] = [];
    let remaining = MAX_BYTES - 128;
    for (const entry of entries.slice(offset - start, offset - start + limit)) {
        const item = summary(entry, kind);
        const cost = size(item) + 1;
        if (cost > remaining) break;
        items.push(item);
        remaining -= cost;
    }
    const next = offset + items.length;
    const total = start + entries.length;
    return {offset, items, ...(!more && {total}), ...(more || next < total ? {nextOffset: next} : {})};
}

// The SDK aggregates lists without a cursor. Use typed requests even for the first page.
async function fetchPage(client: Client, query: CatalogQuery, cursor: string | undefined, timeout: number) {
    const params = cursor === undefined ? {} : {cursor};
    const options = {timeout, signal: query.signal};
    if (query.kind === 'templates') {
        const page = await client.request({method: 'resources/templates/list', params}, options);
        return {entries: page.resourceTemplates, next: page.nextCursor};
    }
    if (query.kind === 'resources') {
        const page = await client.request({method: 'resources/list', params}, options);
        return {entries: page.resources, next: page.nextCursor};
    }
    const page = await client.request({method: 'prompts/list', params}, options);
    return {entries: page.prompts, next: page.nextCursor};
}

/** Keep only cursor positions, never resource contents or server credentials. */
export class CatalogReader {
    private readonly positions = new Map<string, string>();
    private generation = 0;
    clear() { this.generation++; this.positions.clear(); }

    private nearest(kind: CatalogKind, offset: number) {
        let start = 0, cursor: string | undefined;
        for (const [key, value] of this.positions) {
            const [category, index] = key.split(':');
            if (category === kind && Number(index) <= offset && Number(index) > start) {
                start = Number(index);
                cursor = value;
            }
        }
        return {start, cursor};
    }

    async read(client: Client, query: CatalogQuery, timeout: number) {
        const {kind, offset} = query;
        const key = (index: number) => kind + ':' + index;
        const generation = this.generation;
        let {start, cursor} = this.nearest(kind, offset);
        const seen = new Set<string>();
        for (let n = 0; n < 64; n++) {
            query.signal?.throwIfAborted();
            if (cursor !== undefined) seen.add(cursor);
            const {entries, next} = await fetchPage(client, query, cursor, timeout);
            if (generation !== this.generation) throw new Error('MCP_CATALOG_CHANGED');
            if (next !== undefined && seen.has(next)) throw new Error('MCP_CATALOG_CURSOR_REPEATED');
            const end = start + entries.length;
            if (next !== undefined && entries.length) {
                if (this.positions.size >= 128) this.positions.clear();
                this.positions.set(key(end), next);
            }
            if (end > offset || next === undefined) return boundedPage(entries, start, query, next !== undefined);
            start = end;
            cursor = next;
        }
        throw new Error('MCP_CATALOG_PAGE_LIMIT');
    }
}

import { FSError, type FSNode } from '@nestos/vfs-core';
import { mapConcurrent } from '../utils/map-concurrent';

export interface OrderedSource<T> {
    id: string;
    cursorAfter?(node: T): string;
    /** Successive pages must follow the merge comparator. */
    read(cursor?: string): Promise<{nodes: T[]; nextCursor?: string; resumeCursor?: string}>;
}
export type ConversationSource = OrderedSource<FSNode>;
interface Position { cursor?: string; offset: number; done?: boolean }
interface Buffer<T> { source: OrderedSource<T>; position: Position; scanned: number; nodes?: T[]; nextCursor?: string; failed?: boolean; last?: T }

export function compareConversations(a: FSNode, b: FSNode): number {
    return b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path);
}

function positions(cursor?: string): Record<string, Position> {
    if (!cursor) return {};
    let value: unknown;
    try { value = JSON.parse(cursor); } catch { throw new FSError('EINVAL', 'Invalid conversation cursor'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FSError('EINVAL', 'Invalid conversation cursor');
    for (const entry of Object.values(value)) {
        if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.offset) || entry.offset < 0
            || entry.cursor !== undefined && typeof entry.cursor !== 'string' || entry.done !== undefined && typeof entry.done !== 'boolean')
            throw new FSError('EINVAL', 'Invalid conversation source position');
    }
    return value as Record<string, Position>;
}

async function peek<T>(buffer: Buffer<T>, compare: (a: T, b: T) => number): Promise<T | undefined> {
    if (buffer.failed || buffer.position.done) return;
    for (let emptyPages = 0; emptyPages < 8; emptyPages++) {
        if (!buffer.nodes) {
            const page = await buffer.source.read(buffer.position.cursor);
            if (!buffer.position.offset && page.resumeCursor !== undefined) buffer.position.cursor = page.resumeCursor;
            buffer.scanned += page.nodes.length;
            buffer.nodes = [...page.nodes].sort(compare); buffer.nextCursor = page.nextCursor;
        }
        const node = buffer.nodes[buffer.position.offset];
        if (node) return node;
        if (!buffer.nextCursor) { buffer.position.done = true; return; }
        if (buffer.nextCursor === buffer.position.cursor) throw new FSError('EIO', 'Conversation cursor did not advance');
        buffer.position = {cursor: buffer.nextCursor, offset: 0}; buffer.nodes = undefined;
    }
    throw new FSError('EIO', 'Too many empty conversation pages');
}

/** Merge only enough source pages to produce the requested window and its continuation. */
export function readConversationPage(sources: ConversationSource[], cursor: string | undefined, limit: number, minimumModifiedAt?: number) {
    return readOrderedPage(sources, cursor, limit, compareConversations, node => minimumModifiedAt === undefined || node.modifiedAt >= minimumModifiedAt);
}

export async function readOrderedPage<T>(sources: OrderedSource<T>[], cursor: string | undefined, limit: number,
    compare: (a: T, b: T) => number, withinWindow: (row: T) => boolean = () => true) {
    const saved = positions(cursor), errors: Array<{source: string; error: unknown}> = [];
    const buffers: Buffer<T>[] = sources.map(source => ({source, position: Object.hasOwn(saved, source.id) ? saved[source.id]! : {offset: 0}, scanned: 0}));
    const head = async (buffer: Buffer<T>) => {
        try {
            const node = await peek(buffer, compare);
            return node && withinWindow(node) ? node : undefined;
        }
        catch (error) { buffer.failed = true; errors.push({source: buffer.source.id, error}); return undefined; }
    };
    const nodes: T[] = [], candidates = await mapConcurrent(buffers, 4, head);
    while (nodes.length < limit) {
        const next = candidates.reduce<{node: T; index: number} | undefined>((best, node, index) =>
            node && (!best || compare(node, best.node) < 0) ? {node, index} : best, undefined);
        if (!next) break;
        nodes.push(next.node); buffers[next.index]!.position.offset++; buffers[next.index]!.last = next.node;
        candidates[next.index] = await head(buffers[next.index]!);
    }
    const hasMore = candidates.some(Boolean);
    return {nodes, errors, hasMore, scanned: buffers.reduce((total, buffer) => total + buffer.scanned, 0),
        cursor: hasMore ? JSON.stringify(Object.fromEntries(buffers.map(buffer => [buffer.source.id,
        buffer.last && buffer.source.cursorAfter ? {cursor: buffer.source.cursorAfter(buffer.last), offset: 0} : buffer.position]))) : undefined};
}

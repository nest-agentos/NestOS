import {workbenchHash} from './session/workbench-url';

const fileRoutes = new Set(['private', 'notes', 'minds']);
const encodedRoutes = new Set(['kanban', 'toolbox']);
const threadPrefix = '/threads/';

export function workspaceHash(slug: string, resource?: string | null, projectId?: string): string {
    if (slug === 'workbench') return workbenchHash(resource, projectId);
    const hash = '#/' + encodeURIComponent(slug);
    if (!resource || resource === '/' && (fileRoutes.has(slug) || encodedRoutes.has(slug) || slug === 'emails')) return hash;
    const address = resourceAddress(slug, resource);
    return hash + '/' + (address ?? encodeURIComponent(resource));
}

function resourceAddress(slug: string, resource: string): string | undefined {
    if (slug === 'emails') return threadAddress(resource);
    if (!resource.startsWith('/')) return;
    const path = resource.slice(1);
    if (fileRoutes.has(slug)) return encodePath(path);
    if (encodedRoutes.has(slug)) {
        // These resources already encode their identities inside each path segment.
        return encodeURI(path).replace(/%25(?=[0-9a-f]{2})/gi, '%').replace(/[?#]/g, encodeURIComponent);
    }
}

export function workspaceUrlResource(slug: string, address: string): string | undefined {
    if (!address || /^(?:\/|%2f)/i.test(address)) return;
    try {
        if (slug === 'emails') return threadResource(address);
        if (fileRoutes.has(slug)) return '/' + address.split('/').map(decodePathSegment).join('/');
        if (encodedRoutes.has(slug)) return '/' + address;
    } catch { /* Keep legacy addresses and malformed-input handling in the shell parser. */ }
}

function encodePath(path: string): string {
    return path.split('/').map(encodeURIComponent).join('/');
}

function decodePathSegment(segment: string): string {
    const value = decodeURIComponent(segment);
    if (value.includes('/')) throw new Error('Invalid path segment');
    return value;
}

/** Mail thread identities are persisted as an encoded pair of source path and normalized subject. */
function threadAddress(resource: string): string | undefined {
    if (!resource.startsWith(threadPrefix)) return;
    try {
        const pair: unknown = JSON.parse(decodeURIComponent(resource.slice(threadPrefix.length)));
        if (!Array.isArray(pair) || pair.length !== 2) return;
        const [source, subject] = pair;
        if (typeof source !== 'string' || !source.startsWith('/') || typeof subject !== 'string') return;
        if (threadResourceId(source, subject) !== resource) return;
        const directory = source === '/' ? '' : encodePath(source.slice(1)) + '/';
        return 'threads/' + directory + encodeURIComponent(subject);
    } catch { /* Keep opaque mail resource identities compatible. */ }
}

function threadResource(address: string): string | undefined {
    if (!address.startsWith('threads/')) return;
    const segments = address.slice('threads/'.length).split('/');
    const subject = decodeURIComponent(segments.pop()!);
    const source = '/' + segments.map(decodePathSegment).join('/');
    return threadResourceId(source, subject);
}

function threadResourceId(source: string, subject: string): string {
    return threadPrefix + encodeURIComponent(JSON.stringify([source, subject]));
}

/** Decode visible Unicode for display and sharing, preserving delimiters and literal percent escapes. */
export function readableWorkspaceHash(hash: string): string {
    return hash.replace(/%[c-f][0-9a-f](?:%[89ab][0-9a-f]){1,3}/gi, bytes => {
        try {
            const char = decodeURIComponent(bytes);
            return /^[\p{L}\p{M}\p{N}\p{S}\p{P}]$/u.test(char) ? char : bytes;
        } catch {return bytes;}
    });
}

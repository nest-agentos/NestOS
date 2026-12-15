import {workspaceRoot} from '@nestos/app-contracts';
import {sha256HexSync} from '@nestos/common';
import {createFileSystemView, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import {sanitizeRelativeProjectPath} from '../superadmin/catalog';
import type {ApplicationRuntime} from '../runtime/create-application-runtime';
import {deny, requireScope, type ResourceContext, type ResourceRead} from './contracts';

const fileLimit = 64 * 1024;
type Files = {fs: IFileSystem; root: '/files' | '/calendar'; signal: AbortSignal; mounts?: Set<string>};
type Document = {path: string; revision: string; bytes: number; text: string};

function safeName(name: string): boolean {
    if (!name || name.startsWith('.') || name.length > 255 || /[%/#?:\\\u0000-\u001f\u007f]/u.test(name)) return false;
    try { return sanitizeRelativeProjectPath(name.toLowerCase()) === '/' + name.toLowerCase(); }
    catch { return false; }
}

function localPath(root: Files['root'], path: string) {
    if (path === root) return '/';
    if (!path.startsWith(root + '/') || path.length > 1024) deny();
    const suffix = path.slice(root.length + 1);
    const names = suffix.split('/');
    if (names.length > 32 || !names.every(safeName)) deny();
    return '/' + suffix;
}

function readable(files: Files, node: FSNode) {
    if (!safeName(node.name)) return false;
    if (node.type !== 'file' && node.type !== 'directory') return false;
    if (files.root === '/calendar') return node.type === 'directory' || /\.(json|md)$/i.test(node.name);
    return files.mounts!.has('/' + node.path.split('/')[1]);
}

function info(files: Files, node: FSNode) {
    return {path: files.root + node.path, name: node.name, kind: node.type,
        bytes: node.type === 'file' ? node.size : undefined, updatedAt: node.modifiedAt};
}

/** No symlinks, executable devices, SeqFiles, hidden state or private source paths. */
async function targetNode(files: Files, path: string) {
    if (files.mounts && !files.mounts.has('/' + path.split('/')[1])) deny();
    let target: FSNode | null = null, current = '';
    for (const name of path.slice(1).split('/')) {
        current += '/' + name;
        target = await files.fs.driver.getNode(current, {signal: files.signal});
        if (!target || target.path !== current || target.name !== name || !readable(files, target)) deny();
        if (current !== path && target.type !== 'directory') deny();
    }
    return target ?? deny();
}

async function* directoryNodes(files: Files, local: string) {
    const {driver} = files.fs;
    if (!driver.readDirectoryWindow) deny('RESOURCE_UNAVAILABLE');
    let cursor: string | undefined, visited = 0;
    do {
        files.signal.throwIfAborted();
        const part = await driver.readDirectoryWindow(local, {cursor, limit: 128, signal: files.signal});
        for (const node of part.nodes) {
            if (++visited > 12000) deny('RESOURCE_SCAN_LIMIT');
            if (node.path !== (local === '/' ? '' : local) + '/' + node.name || !readable(files, node)) continue;
            if (node.path.length + files.root.length <= 1024) yield node;
        }
        if (part.hasMore && (!part.nextCursor || !part.nodes.length)) deny('RESOURCE_CATALOG_INCOMPLETE');
        cursor = part.nextCursor;
    } while (cursor);
}

async function children(files: Files, input: ResourceRead, local: string) {
    const items = [];
    let visible = 0;
    for await (const node of directoryNodes(files, local)) {
        if (visible++ < input.offset) continue;
        if (items.length === input.limit) return {path: input.path, items, nextOffset: input.offset + items.length};
        items.push(info(files, node));
    }
    return {path: input.path, items};
}

async function textFile(files: Files, node: FSNode): Promise<Document> {
    if (node.type !== 'file') deny('RESOURCE_DIRECTORY');
    const maxBytes = files.root === '/files' ? fileLimit : 2 * fileLimit;
    if (node.size > maxBytes) deny('RESOURCE_FILE_TOO_LARGE');
    const pinned = node.revision && !node.revision.startsWith('W/') ? node.revision : undefined;
    let observed: string | undefined;
    const data = await files.fs.driver.readContent(node.path, {
        representation:'bytes', ifRevision:pinned, onRevision:value=>{observed=value;},
        encoding: 'binary', offset: 0, length: maxBytes + 1, signal: files.signal,
    });
    if (data.byteLength > maxBytes) deny('RESOURCE_FILE_TOO_LARGE');
    if (pinned && observed!==pinned) deny('RESOURCE_FILE_CHANGED');
    const after = await targetNode(files,node.path);
    if (after.type!=='file' || after.sourceIdentity!==node.sourceIdentity || after.revision!==node.revision
        || after.version!==node.version || after.modifiedAt!==node.modifiedAt || after.size!==node.size
        || after.viewId!==node.viewId || after.contentHash!==node.contentHash) deny('RESOURCE_FILE_CHANGED');
    let text: string;
    try { text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(data); }
    catch { deny('RESOURCE_FILE_NOT_TEXT'); }
    if (text.includes('\0')) deny('RESOURCE_FILE_NOT_TEXT');
    const revision = sha256HexSync(JSON.stringify([files.fs.revision, node.viewId, node.sourceIdentity, node.path, node.version, node.revision, text]));
    return {path: files.root + node.path, bytes: data.byteLength, revision, text};
}

function time(value: unknown) {
    const data = value as {date?: unknown; dateTime?: unknown} | undefined;
    const date = typeof value === 'string' ? value : data?.date ?? data?.dateTime;
    if (typeof date !== 'string' || date.length > 48 || !Number.isFinite(Date.parse(date))) deny('RESOURCE_INVALID_EVENT');
    return date;
}

function calendarEvent(doc: Document) {
    let event;
    try { event = JSON.parse(doc.text); } catch { deny('RESOURCE_INVALID_EVENT'); }
    if (typeof event?.id !== 'string' || !event.id || event.status === 'cancelled') deny('RESOURCE_INVALID_EVENT');
    const title = event.summary ?? event.title;
    return {path: doc.path, revision: doc.revision, title: typeof title === 'string' ? title.slice(0, 240) : '',
        start: time(event.start), end: time(event.end), allDay: typeof event.start?.date === 'string'};
}

async function readPath(files: Files, input: ResourceRead) {
    const local = localPath(files.root, input.path);
    const node = local === '/' ? undefined : await targetNode(files, local);
    if (input.method === 'fs_stat') return node ? info(files, node) : {path: files.root, kind: 'directory'};
    if (input.method === 'fs_read') {
        const doc = await textFile(files, node ?? deny('RESOURCE_DIRECTORY'));
        return files.root === '/calendar' ? calendarEvent(doc) : doc;
    }
    if (node && node.type !== 'directory') deny('RESOURCE_NOT_DIRECTORY');
    return children(files, input, local);
}

export async function calendarSource(context: ResourceContext, input: ResourceRead) {
    requireScope(context, 'calendar.read');
    const source = await context.runtime.vfs.openFileSystem(workspaceRoot('calendar'));
    const fs = createFileSystemView({viewId: 'calendar-projection', mounts: [{mountId: 'calendar', at: '/', fs: source, access: 'ro'}]});
    try { return await readPath({fs, root: '/calendar', signal: context.signal}, input); }
    finally { await fs.dispose(); }
}

async function namespace(runtime: ApplicationRuntime, sessionId: string) {
    const record = await runtime.sessionFiles.inspect(sessionId);
    if (record && record.state !== 'active') deny();
    return record;
}

export async function sourceFilesRevision(runtime: ApplicationRuntime, sessionId: string) {
    return (await namespace(runtime, sessionId))?.revision ?? 0;
}

function publicSubtree(root?: string) {
    if (!root || !/^\/(notes|projects)(\/|$)/.test(root)) return false;
    return root.slice(1).split('/').every(safeName);
}

async function withMounts<T>(context: ResourceContext, read: (files: Files) => Promise<T>): Promise<T> {
    const {runtime, sessionId, signal, filesRevision} = context;
    requireScope(context, 'files.read');
    if (filesRevision === undefined) deny('RESOURCE_MOUNTS_CHANGED');
    const record = await namespace(runtime, sessionId);
    if ((record?.revision ?? 0) !== filesRevision) deny('RESOURCE_MOUNTS_CHANGED');
    const mounts = new Set(['/attachments']);
    for (const mount of record?.mounts ?? []) {
        if (mount.sourceId === 'admin-home' && !publicSubtree(mount.root)) continue;
        mounts.add(mount.at);
    }
    const owner = await runtime.sessionFiles.acquireFiles(sessionId, '/');
    try {
        const {fs} = owner.context;
        if (owner.context.sessionId !== sessionId || fs.revision !== filesRevision) deny('RESOURCE_MOUNTS_CHANGED');
        const result = await read({fs, root: '/files', signal, mounts});
        if (await sourceFilesRevision(runtime, sessionId) !== filesRevision) deny('RESOURCE_MOUNTS_CHANGED');
        return result;
    } finally { await owner.release(); }
}

export async function fileSource(context: ResourceContext, input: ResourceRead) {
    context.require('tools.use', input.method === 'fs_read' ? 'Read' : 'Glob');
    return withMounts(context, files => readPath(files, input));
}

/** Direct batch materialization follows the same file-read policy as a standalone request. */
export async function readSourceFile(context: ResourceContext, path: string): Promise<Document> {
    const verify = async () => {
        context.signal.throwIfAborted();
        await context.verify();
        context.require('superadmin.view');
        context.require('tools.use', 'fs_read');
        context.require('tools.use', 'Read');
    };
    await verify();
    const local = localPath('/files', path);
    const doc = await withMounts(context, async files => textFile(files, await targetNode(files, local)));
    await verify();
    return doc;
}

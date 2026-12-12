import {BusError, type RequestContext} from '@nestos/appbus/core';
import type {ServerResponse} from './message-types';
import {afterCommit, canonicalJson, computeRequestHash, hashChunks, KeyedExecutor, type AppBusServerRouter} from '@nestos/appbus/server';
import {projectFileReadingPositions, type ApplicationRuntime} from '@nestos/app-core';
import {DOCUMENT_CHAT_META_KEY, folderBrowserPath, projectRelativePath, resolveBrowserTarget, workspacePath} from '@nestos/app-contracts';
import type {ProjectFileRead, ProjectFileStat} from '@nestos/app-contracts/services';
import type {NestosAppBusContract} from '@nestos/app-transport/http';
import {MAX_BODY_BYTES} from '@nestos/app-transport/rpc';
import {buildRenamedFilename, decodeFileText, encodeFileText, isFileTextEncoding, mayContainLegacyText, type FileTextEncoding} from '@nestos/common';
import {checkOperation, createMDXFile, FSError, guessMimeType, pathUtils, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import {recordResponseQueued, type AuditPort} from '../logging/audit-log';

const projectPathPattern = /^\/folder:[^/]+(?:\/folder:[^/]+)*\/@files(?:\/|$)/;
const textLimit = MAX_BODY_BYTES - 64 * 1024;
const assetUploadLimit = Math.floor(textLimit * 3 / 4);
export function projectFileBinaryResponse(response: ServerResponse, status: number, value: unknown): boolean {
    if (status !== 200 || !value || typeof value !== 'object' || !('data' in value) || !(value.data instanceof ArrayBuffer)) return false;
    if (response.destroyed) return true;
    const headers: Record<string, string | number> = {'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
        'Content-Length': value.data.byteLength, 'X-Content-Type-Options': 'nosniff'};
    if ('mimeType' in value && typeof value.mimeType === 'string') headers['X-AppBus-Binary-Mime-Type'] = value.mimeType;
    response.writeHead(status, headers);
    recordResponseQueued(response);
    response.end(Buffer.from(value.data));
    return true;
}

type ProjectFileTarget = {folder: string; path: string; canonicalPath: string};

export function projectFileTarget(rawPath: string): ProjectFileTarget | undefined {
    if (typeof rawPath !== 'string' || !projectPathPattern.test(rawPath)) return;
    try {
        if (rawPath.length > 8192 || /[\\\u0000-\u001f]/.test(rawPath) || rawPath.split('/').some(part => part === '.' || part === '..'))
            throw new Error();
        const target = resolveBrowserTarget(rawPath);
        if (target.kind !== 'project-files') throw new Error();
        const prefix = folderBrowserPath(target.folder) + '/@files';
        const path = projectRelativePath(target.path);
        const canonicalPath = prefix + (path === '/' ? '' : path);
        if (rawPath !== canonicalPath && rawPath !== canonicalPath + '/') throw new Error();
        return {folder: target.folder, path, canonicalPath};
    } catch {
        throw new BusError({code: 'INVALID_ARGUMENT', message: 'Invalid project file path', details: {fsCode: 'EINVAL', domainCode: 'EINVAL'}});
    }
}

type ProjectFileScope = ProjectFileTarget & {fs: IFileSystem; runtime: ApplicationRuntime; projectId: string; signal?: AbortSignal};

async function withProjectFile<T>(runtime: ApplicationRuntime, rawPath: string, signal: AbortSignal | undefined,
    run: (scope: ProjectFileScope) => Promise<T>, onDisposeFailure: () => void): Promise<T> {
    const target = projectFileTarget(rawPath);
    if (!target) throw new FSError('EINVAL', 'A canonical project file path is required');
    checkOperation({signal});
    const owner = await runtime.projects.openFiles(target.folder);
    try {
        checkOperation({signal});
        return await run({...target, fs: owner.fs, projectId: owner.projectId, runtime, signal});
    } finally {
        await owner.dispose().catch(onDisposeFailure);
    }
}

function ordinaryNode(node: FSNode | null): asserts node is ProjectFileStat['node'] {
    if (!node) throw new FSError('ENOENT', 'File or directory was not found');
    if (node.type !== 'file' && node.type !== 'directory') throw new FSError('ECAPABILITY', 'Unsupported project file type');
}

function browserNode(node: ProjectFileStat['node'], path: string): ProjectFileStat['node'] {
    const title = node.metadata?.title;
    const common = {path, parentPath: pathUtils.dirname(path), type: node.type, name: node.name, createdAt: node.createdAt,
        modifiedAt: node.modifiedAt, version: node.version, revision: node.revision, tags: [],
        mimeType: node.mimeType, metadata: typeof title === 'string' && title.length <= 1024 ? {title} : {}};
    return node.type === 'file' ? {...common, type: 'file', size: node.size}
        : {...common, type: 'directory', childCount: node.childCount};
}

export async function statProjectFile(fs: IFileSystem, target: ProjectFileTarget, signal?: AbortSignal): Promise<ProjectFileStat> {
    const [node, flags] = await Promise.all([fs.driver.getNode(target.path, {signal}), fs.capabilitiesAt(target.path, {signal})]);
    ordinaryNode(node);
    return {path: target.canonicalPath, node: browserNode(node, target.canonicalPath), readonly: flags.readonly,
        revision: node.revision, assetSupport: flags.assets, storedAnchors: node.type === 'file' && Boolean(node.metadata[DOCUMENT_CHAT_META_KEY])};
}

export async function readProjectFile(fs: IFileSystem, target: ProjectFileTarget, signal?: AbortSignal, includeEntries = false,
    readLine?: () => Promise<number | null>): Promise<ProjectFileRead> {
    const stat = await statProjectFile(fs, target, signal), node = stat.node;
    if (node.type === 'directory') {
        const entries = includeEntries ? await fs.driver.getChildren(target.path, {fields: 'entry', signal}) : undefined;
        return {...stat, kind: 'directory', node, entries: entries?.map(entry => ({...entry, path: stat.path + '/' + entry.name}))};
    }
    if (node.size > textLimit) return {...stat, kind: 'large', node};
    const mimeType = node.mimeType ?? guessMimeType(node.name);
    if (mimeType !== 'image/svg+xml' && (/^(?:image|video|audio|font)\//.test(mimeType) || mimeType === 'application/pdf'))
        return {...stat, kind: 'binary', node};
    let revision: string | undefined;
    const [data, readingLine] = await Promise.all([
        fs.driver.readContent(target.path, {encoding: 'binary', signal, onRevision: value => {revision = value;}}),
        readLine?.(),
    ]);
    if (data.byteLength > textLimit) return {...stat, kind: 'large', node};
    const snapshot = {...stat, revision, node: {...node, revision, size: data.byteLength}};
    const text = decodeFileText(data, node.name, {mimeType});
    if (text === undefined) return {...snapshot, kind: 'binary'};
    if (data.byteLength > textLimit / 6 && Buffer.byteLength(JSON.stringify(text.content)) > textLimit) return {...snapshot, kind: 'large'};
    return {...snapshot, kind: 'text', content: text.content, encoding: text.encoding === 'utf-8' ? undefined : text.encoding, readingLine};
}

async function requireFile(scope: ProjectFileScope, write = false) {
    const [node, flags] = await Promise.all([
        scope.fs.driver.getNode(scope.path, {signal: scope.signal}),
        write ? scope.fs.capabilitiesAt(scope.path) : undefined,
    ]);
    ordinaryNode(node);
    if (node.type !== 'file') throw new FSError('EISDIR', 'Path points to a directory');
    if (flags?.readonly) throw new FSError('EROFS', 'Project file is read-only');
    return node;
}

function boundedBytes(data: ArrayBuffer | Uint8Array | string): ArrayBuffer {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data).buffer
        : data instanceof ArrayBuffer ? data : new Uint8Array(data).buffer;
    if (bytes.byteLength > MAX_BODY_BYTES) throw new BusError({code: 'INVALID_ARGUMENT', httpStatus: 413,
        message: 'File payload is too large; use a smaller range', details: {fsCode: 'EFBIG', domainCode: 'EFBIG'}});
    return bytes;
}

function fileRange(offset: number | undefined, length: number | undefined) {
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)
        || length !== undefined && (!Number.isSafeInteger(length) || length < 0 || length > MAX_BODY_BYTES || !Number.isSafeInteger((offset ?? 0) + length)))
        throw new FSError('EINVAL', 'Invalid file range');
    return {offset, length};
}

async function readBytes(scope: ProjectFileScope, offset?: number, length?: number) {
    const range = fileRange(offset, length);
    const node = await requireFile(scope);
    const remaining = typeof node.size === 'number' ? Math.max(0, node.size - (offset ?? 0)) : undefined;
    if (remaining === 0 || length === 0) return {data: new ArrayBuffer(0)};
    if (range.length === undefined && remaining !== undefined && remaining > MAX_BODY_BYTES) throw new BusError({code: 'INVALID_ARGUMENT', httpStatus: 413,
        message: 'File payload is too large; use a smaller range', details: {fsCode: 'EFBIG', domainCode: 'EFBIG'}});
    if (length !== undefined && remaining !== undefined) range.length = Math.min(length, remaining);
    const data = await scope.fs.driver.readContent(scope.path, {encoding: 'binary', ...range, signal: scope.signal});
    return {data: boundedBytes(data)};
}

function attachmentName(name: unknown): string {
    if (typeof name !== 'string' || !name || name.length > 512 || name === '.' || name === '..' || /[\/\\\u0000-\u001f]/.test(name))
        throw new FSError('EINVAL', 'Invalid attachment name');
    return name;
}

function imagePath(scope: ProjectFileScope, reference: string): string {
    if (typeof reference !== 'string' || reference.length > 8192) throw new FSError('EINVAL', 'Invalid relative image path');
    const address = reference.split(/[?#]/, 1)[0]!;
    if (!address || /^(?:[a-z][a-z0-9+.-]*:|\/|@asset\/)/i.test(address)) throw new FSError('EINVAL', 'Invalid relative image path');
    const boundary = scope.fs.discoveryRoot?.(scope.path) ?? '/';
    const minimumDepth = pathUtils.depth(boundary);
    const parts = pathUtils.segments(pathUtils.dirname(scope.path));
    for (const encoded of address.split('/')) {
        let part: string;
        try {part = decodeURIComponent(encoded);} catch {throw new FSError('EINVAL', 'Invalid relative image encoding');}
        if (/[\/\\\u0000-\u001f]/.test(part)) throw new FSError('EINVAL', 'Invalid relative image path');
        if (part === '..') {
            if (parts.length <= minimumDepth) throw new FSError('EACCES', 'Image path leaves the document view');
            parts.pop();
        } else if (part && part !== '.') parts.push(part);
    }
    const path = '/' + parts.join('/');
    if (!pathUtils.isUnder(path, boundary) || (scope.fs.discoveryRoot?.(path) ?? '/') !== boundary)
        throw new FSError('EACCES', 'Image path leaves the document view');
    return path;
}

async function readImage(scope: ProjectFileScope, reference: string) {
    const path = imagePath(scope, reference), mimeType = /\.avif$/i.test(path) ? 'image/avif' : guessMimeType(path);
    if (!mimeType.startsWith('image/')) throw new FSError('EINVAL', 'Unsupported document image type');
    const value = await readBytes({...scope, path});
    return {...value, mimeType};
}

async function listAssets(scope: ProjectFileScope) {
    await requireFile(scope);
    const directory = await scope.fs.meta.assets.getAssetDirPath(scope.path);
    if (!directory) return [];
    const entries = await scope.fs.driver.getChildren(directory, {includeAssetDirs: true, signal: scope.signal});
    return entries.flatMap(entry => entry.type === 'file' ? [{name: entry.name, createdAt: entry.createdAt, size: entry.size}] : []);
}

async function readAsset(scope: ProjectFileScope, input: string) {
    const name = attachmentName(input);
    await requireFile(scope);
    const directory = await scope.fs.meta.assets.getAssetDirPath(scope.path);
    if (!directory) return null;
    try {
        return await readBytes({...scope, path: pathUtils.join(directory, name)});
    } catch (error) {
        if ((error as {code?: string})?.code === 'ENOENT') return null;
        throw error;
    }
}

// Stream the historical canonical base64 representation into FNV without materializing a JSON body.
function* assetFingerprint(method: string, scope: string, data: Buffer, path: string, name: string) {
    yield method + '\0' + scope + '\0{"data":"';
    for (let i = 0; i < data.length; i += 49152) yield data.toString('base64', i, i + 49152);
    yield '","name":' + canonicalJson(name) + ',"path":' + canonicalJson(path) + '}';
}

export function projectRequestHash(method: string, scope: string, payload: unknown) {
    const input = payload as {data?: unknown; path: string; name: string};
    if (method === 'projectFiles.writeAsset' && Buffer.isBuffer(input.data)) {
        if (input.data.length > assetUploadLimit) throw new BusError({code: 'INVALID_ARGUMENT', message: 'Attachment too large'});
        return hashChunks(assetFingerprint(method, scope, input.data, input.path, input.name));
    }
    return computeRequestHash(method,scope,payload);
}

function attachmentBytes(data: string | ArrayBuffer | Uint8Array) {
    if (Buffer.isBuffer(data) && data.length <= assetUploadLimit) return data;
    if (typeof data !== 'string' || data.length > Math.ceil(assetUploadLimit / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
        throw new FSError('EINVAL', 'Invalid attachment body');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > assetUploadLimit || bytes.toString('base64') !== data) throw new FSError('EINVAL', 'Invalid attachment encoding');
    return bytes;
}

async function writeAsset(scope: ProjectFileScope, input: string, data: string | ArrayBuffer | Uint8Array) {
    const name = attachmentName(input);
    const bytes = attachmentBytes(data);
    await requireFile(scope, true);
    const entry = await scope.fs.meta.assets.putAsset(scope.path, name, bytes);
    return {name: entry.name};
}

async function deleteAssets(scope: ProjectFileScope, values: readonly string[]) {
    if (!Array.isArray(values) || values.length > 256) throw new FSError('EINVAL', 'Invalid attachment selection');
    const names = [...new Set(values.map(attachmentName))];
    await requireFile(scope, true);
    let removed = 0;
    for (const name of names) {
        try {await scope.fs.meta.assets.deleteAsset(scope.path, name); removed++;}
        catch (error) {
            if ((error as {code?: string})?.code === 'ENOENT') continue;
            if (removed) throw new BusError({code: 'INTERNAL_ERROR', outcome: 'unknown', message: 'Some attachments could not be deleted'});
            throw error;
        }
    }
    return {ok: true} as const;
}

async function projectWriteContent(content: string, encoding?: FileTextEncoding) {
    if (encoding === undefined || encoding === 'utf-8') return content;
    const bytes = await encodeFileText(content, encoding, async (legacy, text) => {
        const {createMultibyteEncoder} = await import('@exodus/bytes/multi-byte.js');
        return createMultibyteEncoder(legacy)(text);
    });
    return boundedBytes(bytes);
}

async function writeFile(scope: ProjectFileScope, content: string, ifRevision: string | undefined, encoding?: FileTextEncoding) {
    if (typeof content !== 'string' || ifRevision !== undefined && (typeof ifRevision !== 'string' || !ifRevision || ifRevision.length > 1024))
        throw new FSError('EINVAL', 'Invalid file write');
    if (encoding !== undefined && !isFileTextEncoding(encoding)) throw new FSError('EINVAL', 'Invalid text encoding');
    const node = await requireFile(scope, true);
    if (node.revision !== undefined && ifRevision === undefined) throw new FSError('ECONFLICT', 'The file revision is required');
    let revision: string | undefined;
    const bytes = await projectWriteContent(content, encoding);
    await scope.fs.driver.writeContent(scope.path, bytes, {ifRevision, onRevision: value => {revision = value;}});
    return {revision};
}

async function renameFile(scope: ProjectFileScope, requested: string) {
    if (typeof requested !== 'string') throw new FSError('EINVAL', 'Missing file title');
    const node = await requireFile(scope, true);
    const {filename, title} = buildRenamedFilename(requested.trim(), node.name);
    attachmentName(requested.trim());
    attachmentName(filename);
    const oldTitle = node.metadata?.title;
    const updateTitle = typeof oldTitle === 'string' && oldTitle !== title;
    const driver = scope.fs.driver;
    if (updateTitle) await driver.updateMetadata(scope.path, {title});
    try {
        if (filename !== node.name) await driver.rename(scope.path, filename);
    } catch (error) {
        if (updateTitle) await driver.updateMetadata(scope.path, {title: oldTitle}).catch(() => {});
        throw error;
    }
    return {path: pathUtils.dirname(scope.canonicalPath) + '/' + filename, title};
}

export function fileFailure(error: unknown, requestId: string): BusError {
    if (error instanceof BusError) return new BusError({...error, message: error.message, requestId});
    const failure = (error ?? {}) as {code?: string; outcome?: string};
    const fsCode = typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code) ? failure.code : undefined;
    const code = fsCode === 'ENOENT' ? 'NOT_FOUND' : fsCode === 'ECONFLICT' || fsCode === 'EBUSY' || fsCode === 'EEXIST' ? 'CONFLICT'
        : fsCode === 'EACCES' || fsCode === 'EROFS' ? 'FORBIDDEN' : fsCode === 'ECANCELLED' ? 'ABORTED'
            : fsCode === 'ETIMEDOUT' ? 'DEADLINE_EXCEEDED' : fsCode === 'ECAPABILITY' || fsCode === 'EINVAL' || fsCode === 'EISDIR' || fsCode === 'FILE_TEXT_UNREPRESENTABLE'
                ? 'INVALID_ARGUMENT' : 'INTERNAL_ERROR';
    return new BusError({code, requestId, message: fsCode ? `File operation failed (${fsCode})` : 'File operation failed',
        outcome: failure.outcome === 'unknown' || failure.outcome === 'partial' || failure.outcome === 'committed' ? 'unknown' : 'failed',
        details: fsCode ? {fsCode, domainCode: fsCode} : undefined});
}

type ProjectFileRouter = AppBusServerRouter<NestosAppBusContract>;
type ProjectFileMutation = 'updated' | 'renamed' | 'deleted';

export function registerProjectFileBus(router: ProjectFileRouter, runtime: Promise<ApplicationRuntime>, audit?: AuditPort) {
    new ProjectFileBus(runtime, audit).register(router);
}

class ProjectFileBus {
    private readonly writes = new KeyedExecutor<string>();

    constructor(private readonly runtime: Promise<ApplicationRuntime>, private readonly audit?: AuditPort) {}

    register(router: ProjectFileRouter): void {
        router.registerQuery('projectFiles.read', ({path, includeEntries, includeReadingPosition}, ctx) =>
            this.run('read', path, ctx, scope => this.readText(scope, ctx, includeEntries === true, includeReadingPosition === true)));
        router.registerQuery('projectFiles.stat', ({path}, ctx) =>
            this.run('stat', path, ctx, scope => statProjectFile(scope.fs, scope, scope.signal)));
        router.registerQuery('projectFiles.readBytes', ({path, offset, length}, ctx) =>
            this.run('readBytes', path, ctx, scope => readBytes(scope, offset, length)));
        router.registerQuery('projectFiles.readAsset', ({path, name}, ctx) =>
            this.run('readAsset', path, ctx, scope => readAsset(scope, name)));
        router.registerQuery('projectFiles.listAssets', ({path}, ctx) =>
            this.run('listAssets', path, ctx, listAssets));
        router.registerQuery('projectFiles.readImage', ({path, reference}, ctx) =>
            this.run('readImage', path, ctx, scope => readImage(scope, reference)));
        this.registerCommands(router);
    }

    private async readText(scope: ProjectFileScope, ctx: RequestContext, includeEntries: boolean, includeReading: boolean) {
        const started = performance.now();
        const data = await readProjectFile(scope.fs, scope, scope.signal, includeEntries,
            includeReading ? () => this.readLine(scope, ctx) : undefined);
        const encoding = data.kind === 'text' ? data.encoding : undefined;
        const unrecognized = data.kind === 'binary' && mayContainLegacyText(data.node.name, data.node.mimeType);
        if (encoding || unrecognized) this.audit?.write({
            event: 'appbus.project.file', operation: 'projectFiles.read', stage: 'encoding', requestId: ctx.requestId,
            result: encoding ? 'success' : 'fallback', code: encoding ? undefined : 'FILE_TEXT_UNRECOGNIZED',
            encoding, bytes: data.node.type === 'file' ? data.node.size : undefined, durationMs: performance.now() - started,
        });
        return data;
    }

    private async readLine(scope: ProjectFileScope, ctx: RequestContext): Promise<number | null> {
        const started = performance.now();
        let code: string | undefined;
        try {
            return await projectFileReadingPositions(scope.runtime.vfs).read(scope.projectId, scope.path);
        } catch (error) {
            code = String(fileFailure(error, ctx.requestId).details?.fsCode ?? 'FILE_READING_POSITION_LOAD_FAILED');
            return null;
        } finally {
            this.audit?.write({event: 'appbus.project.file', operation: 'projectFiles.read', stage: 'reading-position',
                result: code ? 'failure' : 'success', code, requestId: ctx.requestId, durationMs: performance.now() - started});
        }
    }

    private registerCommands(router: ProjectFileRouter): void {
        router.registerCommand('projectFiles.write', ({path, content, ifRevision, encoding}, ctx) =>
            this.mutate('write', path, ctx, 'updated', scope => writeFile(scope, content, ifRevision, encoding)));
        router.registerCommand('projectFiles.saveReadingPosition', ({path, line}, ctx) =>
            this.run('saveReadingPosition', path, ctx, async scope => {
                await requireFile(scope);
                await projectFileReadingPositions(scope.runtime.vfs).save(scope.projectId, scope.path, line);
                return {ok: true} as const;
            }));
        router.registerCommand('projectFiles.rename', ({path, title}, ctx) =>
            this.mutate('rename', path, ctx, 'renamed', scope => renameFile(scope, title), result => result.path));
        router.registerCommand('projectFiles.delete', ({path}, ctx) => this.mutate('delete', path, ctx, 'deleted', async scope => {
            await requireFile(scope, true);
            await scope.fs.driver.delete([scope.path]);
            return {ok: true} as const;
        }));
        router.registerCommand('projectFiles.writeAsset', ({path, name, data}, ctx) =>
            this.mutate('writeAsset', path, ctx, 'updated', scope => writeAsset(scope, name, data)));
        router.registerCommand('projectFiles.deleteAssets', ({path, names}, ctx) =>
            this.mutate('deleteAssets', path, ctx, 'updated', scope => deleteAssets(scope, names)));
        router.registerCommand('projectFiles.pruneUnusedAssets', ({path}, ctx) =>
            this.mutate('pruneUnusedAssets', path, ctx, 'updated', async scope => {
                await requireFile(scope, true);
                return {count: await createMDXFile(scope.fs, scope.path).pruneUnusedAssets()};
            }));
    }

    private async run<T>(name: string, path: string, ctx: RequestContext, run: (scope: ProjectFileScope) => Promise<T>): Promise<T> {
        const start = performance.now();
        const fields = {event: 'appbus.project.file', operation: 'projectFiles.' + name, requestId: ctx.requestId, operationId: ctx.operationId};
        let failure: BusError | undefined;
        try {
            return await withProjectFile(await this.runtime, path, ctx.operationId ? undefined : ctx.signal, run, () =>
                this.audit?.write({...fields, stage: 'release', result: 'failure', code: 'FILE_SOURCE_RELEASE_FAILED', durationMs: performance.now() - start}));
        } catch (error) {
            failure = fileFailure(error, ctx.requestId);
            throw failure;
        } finally {
            this.audit?.write({...fields, stage: 'vfs', result: failure?.outcome ?? 'success',
                code: failure ? String(failure.details?.fsCode ?? failure.code) : undefined, durationMs: performance.now() - start});
        }
    }

    private mutate<T>(name: string, path: string, ctx: RequestContext & {operationId: string}, action: ProjectFileMutation,
        run: (scope: ProjectFileScope) => Promise<T>, next?: (result: T) => string): Promise<T> {
        return this.run(name, path, ctx, async scope => {
            const key = scope.projectId + '\0' + scope.path;
            return this.writes.run(key, async () => {
                const result = await run(scope);
                await this.publish(scope, ctx, action, next?.(result));
                return result;
            });
        });
    }

    private async publish(scope: ProjectFileScope, ctx: RequestContext & {operationId: string}, action: ProjectFileMutation, nextPath?: string) {
        const {runtime, projectId, canonicalPath, path} = scope, {operationId} = ctx, start = performance.now();
        if (action === 'renamed' && nextPath) {
            if (nextPath === canonicalPath) {action = 'updated'; nextPath = undefined;}
            else {
                const destination = projectFileTarget(nextPath)!;
                await this.notify('favorites', () => runtime.projects.favorites.moveFiles(projectId, [
                    {oldPath: workspacePath(path), newPath: workspacePath(destination.path)},
                ]), ctx, action, start);
            }
        }
        if (action === 'deleted') await this.notify('favorites',
            () => runtime.projects.favorites.deleteFiles(projectId, [workspacePath(path)]), ctx, action, start);
        await this.notify('journal', () => runtime.events.journal.append('project-file:' + operationId, {
            type: 'project.file.changed', resourceId: canonicalPath, operationId, projectFile: {projectId, action, nextPath},
        }), ctx, action, start);
    }

    private async notify(stage: string, pending: () => Promise<unknown>, {requestId, operationId}: RequestContext, action: string, start: number) {
        await afterCommit(pending, error => {
            const failure = fileFailure(error, requestId);
            this.audit?.write({event: 'appbus.project.file', operation: 'project.file.' + action, stage, requestId, operationId,
                result: 'failure', code: String(failure.details?.fsCode ?? failure.code), durationMs: performance.now() - start});
        });
    }
}

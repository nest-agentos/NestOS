import {buildRenamedFilename, createModuleLogger, randomUUID, sha256HexSync, traceBoot, t, type FileTextEncoding} from '@nestos/common';
import {resolveBrowserTarget} from '@nestos/app-contracts';
import type {ProjectFileAccess, ProjectFileRead} from '@nestos/app-contracts/services';
import type {EditorFileResource, IEditor} from '@nestos/ui-common-adapter';
import {createRecoverableFileEditor} from '../browser/file-recovery';
import {localizeFileTextError} from '../browser/file-text';
import {fileContentFormat} from '../browser/file-format';
import {ViewLoad, ViewLoadCancelled} from '../lifecycle/view-load';
import {FileRecoveryStore, canPreserveRefreshBackup} from '../persistence/file-recovery-store';
import {showBoundedFilePreview} from './large-file-preview';
import {localizeRemoteWriteError, type ProjectFileEditorOptions} from './project-file-editor';

const log = createModuleLogger('project-file');

interface ResourceEditorOptions extends Omit<ProjectFileEditorOptions, 'recoveryScope'> {
    recoveryScope(): Promise<string>;
    route(path: string): string;
}

export async function openProjectFileResourceEditor(files: ProjectFileAccess, path: string, load: ViewLoad,
    options: ResourceEditorOptions) {
    const data = await load.read(() => readProjectText(files, options.route(path), load.signal, fileContentFormat(path).contentFormat !== 'html'));
    if (data.kind === 'directory') return {data};
    const mount = await options.mount();
    let editor: IEditor | undefined, previewCleanup: (() => void) | undefined;
    try {
        load.check();
        if (data.kind === 'text') {
            editor = await load.read(async () => editor = await mountResourceEditor(files, mount, path, data, load, options));
        } else if (data.kind === 'large') {
            previewCleanup = await showBoundedFilePreview(path, data.node.size, mount, load, (length, signal) =>
                files.readBytes(data.path, {offset: 0, length, signal}));
        } else {
            const bytes = await load.read(() => files.readBytes(data.path, {signal: load.signal}));
            previewCleanup = options.showBinary(mount, path, bytes);
        }
        load.check();
        return {data, editor, previewCleanup};
    } catch (error) {
        mount.remove();
        const cleanup = load.drain().then(async () => {try {await editor?.destroy();} finally {previewCleanup?.();}});
        if (error instanceof ViewLoadCancelled) options.deferCleanup(cleanup); else await cleanup;
        throw error;
    }
}

async function readProjectText(files: ProjectFileAccess, route: string, signal?: AbortSignal, includeReading = false) {
    const operationId = randomUUID(), started = performance.now();
    try {
        const result = await traceBoot('projectFile.appBus', () => files.read(route, signal, includeReading && files.saveReadingPosition ? {includeReadingPosition: true} : undefined));
        log.debug('project.file.read', {operationId, stage: 'appbus', result: 'success', kind: result.kind,
            encoding: result.kind === 'text' ? result.encoding : undefined,
            bytes: result.node.type === 'file' ? result.node.size : undefined, durationMs: performance.now() - started});
        return result;
    } catch (error) {
        if (!signal?.aborted) {
            const {code, requestId} = (error ?? {}) as {code?: string; requestId?: string};
            log.warn('project.file.read', {operationId, stage: 'appbus', result: 'failure',
                code: code && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'APPBUS_READ_FAILED',
                requestId, durationMs: performance.now() - started});
        }
        throw error;
    }
}

async function mountResourceEditor(files: ProjectFileAccess, mount: HTMLElement, path: string,
    data: Extract<ProjectFileRead, {kind: 'text'}>, load: ViewLoad, options: ResourceEditorOptions) {
    const filename = path.split('/').pop()!;
    const recoveryScope = await options.recoveryScope();
    load.check();
    const recovery = (file: string) => new FileRecoveryStore(recoveryScope, file, 'reload-backup');
    let currentPath = path;
    const document = new ProjectTextDocument(files, options.route, path, data, load.signal);
    return traceBoot('projectFile.editor', async () => {
        const editor = await createRecoverableFileEditor(options.factory, mount, {
            ...fileContentFormat(path), target: {kind: 'file', path}, initialContent: data.content,
            readOnly: data.readonly, title: buildRenamedFilename(filename, filename).title, signal: load.signal,
            fileResource: editorFileResource(files, options.route, data),
            readingPosition: data.readingLine !== undefined && files.saveReadingPosition ? {
                line: data.readingLine,
                save: (file, line, operationId) => files.saveReadingPosition!(options.route(file), line, operationId),
            } : undefined,
            defaultPluginOptions: {'interaction:ai-chat': {storedAnchors: data.storedAnchors, savedContent: () => document.content}},
            mountWindowList: options.mountWindowList, mountTitleBar: options.mountTitleBar,
            hostContext: {...options.host, reloadRecovery: {
                canPreserve: canPreserveRefreshBackup,
                preserve: text => recovery(currentPath).write({base: sha256HexSync(text), text, savedAt: Date.now()}),
                read: async () => {const backup = await recovery(currentPath).read(); return backup && {content: backup.text, savedAt: backup.savedAt};},
            },
            reloadContent: (file, accept) => document.reload(file, accept),
            saveContent: data.readonly ? undefined : (file, content) => document.save(file, content)},
        }, recoveryScope);
        const rename = editor.updateNodeId?.bind(editor);
        if (rename) editor.updateNodeId = next => {currentPath = next; rename(next);};
        return editor;
    });
}

interface ProjectTextVersion {
    content: string;
    revision?: string;
    encoding?: FileTextEncoding;
}

class ProjectTextDocument {
    private pending?: {id: string; path: string} & ProjectTextVersion;
    constructor(private readonly files: ProjectFileAccess, private readonly route: ResourceEditorOptions['route'],
        private loadedPath: string, private base: ProjectTextVersion, private readonly signal: AbortSignal) {}

    get content(): string {return this.base.content;}

    private async read(path: string) {
        const value = await readProjectText(this.files, this.route(path), this.signal);
        if (value.kind !== 'text') throw new Error(t(value.kind === 'binary' ? 'project.fileEncodingUnrecognized' : 'project.largeBinaryPreview'));
        return value;
    }

    async reload(path: string, accept: (content: string) => Promise<boolean>): Promise<void> {
        const latest = await this.read(path);
        if (await accept(latest.content)) {this.base = latest; this.loadedPath = path;}
    }

    async save(path: string, content: string): Promise<void> {
        try {
            if (this.pending) await this.confirm(this.pending);
            if (path !== this.loadedPath) {
                const latest = await this.read(path);
                if (latest.content !== this.base.content) throw Object.assign(new Error(t('remote.writeConflict')), {code: 'ECONFLICT'});
                this.base = latest; this.loadedPath = path;
            }
            if (content !== this.base.content) await this.confirm({id: randomUUID(), path, content, revision: this.base.revision, encoding: this.base.encoding});
        } catch (error) {throw localizeRemoteWriteError(localizeFileTextError(error));}
    }

    private async confirm(write: NonNullable<ProjectTextDocument['pending']>): Promise<void> {
        try {
            const {revision} = await this.files.write(this.route(write.path), write.content, write.revision, write.id, write.encoding);
            this.base = {content: write.content, revision, encoding: write.encoding}; this.loadedPath = write.path; this.pending = undefined;
        } catch (error) {
            this.pending = (error as {outcome?: string})?.outcome === 'unknown' ? write : undefined;
            throw error;
        }
    }
}

function editorFileResource(files: ProjectFileAccess, route: ResourceEditorOptions['route'], data: ProjectFileRead): EditorFileResource {
    return {
        stat: async (path, signal) => (await files.stat(route(path), signal)).node,
        readDocumentImage: (path, reference, signal) => files.readImage(route(path), reference, signal),
        rename: data.readonly ? undefined : async (path, title) => {
            const renamed = await files.rename(route(path), title);
            const target = resolveBrowserTarget(renamed.path);
            if (target.kind !== 'project-files') throw new Error('Invalid project file rename receipt');
            return {path: target.path, title: renamed.title};
        },
        assets: data.assetSupport ? {
            read: (path, name, signal) => files.readAsset(route(path), name, signal),
            list: (path, signal) => files.listAssets(route(path), signal),
            upload: data.readonly ? undefined : (path, name, content) => files.writeAsset(route(path), name, content),
            prune: data.readonly ? undefined : path => files.pruneUnusedAssets(route(path)),
            remove: data.readonly ? undefined : (path, names) => files.deleteAssets(route(path), names),
        } : undefined,
    };
}

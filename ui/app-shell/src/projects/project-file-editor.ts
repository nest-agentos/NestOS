import {createRecoverableFileEditor} from '../browser/file-recovery';
import { PROJECT_EDITOR_MAX_BYTES, showLargeFilePreview } from './large-file-preview';
import type { ProjectService } from '@nestos/app-contracts/services';
import { buildRenamedFilename, createModuleLogger, randomUUID, traceBoot, t } from '@nestos/common';
import type { EditorFactory, EditorHostContext, EditorOptions, IEditor } from '@nestos/ui-common-adapter';
import { FSError, type FSNode, type FileSystemContextOwner } from '@nestos/vfs-core';
import { fileContentFormat } from '../browser/file-format';
import { ViewLoad, ViewLoadCancelled } from '../lifecycle/view-load';

interface ProjectFileOptions {
    prepared?: Awaited<ReturnType<ProjectService['openWorkspace']>>;
    fastRead?: (signal?: AbortSignal) => Promise<{content: string; revision?: string; size: number} | undefined>;
    fastWrite?: (path: string, text: string, revision?: string) => Promise<{revision?: string} | undefined>;
    factory: EditorFactory;
    mount(): Promise<HTMLElement>;
    showBinary(mount: HTMLElement, path: string, bytes: ArrayBuffer): () => void;
    deferCleanup(cleanup: Promise<void>): void;
    changed(): void;
    host: EditorHostContext;
    recoveryScope?: string;
    mountWindowList?: EditorOptions['mountWindowList'];
    mountTitleBar?: EditorOptions['mountTitleBar'];
}
interface OpenedProjectFile { node: FSNode; editor?: IEditor; context: FileSystemContextOwner; previewCleanup?: () => void }

const BINARY_EXT_PATTERN = /\.(pdf|zip|gz|tar|7z|rar|png|jpe?g|gif|webp|avif|ico|mp[34]|wav|ogg|webm|mov|woff2?|ttf|bin|sqlite|db|docx?|xlsx?|pptx?)$/i;
const log = createModuleLogger('project-file');

async function readFastFile(read: NonNullable<ProjectFileOptions['fastRead']>, signal: AbortSignal) {
    const operationId = randomUUID(), started = performance.now();
    const fields = {operation: 'project.file.read', stage: 'appbus', operationId};
    try {
        const result = await read(signal);
        log.debug('project.file.read', {...fields, result: 'success', bytes: result?.size, durationMs: performance.now() - started});
        return result;
    } catch (error) {
        if (signal.aborted) return;
        const {code, requestId} = (error ?? {}) as {code?: string; requestId?: string};
        log.debug('project.file.read', {...fields, result: 'fallback',
            code: code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'APPBUS_READ_FAILED',
            requestId: requestId && /^[a-zA-Z0-9-]{1,64}$/.test(requestId) ? requestId : undefined,
            durationMs: performance.now() - started});
    }
}

export async function openProjectFileEditor(projects: ProjectService, target: { folder: string; path: string },
    load: ViewLoad, options: ProjectFileOptions): Promise<OpenedProjectFile> {
    let owner: Awaited<ReturnType<ProjectService['openWorkspace']>> | undefined = options.prepared;
    let editor: IEditor | undefined;
    let mount: HTMLElement | undefined;
    let previewCleanup: (() => void) | undefined;
    try {
        const shouldFastRead = Boolean(options.fastRead && !BINARY_EXT_PATTERN.test(target.path));
        const fastReadPromise = shouldFastRead ? load.read(() => readFastFile(options.fastRead!, load.signal)) : Promise.resolve(undefined);
        const sourcePromise = owner
            ? Promise.resolve(owner)
            : load.read(async () => owner = await traceBoot('projectFile.source', () => projects.openWorkspace(target.folder, {initialPath: target.path})));
        const [source, fastResult] = await Promise.all([sourcePromise, fastReadPromise]);
        load.check();
        const context: FileSystemContextOwner = { context: { fs: source.fs, cwd: target.path.slice(0, target.path.lastIndexOf('/')) || '/' }, release: () => source.dispose() };
        const driver = source.fs.driver;
        const node = source.initialFile ? source.initialFile.node
            : await load.read(() => traceBoot('projectFile.type', () => driver.getNode(target.path, { signal: load.signal })));
        if (!node) throw new FSError('ENOENT', 'File not found');
        if (node.type === 'directory') return {node, context};
        mount = await options.mount(); load.check();
        const large = async () => {
            previewCleanup = await showLargeFilePreview(context, target.path, node.type === 'file' ? node.size : undefined, mount!, load);
            return { node, context, previewCleanup };
        };
        if (node.type === 'file' && node.size !== undefined && node.size > PROJECT_EDITOR_MAX_BYTES) return await large();
        if (fastResult && fastResult.size <= PROJECT_EDITOR_MAX_BYTES && !fastResult.content.includes('\0')) {
            editor = await load.read(async () => editor = await createTextEditor(context, target.path, fastResult.content, mount!, load, options, fastResult.revision, source.initialFile?.readonly, options.fastWrite));
            load.check();
            return { node, editor, context, previewCleanup };
        }
        let revision: string | undefined;
        let bytes: ArrayBuffer;
        try { bytes = await load.read(() => traceBoot('projectFile.read', () => driver.readContent(target.path, { encoding: 'binary', signal: load.signal, onRevision: value => { revision = value; } }))); }
        catch (error) { if (error instanceof FSError && error.code === 'EFBIG') return await large(); throw error; }
        const content = decodeFile(target.path, bytes);
        if (content === undefined) previewCleanup = options.showBinary(mount, target.path, bytes);
        else editor = await load.read(async () => editor = await createTextEditor(context, target.path, content, mount!, load, options, revision, source.initialFile?.readonly));
        load.check();
        return { node, editor, context, previewCleanup };
    } catch (error) {
        mount?.remove();
        const cleanup = load.drain().then(async () => { await editor?.destroy(); previewCleanup?.(); await owner?.dispose(); });
        if (error instanceof ViewLoadCancelled) options.deferCleanup(cleanup); else await cleanup;
        throw error;
    }
}

function decodeFile(path: string, bytes: ArrayBuffer): string | undefined {
    if (BINARY_EXT_PATTERN.test(path)) return;
    try { const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); if (!text.includes('\0')) return text; }
    catch { /* Binary files are previewed or downloaded. */ }
}

async function createTextEditor(context: FileSystemContextOwner, path: string, content: string,
    mount: HTMLElement, load: ViewLoad, options: ProjectFileOptions, revision?: string, preparedReadOnly?: boolean,
    fastWrite?: ProjectFileOptions['fastWrite']): Promise<IEditor> {
    const { fs } = context.context;
    const readOnly = preparedReadOnly ?? (await fs.capabilitiesAt(path)).readonly;
    load.check();
    const filename = path.split('/').pop()!;
    return traceBoot('projectFile.editor', () => createRecoverableFileEditor(options.factory, mount, {
        ...fileContentFormat(path), target: { kind: 'file', path }, files: context.context,
        mountWindowList: options.mountWindowList,
        mountTitleBar: options.mountTitleBar,
        initialContent: content, readOnly, signal: load.signal, title: buildRenamedFilename(filename, filename).title,
        hostContext: { ...options.host,
            reloadContent: async (file, accept) => {
                let nextRevision: string | undefined;
                const bytes = await fs.driver.readContent(file, {encoding: 'binary', onRevision: value => {nextRevision = value;}});
                if (await accept(new TextDecoder().decode(bytes))) revision = nextRevision;
            },
            saveContent: readOnly ? undefined : async (file, text) => {
                try {
                    const saved = await fastWrite?.(file, text, revision);
                    if (saved) revision = saved.revision;
                    else await fs.driver.writeContent(file, text, {ifRevision: revision, onRevision: value => {revision = value;}});
                    options.changed();
                } catch (error) {
                    throw localizeRemoteWriteError(error);
                }
            },
        },
    }, options.recoveryScope ?? context.context.fs.viewId));
}

export function localizeRemoteWriteError(error: unknown): unknown {
    const receipt = error as { code?: string; remoteCode?: string; outcome?: string; operationId?: string };
    const key = receipt.outcome === 'unknown' || receipt.outcome === 'partial' ? 'remote.writeUnknown'
        : receipt.code === 'ECONFLICT' ? 'remote.writeConflict' : receipt.code === 'EBUSY' ? 'webdav.writeLocked'
        : receipt.code === 'EROFS' || receipt.code === 'EACCES' ? 'webdav.writeDenied' : undefined;
    if (!key) return error;
    return Object.assign(new Error(`${t(key)} ${receipt.remoteCode ?? ''} ${receipt.operationId ?? ''}`.trim()), receipt);
}

import {createRecoverableFileEditor} from '../browser/file-recovery';
import { PROJECT_EDITOR_MAX_BYTES, showLargeFilePreview } from './large-file-preview';
import type { ProjectFileReadingPositions, ProjectService } from '@nestos/app-contracts/services';
import { buildRenamedFilename, createModuleLogger, randomUUID, traceBoot, t } from '@nestos/common';
import type { EditorFactory, EditorHostContext, EditorOptions, IEditor } from '@nestos/ui-common-adapter';
import { FSError, type FSNode, type FileSystemContextOwner } from '@nestos/vfs-core';
import {decodeEditorFileText, encodeEditorFileText} from '../browser/file-text';
import { fileContentFormat } from '../browser/file-format';
import { ViewLoad, ViewLoadCancelled } from '../lifecycle/view-load';

export interface ProjectFileEditorOptions {
    factory: EditorFactory;
    mount(): Promise<HTMLElement>;
    showBinary(mount: HTMLElement, path: string, bytes: ArrayBuffer): () => void;
    deferCleanup(cleanup: Promise<void>): void;
    changed(): void;
    host: EditorHostContext;
    recoveryScope?: string;
    readingPositions?: ProjectFileReadingPositions;
    mountWindowList?: EditorOptions['mountWindowList'];
    mountTitleBar?: EditorOptions['mountTitleBar'];
}
interface ProjectFileOptions extends ProjectFileEditorOptions {
    prepared?: Awaited<ReturnType<ProjectService['openWorkspace']>>;
}
interface OpenedProjectFile { node: FSNode; editor?: IEditor; context: FileSystemContextOwner; previewCleanup?: () => void }

export async function openProjectFileEditor(projects: ProjectService, target: { folder: string; path: string },
    load: ViewLoad, options: ProjectFileOptions): Promise<OpenedProjectFile> {
    let owner: Awaited<ReturnType<ProjectService['openWorkspace']>> | undefined = options.prepared;
    let editor: IEditor | undefined;
    let mount: HTMLElement | undefined;
    let previewCleanup: (() => void) | undefined;
    try {
        const source = owner ?? await load.read(async () => owner = await traceBoot('projectFile.source',
            () => projects.openWorkspace(target.folder, {initialPath: target.path})));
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
        let revision: string | undefined;
        let bytes: ArrayBuffer;
        try { bytes = await load.read(() => traceBoot('projectFile.read', () => driver.readContent(target.path, { encoding: 'binary', signal: load.signal, onRevision: value => { revision = value; } }))); }
        catch (error) { if (error instanceof FSError && error.code === 'EFBIG') return await large(); throw error; }
        const text = decodeEditorFileText(target.path, bytes, node.mimeType);
        if (text === undefined) previewCleanup = options.showBinary(mount, target.path, bytes);
        else editor = await load.read(async () => editor = await createTextEditor(context, target.path, text, mount!, load, options, revision, source.initialFile?.readonly));
        load.check();
        return { node, editor, context, previewCleanup };
    } catch (error) {
        mount?.remove();
        const cleanup = load.drain().then(async () => { await editor?.destroy(); previewCleanup?.(); await owner?.dispose(); });
        if (error instanceof ViewLoadCancelled) options.deferCleanup(cleanup); else await cleanup;
        throw error;
    }
}

async function createTextEditor(context: FileSystemContextOwner, path: string, text: NonNullable<ReturnType<typeof decodeEditorFileText>>,
    mount: HTMLElement, load: ViewLoad, options: ProjectFileOptions, revision?: string, preparedReadOnly?: boolean): Promise<IEditor> {
    const { fs } = context.context;
    let encoding = text.encoding;
    const [readOnly, readingPosition] = await Promise.all([
        preparedReadOnly ?? fs.capabilitiesAt(path).then(flags => flags.readonly), readProjectLine(path, options),
    ]);
    load.check();
    const filename = path.split('/').pop()!;
    return traceBoot('projectFile.editor', () => createRecoverableFileEditor(options.factory, mount, {
        ...fileContentFormat(path), target: { kind: 'file', path }, files: context.context,
        mountWindowList: options.mountWindowList,
        mountTitleBar: options.mountTitleBar,
        initialContent: text.content, readOnly, readingPosition, signal: load.signal, title: buildRenamedFilename(filename, filename).title,
        hostContext: { ...options.host,
            reloadContent: async (file, accept) => {
                const latest = await readWorkspaceText(fs.driver, file);
                if (await accept(latest.content)) {revision = latest.revision; encoding = latest.encoding;}
            },
            saveContent: readOnly ? undefined : async (file, text) => {
                try {
                    const bytes = encoding === 'utf-8' ? text : await encodeEditorFileText(text, encoding);
                    await fs.driver.writeContent(file, bytes, {ifRevision: revision, onRevision: value => {revision = value;}});
                    options.changed();
                } catch (error) {
                    throw localizeRemoteWriteError(error);
                }
            },
        },
    }, options.recoveryScope ?? context.context.fs.viewId));
}

async function readProjectLine(path: string, options: ProjectFileOptions): Promise<EditorOptions['readingPosition']> {
    const prefix = 'project:', {readingPositions, recoveryScope} = options;
    if (!readingPositions || !recoveryScope?.startsWith(prefix) || fileContentFormat(path).contentFormat === 'html') return;
    const projectId = recoveryScope.slice(prefix.length), started = performance.now(), operationId = randomUUID();
    let line: number | null = null;
    try {line = await readingPositions.read(projectId, path);}
    catch (error) {
        const code = (error as {code?: string} | undefined)?.code;
        createModuleLogger('project-file').warn('file.reading-position', {operationId, stage: 'read', result: 'failure',
            code: code && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'READING_POSITION_LOAD_FAILED', durationMs: performance.now() - started});
    }
    return {line, save: (file, position) => readingPositions.save(projectId, file, position)};
}

async function readWorkspaceText(driver: FileSystemContextOwner['context']['fs']['driver'], path: string) {
    let revision: string | undefined;
    const bytes = await driver.readContent(path, {encoding: 'binary', onRevision: value => {revision = value;}});
    const text = decodeEditorFileText(path, bytes);
    if (!text) throw new Error(t('project.fileEncodingUnrecognized'));
    return {...text, revision};
}

export function localizeRemoteWriteError(error: unknown): unknown {
    const receipt = error as { code?: string; remoteCode?: string; outcome?: string; operationId?: string };
    const key = receipt.outcome === 'unknown' || receipt.outcome === 'partial' ? 'remote.writeUnknown'
        : receipt.code === 'ECONFLICT' ? 'remote.writeConflict' : receipt.code === 'EBUSY' ? 'webdav.writeLocked'
        : receipt.code === 'EROFS' || receipt.code === 'EACCES' ? 'webdav.writeDenied' : undefined;
    if (!key) return error;
    return Object.assign(new Error(`${t(key)} ${receipt.remoteCode ?? ''} ${receipt.operationId ?? ''}`.trim()), receipt);
}

import {withFileActions} from '../files/upload';
import {mediaHeader} from './conversion/entry';
import {navigateWorkspaceBack} from '../navigation/page-history';
import {createRecoverableFileEditor} from './file-recovery';
import { showNameDialog } from '../files/project-dialog';
import { createModuleLogger, getLocale, t, FILE_BROWSER_ICONS, FILE_ICONS, randomUUID, type FileTextEncoding, type NavigationRequest } from '@nestos/common';
import { directoryBulkActions } from '../workbench/vfs-actions';
import type { EditorFactory, IEditor, EditorHostContext } from '@nestos/ui-common-adapter';
import type { IFileSystem, FileSystemContext, FSNode } from '@nestos/vfs-core';
import { FSError, guessMimeType } from '@nestos/vfs-core';
import {
    browserNode, contentActionButtons, type BrowserAction, canUploadToDirectory, fileUploadButton, type DirectoryUpload, allowsRowAction, describeErrorReason, directoryObservation, fileDirectoryBreadcrumbs, prepareFileDirectory,
    mapFileResource, observeFileChanges, refreshDirectoryList, relocateDirectoryList, replacePathPrefix,
    type VFSUIShell, type VFSNodeUI,
} from '@nestos/vfs-ui';
import { SubscriptionScope } from '../lifecycle/subscription-scope';
import type {FileFavorites} from './file-favorites';
import { EditorLease } from './editor-lease';
import {decodeEditorFileText, encodeEditorFileText} from './file-text';
import { fileContentFormat } from './file-format';
import { parseFileInfo, extractTaskCounts } from './parser';
import { MediaViewerEditor, isBinaryViewable } from './MediaViewerEditor';
import { LatestViewLoad, type ViewLoad } from '../lifecycle/view-load';
import { WorkbenchTabs, type WorkbenchTab } from '../workbench/tabs';
import { WorkbenchSidebar } from '../workbench/sidebar';
import { createDirectoryView } from '../workbench/directory-list';
import { fileWindowLabel, type WorkbenchStatePort } from '@nestos/workbench';

export interface ConnectOptions<Node extends VFSNodeUI = VFSNodeUI> {
    favorites?: FileFavorites;
    resourceActions?: readonly BrowserAction[];
    upload?: DirectoryUpload;
    directoryActions?: Array<{id: string; label: string; icon?: string; run(path: string): void | Promise<void>}>;
    virtualViews?: readonly VirtualView[];
    resolveEditor?: (node: Node) => EditorFactory | null | undefined;
    onEditorCreated?: (editor: IEditor | null) => void;
    onFilesChanged?(): void;
    onSidebarToggle?(collapsed: boolean): void;
    files?: FileSystemContext;
    sidebarContainer?: HTMLElement;
    emptyMessage?: string;
    defaultWindowId?: string;
    workbenchState?: WorkbenchStatePort;
    windows?: import('../workbench/windows').WorkbenchWindowBinding;
    refreshFileMetadata?: boolean;
    canCreateEntries?: boolean;
    navigationLabel?: string;
    onBeforeNavigate?(): void;
    beforeResourceNavigation?(path: string): Promise<boolean> | undefined;
    onResourceRelocated?(path: string): void;
    onResourceActivated?(path: string | null): void;
    [key: string]: any;
}
interface MountedView {
    setVisible(visible: boolean): void;
    dispose(): void | Promise<void>;
}
export type VirtualView = { id: string; title: string; icon: string; preview?: boolean; floatingMobileWindows?: boolean } & (
    { create(container: HTMLElement): Promise<IEditor> }
    | { mount(container: HTMLElement, signal: AbortSignal): Promise<MountedView> }
);
const fileOpenLog = createModuleLogger('file-window');
async function runEntryStage<T>(operationId: string, stage: 'create' | 'open' | 'refresh', action: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const fields = () => ({operationId, stage, durationMs: Math.round(performance.now() - started)});
    try {
        const result = await action();
        fileOpenLog.info('file.entry.create', {...fields(), result: 'success'});
        return result;
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        fileOpenLog.warn('file.entry.create', {...fields(), result: 'failure', code: typeof code === 'string' && /^[A-Z][A-Z_0-9_]{0,79}$/.test(code)
            ? code : `ENTRY_${stage.toUpperCase()}_FAILED`});
        throw new Error(`${t(stage === 'create' ? 'project.createEntryFailed' : 'project.createdFollowupFailed')} ${describeErrorReason(error)}`);
    }
}
function logFileOpen(trace: {operationId: string; started: number}, stage: 'flush' | 'editor', failure?: {error: unknown}): void {
    const fields = {operationId: trace.operationId, stage, durationMs: Math.round(performance.now() - trace.started)};
    if (!failure) {
        fileOpenLog.debug('file.open', {...fields, result: 'success'});
        return;
    }
    const code = (failure.error as {code?: unknown})?.code;
    fileOpenLog.warn('file.open', {...fields, result: 'failure', code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(code)
        ? code : stage === 'flush' ? 'FILE_SAVE_FAILED' : 'FILE_EDITOR_OPEN_FAILED'});
}
interface OpenView { node: VFSNodeUI; syncActions?: () => void; editor?: IEditor; mounted?: MountedView; lease?: EditorLease; cancel?: () => void }
interface EditorLifecycle {
    (): Promise<void>;
    whenReady(): Promise<void>;
    refreshDirectory(): Promise<void>;
    setVisible(visible: boolean): Promise<void>;
    createEntry(path: string, type: 'file' | 'directory'): Promise<void>;
    openDirectory(path: string): Promise<void>;
    openResource(path: string, mode?: 'edit' | 'render', elementId?:string): Promise<void>;
    getActiveResourceId(): string | null;
    assertRecovery(): void;
    captureRecovery(): unknown;
    restoreRecovery(state: unknown): void;
    suspendForRecovery(): void;
}

/** Each open file owns its editor and save coordinator independently of navigation. */
export function connectEditorLifecycle(vfs: VFSUIShell, engine: IFileSystem, container: HTMLElement,
    factory?: EditorFactory, options: ConnectOptions = {}): EditorLifecycle {
    const { favorites, resourceActions, upload, resolveEditor, onEditorCreated, files = { fs: engine, cwd: '/' }, sidebarContainer, workbenchState, windows, emptyMessage, defaultWindowId, navigationLabel, onBeforeNavigate, onFilesChanged, onSidebarToggle, ...extra } = options;
    if (files.fs !== engine) throw new Error('Editor file context differs from its file tree');
    const fileVersions = new Map<string, {revision?: string; encoding?: FileTextEncoding}>();
    const loads = new LatestViewLoad(), pending = new Set<Promise<void>>();
    let visible = true, closed = false, pendingItem: VFSNodeUI | undefined, sidebar: WorkbenchSidebar | undefined;
    const report = (error: unknown) => {
        const notice = document.createElement('p'); notice.className = 'session-detail__error'; notice.setAttribute('role', 'alert');
        notice.textContent = error instanceof Error ? error.message : String(error); tabs.content.append(notice);
    };
    const tabs = new WorkbenchTabs<OpenView>(container, {
        toggleSidebar: () => vfs.toggleSidebar(),
        navigation: navigationLabel,
        defaultWindow: defaultWindowId ? {id: defaultWindowId, title: navigationLabel ?? t('project.files')} : undefined,
        retention: defaultWindowId === 'notebook' ? tab => tab.defaultLabel ? 'file' : undefined : undefined,
        showEmpty: async () => {
            onBeforeNavigate?.(); loads.cancel();
            await openingTail; await flush(tabs.current?.value?.editor); pendingItem = undefined;
        },
        describe: async tab => ({ location: tab.id }),
        activate: async id => { if (id === '/') await openDirectory(id); else await openResource(id); }, dispose: disposeTab,
        empty: () => { placeholder(); onEditorCreated?.(null); if (defaultWindowId) options.onResourceActivated?.(null); }, error: report,
        changed: () => {if (sidebar) {sidebar.save(tabs.snapshot()); syncMountedView();}},
    }, workbenchState?.load()?.tabs, windows);
    if (sidebarContainer) sidebar = new WorkbenchSidebar(sidebarContainer, tabs.opened, workbenchState, navigationLabel, tabs.windowManagement);
    function syncMountedView(): void {
        if (!options.virtualViews?.length) return;
        vfs.setActiveNavigationResource?.(tabs.current?.value?.node.id ?? null);
        for (const tab of tabs.values()) tab.value?.mounted?.setVisible(visible && tab === tabs.current);
    }
    async function flush(editor?: IEditor): Promise<void> {
        if (editor?.flushPendingSave) await editor.flushPendingSave();
        else if (editor?.isDirty?.()) throw new Error('Dirty editor does not support flushing');
    }
    let recovering = false;
    async function disposeTab(tab: WorkbenchTab<OpenView>): Promise<void> {
        const view = tab.value; if (!view) return;
        if (!recovering) await flush(view.editor);
        view.lease ??= new EditorLease(view.editor, async () => { view.cancel?.(); });
        await view.lease.dispose(recovering);
        await view.mounted?.dispose();
    }
    function placeholder(): void { tabs.content.textContent = emptyMessage ?? t('workbench.selectFile'); }
    let selectionWork: Promise<void> = Promise.resolve();
    function host(): EditorHostContext {
        const external = extra.hostContext as EditorHostContext | undefined;
        return { openFile: async (path, anchor) => {
                await openPhysicalResource(path);
                if (anchor && tabs.current?.id === path) await tabs.current.value?.editor?.navigateTo({ elementId: anchor });
            }, reloadContent: async (path, accept) => {
                let revision: string | undefined;
                const bytes = await engine.driver.readContent(path, {encoding: 'binary', onRevision: value => {revision = value;}});
                const text = decodeEditorFileText(path, bytes);
                if (!text) throw new Error(t('project.fileEncodingUnrecognized'));
                if (await accept(text.content)) fileVersions.set(path, {revision, encoding: text.encoding});
            }, chatFromFile: external?.chatFromFile,
            toggleSidebar: collapsed => {
                if (collapsed !== undefined) {
                    if (external?.toggleSidebar) external.toggleSidebar(collapsed);
                    else vfs.setSidebarCollapsed(collapsed);
                } else navigateWorkspaceBack(container, () => external?.toggleSidebar ? external.toggleSidebar() : vfs.toggleSidebar());
            },
            navigate: async (request: NavigationRequest) => { await external?.navigate?.(request); }, saveContent: extra.readOnly ? undefined : persist };
    }
    async function persist(path: string, content: string): Promise<void> {
        const {revision, encoding} = fileVersions.get(path) ?? {};
        const bytes = await encodeEditorFileText(content, encoding ?? 'utf-8');
        await engine.driver.writeContent(path, bytes, {ifRevision: revision, onRevision: value => {fileVersions.set(path, {revision: value, encoding});}});
        if (options.refreshFileMetadata === false || fileContentFormat(path, options.fileTypes).contentFormat !== 'markdown') return;
        try { const { metadata, summary } = parseFileInfo(content); await engine.driver.updateMetadata(path, { ...metadata, _summary: summary }); }
        catch (error) { console.error('[EditorConnector] Metadata refresh failed:', error); }
    }
    function bind(tab: WorkbenchTab<OpenView>, view: OpenView): void {
        tabs.bind(tab, view.editor);
        if (!view.editor?.on) return;
        tab.subscriptions.push(view.editor.on('optimisticUpdate', () => {
            const stats = extractTaskCounts(view.editor!.getText());
            vfs.updateNodeMetadata(view.node.id, { custom: { ...view.node.metadata.custom, taskCount: stats } });
        }));
    }
    const lifetime = new AbortController();
    const filesBeingOpened = new Set<string>();
    async function createEntry(path: string, type: 'file' | 'directory'): Promise<void> {
        const operationId = randomUUID(), nameInput = document.createElement('input');
        let created: FSNode | undefined;
        const run = <T>(stage: Parameters<typeof runEntryStage>[1], action: () => Promise<T>) => runEntryStage(operationId, stage, action);
        try {
            await showNameDialog(t(type === 'file' ? 'project.createFile' : 'project.createFolder'), t('project.newFileName'), lifetime.signal, async name => {
                const node = created ??= await run('create', () => {
                    const args = {title: name, parentPath: path};
                    return type === 'file' ? vfs.sessionService.createFile(args) : vfs.sessionService.createDirectory(args);
                });
                nameInput.readOnly = true;
                if (!nameInput.isConnected) return;
                if (type === 'file') {
                    filesBeingOpened.add(node.path);
                    await run('open', () => openCreatedFile(node));
                } else {
                    await run('refresh', () => vfs.refresh());
                    await run('open', () => openDirectory(path, true));
                    if (!defaultWindowId && tabs.current?.id === path) options.onResourceActivated?.(path);
                }
            }, undefined, {nameInput});
        } finally { if (created) filesBeingOpened.delete(created.path); }
    }
    async function openCreatedFile(node: FSNode): Promise<void> {
        selectionWork = openSelection(resourceItem(node), true);
        await selectionWork;
        if (tabs.current?.value?.node.id !== node.path) return;
        vfs.setSelection([node.path]);
        if (!defaultWindowId) options.onResourceActivated?.(node.path);
    }
    async function directory(tab: WorkbenchTab<OpenView>, item: VFSNodeUI, load: ViewLoad): Promise<void> {
        tabs.setIcon(tab.id, item.icon ?? FILE_ICONS.folder);
        const canCreate = allowsRowAction('create-in-folder-session', extra.readOnly === true, item);
        const [directory, caps] = await Promise.all([
            prepareFileDirectory(engine, item.id, {signal: load.signal, locale: getLocale(), icon: node => vfs.getResourceIcon(node)}),
            canCreate ? engine.capabilitiesAt(item.id) : undefined,
            favorites?.load(),
        ]);
        load.check();
        const readOnly = !caps || caps.readonly;
        const view = createDirectoryView({ title: item.metadata.title, path: item.id,
            breadcrumbs: fileDirectoryBreadcrumbs(item.id, t('project.files')),
            openDirectory: id => { void (id === '/' ? openDirectory(id).then(() => vfs.setSelection([])) : openResource(id)).catch(report); },
            resourceActions, resource: {...browserNode(item), readOnly},
            upload: canUploadToDirectory(item,readOnly || options.canCreateEntries===false) ? upload : undefined,
            ...directory, favorite: favorites?.directory,
            contextMenu: (event, id) => { void vfs.showItemMenu(event, id).catch(report); },
            selection: vfs.selectionPort(),
            observation: directoryObservation(engine, () => visible && !closed && tabs.current === tab, report),
            bulkActions: directoryBulkActions(vfs),
            actions: [...(options.directoryActions ?? []).map(action => ({...action, run: () => {void Promise.resolve().then(() => action.run(item.id)).catch(report);}})),
                ...(readOnly ? [] : [{ label: t('project.createFile'), icon: FILE_BROWSER_ICONS.addFile, disabled: options.canCreateEntries === false, run: () => { void createEntry(item.id, 'file').catch(report); } },
                    { label: t('project.createFolder'), icon: FILE_BROWSER_ICONS.addFolder, disabled: options.canCreateEntries === false, run: () => { void createEntry(item.id, 'directory').catch(report); } }])],
            open: id => { void openResource(id).catch(report); },
            parent: item.id === '/' ? undefined : () => {
                const parent = item.id.slice(0, item.id.lastIndexOf('/')) || '/';
                void (parent === '/' ? openDirectory(parent) : openResource(parent)).catch(report);
            },
        });
        tab.panel.replaceChildren(view.element);
        tab.subscriptions.push(view.destroy);
    }
    async function create(tab: WorkbenchTab<OpenView>, item: VFSNodeUI, load: ViewLoad): Promise<void> {
        tabs.location(tab.id, item.id);
        if (item.icon) tabs.setIcon(tab.id, item.icon);
        const view: OpenView = { node: item };
        const virtual = options.virtualViews?.find(view => view.id === item.id);
        if (virtual) {
            if ('mount' in virtual) {
                view.mounted = await virtual.mount(tab.panel, load.signal);
                if (virtual.floatingMobileWindows && !load.signal.aborted) {
                    const controls = document.createElement('div');
                    controls.className = 'workbench-floating-windows';
                    controls.dataset.editorMobileNavigation = 'embedded';
                    tab.panel.append(controls);
                    tab.subscriptions.push(tabs.mountWindowList(controls, false));
                }
            }
            else view.editor = await virtual.create(tab.panel);
        }
        else if (item.type === 'directory') await directory(tab, item, load);
        else {
            let revision: string | undefined;
            const raw = await engine.driver.readContent(item.id, {encoding: 'binary', onRevision: value => {revision = value;}});
            load.check(); const mime = /\.avif$/i.test(item.id) ? 'image/avif' : guessMimeType(item.metadata.custom?._extension || item.id);
            const mount = document.createElement('div'); mount.className = 'session-editor-mount'; tab.panel.replaceChildren(mount);
            const button=upload && item.kind!=='group' && !item.metadata.custom?._disabled &&
                allowsRowAction('create-in-folder-session',!!extra.readOnly || options.canCreateEntries===false,item)
                ? fileUploadButton(upload,()=>view.node.id) : undefined;
            const actions=contentActionButtons(resourceActions??[],()=>({target:browserNode(view.node),selection:[],parent:null}),load.signal,report);
            view.syncActions=actions.sync;
            const buttons=actions.buttons.filter(control=>!control.hidden);
            if(button)buttons.unshift(button);
            if (isBinaryViewable(mime)) {
                const editor = new MediaViewerEditor(mime);
                await editor.init(mediaHeader(mount,item,buttons), raw); view.editor = editor;
            }
            else {
                const text = decodeEditorFileText(item.id, raw, mime);
                if (!text) throw new Error(t('project.fileEncodingUnrecognized'));
                fileVersions.set(item.id, {revision, encoding: text.encoding});
                const createEditor = resolveEditor?.(item) ?? factory;
                if (!createEditor) throw new Error('No suitable editor factory found.');
                view.editor = await createRecoverableFileEditor(withFileActions(createEditor,buttons), mount, { ...extra, ...fileContentFormat(item.id, options.fileTypes), files, signal: load.signal,
                    mountTitleBar: (container, parts, options) => tabs.mountTitleBar(container, parts, undefined, options?.inlineWindowControls),
                    mountWindowList: container => tabs.mountWindowList(container),
                    target: { kind: 'file', path: item.id }, initialContent: text.content, title: item.metadata.title,
                    language: item.metadata.custom?._extension, hostContext: host() }, String(options.recoveryScope ?? engine.viewId));
            }
        }
        if (!loads.isCurrent(load) || closed) { await view.mounted?.dispose(); await view.editor?.destroy(); return; }
        load.check(); view.cancel = loads.detach(load); tab.value = view; bind(tab, view); syncMountedView();
    }
    let openingTail = Promise.resolve();
    function openSelection(item?: VFSNodeUI, strict = false): Promise<void> {
        const replace = item && options.beforeResourceNavigation?.(item.id);
        return replace ? replace.then(replaced => {if (!replaced) return select({item}, strict);}) : select({item}, strict);
    }
    function select({item}: {item?: VFSNodeUI}, strict = false): Promise<void> {
        pendingItem = item;
        if (!visible || closed) return Promise.resolve();
        onBeforeNavigate?.();
        const load = loads.begin();
        if (!defaultWindowId) {
            const opening = openItem(item, load, strict);
            return strict ? opening : opening.catch(report);
        }
        const work = openingTail.then(async () => {
            const finish = workbenchState?.begin?.();
            try {
                await openItem(item, load);
                if (item && !load.signal.aborted && tabs.current?.value?.node.id === item.id) options.onResourceActivated?.(item.id);
            } finally { finish?.(); }
        });
        openingTail = work.catch(() => {});
        return work;
    }
    async function openItem(item: VFSNodeUI | undefined, load: ViewLoad, retainOrigin = false): Promise<void> {
        if (!loads.isCurrent(load)) return;
        const origin = tabs.current;
        const trace = {operationId: randomUUID(), started: performance.now()};
        try { await flush(origin?.value?.editor); }
        catch (error) {
            if (defaultWindowId && loads.isCurrent(load)) pendingItem = origin?.value?.node;
            logFileOpen(trace, 'flush', {error});
            throw error;
        }
        if (!loads.isCurrent(load)) return;
        if (!item) { if (!origin?.value) placeholder(); return; }
        const virtual = options.virtualViews?.find(view => view.id === item.id);
        const label = defaultWindowId && item.type === 'file' && !virtual ? fileWindowLabel(item.id) : undefined;
        if (item.type === 'file' && origin?.value?.node.type === 'directory') tabs.keep(origin.id);
        const existing = tabs.get(item.id);
        if (existing?.value) {
            tabs.activate(item.id);
            await existing.value.editor?.activate?.();
            await refreshDirectoryList(existing.panel);
            if (label && (!existing.defaultLabel || !existing.pinned)) await tabs.commitDefault(existing, label);
            onEditorCreated?.(existing.value.editor ?? null);
            return;
        }
        const replaceDirectory = origin && item.type === 'directory' && origin.value?.node.type === 'directory'
            && !origin.pinned && !origin.dirty;
        const candidate = !!label || !!replaceDirectory || retainOrigin && !virtual && item.type === 'file';
        const tab = await tabs.open(item.id, item.metadata.title || item.id, virtual?.preview ?? !replaceDirectory, candidate);
        const task = prepareItem(tab, item, load, trace, origin, {label, replaceDirectory: !!replaceDirectory, candidate});
        pending.add(task); try { await task; } finally { pending.delete(task); }
    }
    async function prepareItem(tab: WorkbenchTab<OpenView>, item: VFSNodeUI, load: ViewLoad, trace: {operationId: string; started: number},
        origin: WorkbenchTab<OpenView> | undefined, {label, replaceDirectory, candidate}: {label?: string; replaceDirectory: boolean; candidate: boolean}): Promise<void> {
        try {
            await create(tab, item, load);
            if (!tab.value) { await tabs.discardCandidate(tab, origin); return; }
            if (label) await tabs.commitDefault(tab, label);
            else if (candidate) {
                const previous = replaceDirectory ? origin : tabs.values().find(entry => entry !== tab && entry.preview && !entry.defaultLabel);
                if (previous) await tabs.close(previous.id, false);
                tabs.publishCandidate(tab);
            }
            onEditorCreated?.(tab.value?.editor ?? null);
            logFileOpen(trace, 'editor');
        } catch (error) {
            const cancelled = load.signal.aborted;
            await tabs.discardCandidate(tab, origin);
            if (cancelled || closed) return;
            logFileOpen(trace, 'editor', {error});
            if (!candidate) tab.panel.replaceChildren();
            else if (pendingItem === item) pendingItem = origin?.value?.node;
            throw error;
        }
    }
    function relocatedItem(item: VFSNodeUI, path: string): VFSNodeUI {
        const parentPath = path.slice(0, path.lastIndexOf('/')) || '/';
        return {...item, id: path, parentId: parentPath, resource: item.resource && {...item.resource, path},
            metadata: {...item.metadata, title: path.split('/').pop() || item.metadata.title, path, parentPath}};
    }
    function relocate(oldPath: string, newPath: string): void {
        const operationId = randomUUID(), started = Date.now();
        const active = tabs.current?.id;
        let count = 0;
        for (const tab of tabs.values()) {
            const next = replacePathPrefix(tab.id, oldPath, newPath); if (next === tab.id) continue;
            const title = next.split('/').pop() || tab.title, view = tab.value;
            if (view) {
                view.node = relocatedItem(view.node, next);
                view.syncActions?.();
                view.editor?.updateNodeId?.(next); view.editor?.setTitle?.(title);
                if (view.node.type === 'directory') relocateDirectoryList(tab.panel, next, title, fileDirectoryBreadcrumbs(next, t('project.files')));
            }
            const version = fileVersions.get(tab.id);
            if (version) {fileVersions.set(next, version); fileVersions.delete(tab.id);}
            tabs.location(tab.id, next); tabs.rename(tab.id, next, title, tab.defaultLabel ? fileWindowLabel(next) : undefined); count++;
        }
        if (pendingItem) {
            const next = replacePathPrefix(pendingItem.id, oldPath, newPath);
            if (next !== pendingItem.id) pendingItem = relocatedItem(pendingItem, next);
        }
        if (count) console.debug('[EditorConnector]', {operationId, operation: 'resource.relocate', stage: 'views', result: 'success', count, durationMs: Date.now() - started});
        if (active && active !== tabs.current?.id && tabs.current) options.onResourceRelocated?.(tabs.current.id);
    }
    const subscriptions = new SubscriptionScope();
    function subscribe(): void {
        subscriptions.add(vfs.on('sessionSelected', ({item}) => {
            // Let the dialog own a new file's initial open attempt.
            if (item && filesBeingOpened.has(item.id)) return;
            selectionWork = openSelection(item).catch(report);
            if (!defaultWindowId) options.onResourceActivated?.(item?.id ?? null);
        }));
        subscriptions.add(vfs.on('navigateToHeading', ({elementId}) => tabs.current?.value?.editor?.navigateTo({elementId})));
        subscriptions.add(vfs.on('fileRenamed', ({oldId, newId}) => relocate(oldId, newId)));
        if (onSidebarToggle) subscriptions.add(vfs.on('sidebarStateChanged', ({isCollapsed}) => onSidebarToggle(isCollapsed)));
        if (typeof engine.on === 'function' || engine.onAny) subscriptions.add(observeFileChanges(engine, {
            changed: onFilesChanged,
            relocated: (nodes, type) => {
                favorites?.changes.relocated?.(nodes, type);
                for (const {oldPath, newPath} of nodes) relocate(oldPath, newPath);
            },
            deleted: (paths, all) => {
                favorites?.changes.deleted?.(paths, all);
                for (const tab of tabs.values()) if (paths.some(path => tab.id === path || tab.id.startsWith(path + '/')))
                    void tabs.close(tab.id, false).catch(report);
            },
        }));
    }
    try { subscribe(); }
    catch (error) {
        try { subscriptions.dispose(); }
        catch (cleanup) { throw new AggregateError([error, cleanup], 'Editor subscription failed'); }
        finally { sidebar?.destroy(); void tabs.destroy().catch(report); }
        throw error;
    }
    placeholder();
    const dispose = async () => {
        closed = true; lifetime.abort(); loads.cancel();
        try { subscriptions.dispose(); }
        finally {
            await openingTail; await Promise.allSettled(pending);
            sidebar?.save(tabs.snapshot()); await tabs.destroy(); sidebar?.destroy();
        }
    };
    const resourceItem = (node: FSNode) => mapFileResource(node, vfs.getResourceIcon(node));
    async function openDirectory(path: string, strict = false): Promise<void> {
        const node = await engine.driver.getNode(path);
        if (path !== '/' && (!node || node.type !== 'directory')) return;
        const item: VFSNodeUI = node ? resourceItem(node) : {id: path, type: 'directory', icon: FILE_ICONS.folder, version: '1',
            metadata: {title: '', path, parentPath: null, tags: [], createdAt: '', lastModified: '', custom: {}}};
        item.metadata.title ||= t('project.files');
        await select({item}, strict);
    }
    async function openPhysicalResource(path: string): Promise<void> {
        const node = await engine.driver.getNode(path);
        if (!node) throw new FSError('ENOENT', 'File not found', 'open', path);
        selectionWork = openSelection(resourceItem(node));
        await selectionWork;
    }
    async function openResource(path: string, mode?: 'edit' | 'render', elementId?:string): Promise<void> {
        const virtual = options.virtualViews?.find(view => view.id === path);
        if (virtual) {
            selectionWork = select({ item: { id: path, type: 'file', icon: virtual.icon, version: '1',
                metadata: { title: virtual.title, path, parentPath: null, tags: [], createdAt: '', lastModified: '', custom: {} } } }, 'mount' in virtual);
            await selectionWork;
            if (!defaultWindowId && tabs.current?.value?.node.id === path) options.onResourceActivated?.(path);
            return;
        }
        await openPhysicalResource(path);
        if (mode && tabs.current?.id === path) {await tabs.current.value?.editor?.switchToMode(mode);
            if(elementId&&tabs.current?.id===path)await tabs.current.value?.editor?.navigateTo({elementId});
            if(tabs.current?.id===path)tabs.current.value?.editor?.focus();}
    }
    const refreshDirectory = async () => {if (!closed && visible && tabs.current) await refreshDirectoryList(tabs.current.panel);};
    return Object.assign(dispose, {refreshDirectory, assertRecovery: () => tabs.assertRecovery(), captureRecovery: () => tabs.captureRecovery(), restoreRecovery: (state: unknown) => tabs.restoreRecovery(state), suspendForRecovery: () => {recovering = true; tabs.suspendForRecovery();}, createEntry, openDirectory, openResource, getActiveResourceId: () => tabs.current?.value?.node.id ?? null, async whenReady(): Promise<void> { await selectionWork; }, async setVisible(next: boolean): Promise<void> {
        if (visible === next) return; visible = next; syncMountedView();
        if (!next) { loads.cancel(); await Promise.all(tabs.values().map(tab => flush(tab.value?.editor))); }
        else if (pendingItem && (tabs.current?.id !== pendingItem.id || !tabs.current?.value)) await select({ item: pendingItem });
        else {await refreshDirectory(); await tabs.current?.value?.editor?.activate?.();}
    } });
}

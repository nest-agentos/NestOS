import {directoryUpload, pickUploadFiles, uploadBatch} from '../files/upload';
import {Toast} from '@nestos/ui-common';
import {describeErrorReason} from '@nestos/vfs-ui';
import {referenceViewer} from '../browser/reference-viewer';
import {bookPlugin} from '../browser/conversion/questions/entry';
import { createNestOSVFSUI as createVFSUI } from '../browser/vfs-presentation';
import {conversionItem, type ConvertFile} from '../browser/conversion/entry';
import {FileFavorites} from '../browser/file-favorites';
import { connectEditorLifecycle } from '../browser/editor-connector';
import { resolveFileEditor } from '../browser/types';
import { createVFSMentionProviders } from '../browser/mention/createVFSMentionProviders';
/**
 * @file app-shell/core/Workbench.ts
 *
 * 工作区装配器 — 粘合 VFS-UI (侧边栏) + Editor (编辑器)。
 * 不创建 DOM，不拥有布局。消费方负责创建 sidebar/editor 容器并传入。
 */
import { VFS_DOM_EVENTS, presentationPersistence, type VFSUIShell } from '@nestos/vfs-ui';
import { lazyMdxEditorFactory as defaultEditorFactory } from '../browser/lazy-mdx';
import type { WorkbenchConfig } from '../types';
import { t, ACTION_ICONS, createModuleLogger, randomUUID, NavigationRequest} from '@nestos/common';
import { EditorOptions, IEditor, EditorHostContext } from '@nestos/ui-common-adapter';
import {FSError} from '@nestos/vfs-core';
import type {StudyDraft} from '@nestos/mdxeditor';
import type { IFileSystem } from '@nestos/vfs-core';
import {ViewRefresh} from '../lifecycle/view-refresh';

const eventLog = createModuleLogger('workbench-events');

export class Workbench {
    private readonly dialogs = new AbortController();
    private createdStudyDrafts = new Map<string, {path: string; signature: string}>();
    private vfsUI: VFSUIShell;
    private readonly favorites?: FileFavorites;
    private favoritesDirty = false;
    private engine: IFileSystem;
    private lifecycleUnsubscribe: ReturnType<typeof connectEditorLifecycle>;
    private baseEditorFactory: (container: HTMLElement, options: EditorOptions) => Promise<IEditor>;
    private hasStarted = false;
    private navigationVisible = true;
    private navigationTask?: Promise<void>;
    private visible = true;
    private dirty = false;
    private refreshing = 0;
    private loadedRevision = 0;
    private loadedAt = 0;
    private eventRefreshStarted = 0;
    private readonly eventRefresh = new ViewRefresh({visible: () => this.visible,
        run: async () => {this.eventRefreshStarted = Date.now(); await this.refresh(); await this.lifecycleUnsubscribe.refreshDirectory();},
        report: error => {
            const code = (error as {code?: unknown})?.code;
            eventLog.warn('events.refresh', {operationId: randomUUID(), stage: 'navigation', result: 'failure', durationMs: Date.now() - this.eventRefreshStarted,
                code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'VIEW_REFRESH_FAILED'});
        }});

    private studyEditor?:{selectDocument(path?:string):Promise<void>};
    constructor(private config: WorkbenchConfig) {
        this.engine = config.files.fs;
        this.baseEditorFactory = config.editorFactory ?? defaultEditorFactory;

        const scopeId = config.scopeId || this.engine.viewId;
        if (config.favoriteDocuments) {
            this.favorites = new FileFavorites(config.favoriteDocuments, scopeId + '.favorites',
                path => this.openFavorite(path), () => this.syncFavoriteStars(true), config.initialFavorites);
        }
        const study = config.editorConfig?.plugins?.includes('cloze:cloze') === true;

        const convert=this.fileConversion();
        const writable=!config.uiOptions?.readOnly&&!config.editorConfig?.readOnly&&config.editorConfig?.canCreateEntries!==false;
        const properties=study&&writable;
        const upload=writable ? config.uiOptions?.upload ?? (config.allowFileUpload ? this.fileUpload() : undefined) : undefined;
        const context=config.uiOptions?.contextMenu;
        this.vfsUI = createVFSUI(
            {
                ...config.uiOptions, upload,
                ...(this.favorites && {
                    favoriteAction: this.favorites.action,
                    navigationHeader: {layout: 'inline', ...config.uiOptions?.navigationHeader, belowSearch: this.favorites.section.element},
                }),
                contextMenu: !convert&&!properties ? context : {...context,items:(node,defaults)=>{
                    const items=context?.items?.(node,defaults) ?? defaults;
                    if(properties&&node.type==='directory'&&node.kind!=='group'&&!node.metadata?.custom?._readOnly){
                        const folder={id:'study-properties',label:t('studyMeta.folder'),onClick:async()=>{
                            await (await import('../browser/study-properties')).folderProperties(this.bookHost(),node.id);
                        }};
                        const batch=conversionItem(node,convert);
                        return batch?[batch,folder,...items]:[folder,...items];
                    }
                    if(convert&&study&&!node.metadata?.custom?._readOnly&&/\.md$/i.test(node.id)&&node.type!=='directory'){
                        return [{id:'study-book',label:t('convert.cards.book'),onClick:()=>convert(node.id)},...items];
                    }
                    const action=conversionItem(node,convert);
                    return action ? [action,...items] : items;
                }},
                scopeId,
                persistence: presentationPersistence(config.uiPersistence),
                sessionListContainer: config.sidebarContainer,
                fileCreation: {
                    ...config.uiOptions?.fileCreation,
                    instant: true,
                    startupFileName: config.uiOptions?.fileCreation?.startupFileName ?? config.defaultContentConfig?.fileName,
                    startupContent:  config.uiOptions?.fileCreation?.startupContent  ?? config.defaultContentConfig?.content,
                },
                fileTypes: config.fileTypes,
                showFileExtensions: config.showFileExtensions ?? true,
                appearance: { ...config.uiOptions?.appearance,
                    showTitle: config.uiOptions?.appearance?.showTitle ?? (!!config.uiOptions?.titleHeader || config.uiOptions?.toolbar === 'compact') },
                activateDirectories: true, autoSelectFirst: false,
                toolbarOptions: { ...config.uiOptions?.toolbarOptions,
                    compactLayout: 'inline', primaryAction: 'create-file', inlineActions: ['create-file', 'create-directory', 'open-root'],
                    overflowActions: [...(config.uiOptions?.toolbarOptions?.overflowActions ?? []), 'refresh', 'import', 'export', ...(study ? ['study'] : [])],
                    ...(config.uiOptions?.readOnly ? {hiddenActions: [...(config.uiOptions.toolbarOptions?.hiddenActions ?? []), 'create-file', 'create-directory', 'import']} : {}),
                    extraItems: [...(config.uiOptions?.toolbarOptions?.extraItems ?? []), ...(study ? [{ id: 'study', label: t('editor.study'), iconHTML: ACTION_ICONS.anki, placement: 'overflow' as const, after: 'refresh' }] : [])],
                    actions: { ...(this.favorites && {refresh: () => this.refresh()}), ...config.uiOptions?.toolbarOptions?.actions, ...(study ? { study: async () => this.openStudy() } : {}) },
                    root: { label: '/', title: `${t('workbench.directoryPath')}: /`, run: () => this.openDirectory('/') } },
                deferExpansion: config.uiOptions?.deferExpansion ?? true,
                listItems: config.uiOptions?.listItems,
                rowCreation: config.uiOptions?.rowCreation ?? { visible: () => config.uiOptions?.readOnly !== true, run: (node, type) => this.lifecycleUnsubscribe.createEntry(node.id, type) },
            },
            this.engine
        );

        const sharedHostContext: Pick<EditorHostContext, 'chatFromFile' | 'navigate'> = {
            chatFromFile: config.chatFromFile,
            navigate: async (req: NavigationRequest) => {
                if (this.config.onNavigate) {
                    await this.config.onNavigate(req);
                } else {
                    console.warn('[Workbench] onNavigate callback is missing in config.');
                }
            }
        };

        this.lifecycleUnsubscribe = connectEditorLifecycle(
            this.vfsUI,
            this.engine,
            config.editorContainer,
            this.enhancedEditorFactory,
            {
                convert, upload, favorites: this.favorites,
                directoryActions: study ? [{id: 'study', label: t('editor.study'), icon: ACTION_ICONS.anki, run: () => this.openStudy()}] : [],
                virtualViews: [...(config.virtualViews ?? []), ...(study ? [{ id: '@study', title: t('editor.study'), icon: ACTION_ICONS.anki, preview: false,
                    create: async container => {
                        const writable = !config.uiOptions?.readOnly && !config.editorConfig?.readOnly && config.editorConfig?.canCreateEntries !== false;
                        const [module, prompts] = await Promise.all([import('@nestos/mdx-adapter'), writable ? config.studyGeneration?.loadPrompts?.() : undefined]);
                        return this.studyEditor=await module.createStudyEditor(container, this.engine, path => this.openFileInternal(path), {
                            bindSources:referenceViewer(this.engine),bindExplanation:config.studyGeneration?.bindExplanation,
                            ...writable ? {
                            editCard:(path,id)=>this.openFileInternal(path,'edit','question:'+id),
                            creation: {generation: config.studyGeneration?.generation, prompts: {...prompts,...config.studyGeneration?.prompts}, sources: config.studyGeneration?.sources, recovery: config.studyGeneration?.recovery,
                                label: t('editor.studyCreate'), documents: {save: draft => this.createStudyFile(draft)}},
                        } : {}});
                    } } satisfies import('../browser/editor-connector').VirtualView] : [])],
                windows: config.windows, defaultWindowId: config.defaultWindowId,
                navigationLabel: config.uiOptions?.title ?? t('project.files'),
                onBeforeNavigate: config.onBeforeNavigate,
                beforeResourceNavigation: config.beforeResourceNavigation,
                onResourceActivated: config.onSessionChange,
                onResourceRelocated: path => (config.onResourceRelocated ?? config.onSessionChange)?.(path),
                fileTypes: config.fileTypes,
                resolveEditor: resolveFileEditor(config.fileTypes, config.customEditorResolver),
                hostContext: sharedHostContext,
                files: config.files, sidebarContainer: config.sidebarContainer, workbenchState: config.workbenchState,
                ...config.editorConfig,
                onFilesChanged: () => { this.dirty = true; },
                onSidebarToggle: config.onSidebarToggle,
            }
        );
    }

    private bookHost(){
        return {fs:this.engine,bindExplanation:this.config.studyGeneration?.bindExplanation,signal:this.dialogs.signal,study:(path:string)=>this.openStudy(path),generation:this.config.studyGeneration?.generation,
            open:async(id:string)=>{this.dirty=true;await this.openFileInternal(id);await this.refresh();}};
    }
    private fileUpload() {
        const signal=this.dialogs.signal;
        return directoryUpload(parentPath=>pickUploadFiles(files=>{
            if(signal.aborted)return;
            void this.uploadFiles(parentPath,files,signal).catch(error=>{
                if(!signal.aborted)Toast.show(describeErrorReason(error),'error');
            });
        }));
    }
    private async uploadFiles(parentPath:string,files:File[],signal:AbortSignal) {
        const [caps,node]=await Promise.all([this.engine.capabilitiesAt(parentPath),this.engine.driver.getNode(parentPath,{signal})]);
        signal.throwIfAborted();
        if(!node || node.type!=='directory')throw new FSError('ENOENT',t('mount.error.notFound'));
        if(caps.readonly || node.metadata._readOnly===true || node.metadata._disabled===true)
            throw new FSError('EROFS',t('vfs.creation.readOnly'));
        const count=await uploadBatch(files,(name,content)=>this.engine.driver.createFile({parentPath,name,content,overwrite:false,signal}));
        if(!count||signal.aborted)return;
        await Promise.all([this.refresh(),this.lifecycleUnsubscribe.refreshDirectory()]);
    }
    private fileConversion(): ConvertFile | undefined {
        const {documentOcr,uiOptions,editorConfig}=this.config;
        if (!documentOcr || uiOptions?.readOnly || editorConfig?.readOnly || editorConfig?.canCreateEntries===false) return;
        return async (path,directory)=>{
            if(!directory&&/\.md$/i.test(path))return (await import('../browser/conversion/questions/dialog')).fromNote({...this.bookHost(),path});
            const convert=directory ? (await import('../browser/conversion/folder-dialog')).convertFolder
                : (await import('../browser/conversion/dialog')).convertDocument;
            if (this.dialogs.signal.aborted) return;
            await convert({fs:this.engine,path,ocr:documentOcr,signal:this.dialogs.signal,
                study:editorConfig?.plugins?.includes('cloze:cloze'),generation:this.config.studyGeneration?.generation,
                refresh:async()=>{await this.refresh();await this.lifecycleUnsubscribe.refreshDirectory();},
                open:async id=>{
                    this.dirty=true;
                    await this.openFileInternal(id);
                    await this.refresh();
                }});
        };
    }

    assertRecovery(): void { this.lifecycleUnsubscribe.assertRecovery(); }
    captureRecovery(): unknown { return this.lifecycleUnsubscribe.captureRecovery(); }
    restoreRecovery(state: unknown): void { this.lifecycleUnsubscribe.restoreRecovery(state); }
    suspendForRecovery(): void { this.lifecycleUnsubscribe.suspendForRecovery(); }

    private enhancedEditorFactory = async (
        container: HTMLElement,
        runtimeOptions: EditorOptions
    ): Promise<IEditor> => {
        const { editorConfig } = this.config;

        const mentionScope = editorConfig?.mentionScope;
        const mentionPlugin = mentionScope !== undefined
            ? new (await import('@nestos/mdxeditor')).MentionPlugin({
                providers: createVFSMentionProviders(this.engine, mentionScope),
                onMentionClick: (_providerKey: string, nodeId: string) => {
                    this.config.onNavigate?.({ target: 'self', action: 'open', resourceId: nodeId });
                },
            })
            : undefined;

        const basePlugins = [
            ...(editorConfig?.plugins || []),
            ...(runtimeOptions?.plugins || []),
        ];
        const plugins = mentionPlugin
            ? [...basePlugins.filter(p => p !== 'autocomplete:mention'), mentionPlugin]
            : basePlugins;

        if(basePlugins.includes('cloze:cloze')&&!runtimeOptions.readOnly&&!editorConfig?.readOnly&&editorConfig?.canCreateEntries!==false){
            plugins.push(bookPlugin(this.bookHost()));
        }
        const mergedOptions: EditorOptions = {
            ...editorConfig,
            ...runtimeOptions,
            plugins,
            defaultPluginOptions: {
                ...(editorConfig?.defaultPluginOptions || {}),
                ...(runtimeOptions?.defaultPluginOptions || {}),
            },
            files: this.config.files,
        };

        return this.baseEditorFactory(container, mergedOptions);
    }

    public async start(initialResourceId?: string): Promise<void> {
        this.loadedRevision = this.engine.revision;
        this.hasStarted = true;
        this.navigationVisible = !this.config.deferNavigation;
        if (this.navigationVisible) await this.setNavigationVisible(true);
        else this.vfsUI.setVisible(false);

        if (initialResourceId) {
            const currentId = this.getActiveFilePath();
            if (currentId !== initialResourceId) {
                await this.openFileInternal(initialResourceId);
            }
        }

        this.loadedAt = performance.now();
    }

    public async openFile(nodeId: string): Promise<void> {
        if (!this.hasStarted) {
            console.warn('[Workbench] openFile called before start, ignoring');
            return;
        }

        const currentId = this.getActiveFilePath();
        if (currentId === nodeId) {
            return;
        }

        await this.openFileInternal(nodeId);
    }

    public async createAndOpenFile(options: {
        title?: string;
        parentPath?: string | null;
        content?: string;
    } = {}): Promise<string> {
        if (!this.hasStarted) {
            console.warn('[Workbench] createAndOpenFile called before start');
            throw new Error('Workbench not started');
        }

        const title = options.title || 'Untitled';
        const newNode = await this.vfsUI.sessionService.createFile({
            title,
            parentPath: options.parentPath ?? null,
            content: options.content,
        });

        await this.lifecycleUnsubscribe.whenReady();

        const currentId = this.getActiveFilePath();
        if (currentId !== newNode.path) {
            await this.openFileInternal(newNode.path);
        }

        return newNode.path;
    }

    private async createStudyFile(draft: StudyDraft): Promise<{label: string}> {
        const operationId = draft.operationId, started = Date.now(), log = createModuleLogger('study-documents');
        let stage = 'validate';
        try {
            if (!draft.title.trim() || /[\\/]/.test(draft.title)) throw new FSError('EINVAL', t('editor.studyInvalidName'));
            const parentPath = draft.parent?.id ?? '/';
            if ((await this.engine.capabilitiesAt(parentPath)).readonly) throw new FSError('EROFS', t('vfs.creation.readOnly'));
            const signature = JSON.stringify([draft.title, parentPath, draft.content]);
            let receipt = this.createdStudyDrafts.get(operationId);
            if (receipt && receipt.signature !== signature) throw new FSError('EEXIST', t('editor.studyAlreadyCreated'));
            if (!receipt) {
                stage = 'create';
                const node = await this.vfsUI.sessionService.createFile({title: draft.title, parentPath, content: draft.content});
                receipt = {path: node.path, signature}; this.createdStudyDrafts.set(operationId, receipt);
            }
            await this.refresh();
            stage='register';
            await (await import('@nestos/mdx-adapter')).registerStudyDocument(this.engine,receipt.path);
            void Promise.resolve().then(() => this.config.studyGeneration?.documentSaved?.(draft)).catch(error => {
                const raw = (error as {code?: unknown})?.code;
                const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'STUDY_SAVE_NOTIFICATION_FAILED';
                log.warn('study.create', {operationId, stage: 'notify-saved', result: 'failure', code, durationMs: Date.now() - started});
            });
            this.createdStudyDrafts.delete(operationId);
            log.info('study.create', {operationId, stage: 'complete', result: 'success', durationMs: Date.now() - started});
            return {label: receipt.path};
        } catch (error) {
            log.error('study.create', {operationId, stage, result: 'failure', code: error instanceof FSError ? error.code : 'STUDY_CREATE_FAILED', durationMs: Date.now() - started});
            throw error;
        }
    }
    private syncFavoriteStars(changed = false): void {
        this.favoritesDirty ||= changed;
        if (!this.favoritesDirty || !this.visible || !this.navigationVisible || !this.navigationTask) return;
        this.vfsUI.refreshList();
        this.favoritesDirty = false;
    }

    private async openFavorite(path: string): Promise<void> {
        await this.openFileInternal(path);
        if (this.getActiveFilePath() === path && this.visible && this.navigationVisible) {
            this.config.sidebarContainer.dispatchEvent(new CustomEvent(VFS_DOM_EVENTS.resourceActivated, {bubbles: true}));
        }
    }

    private async openDirectory(path: string): Promise<void> {
        await this.lifecycleUnsubscribe.openDirectory(path);
        if (!this.config.defaultWindowId) this.config.onSessionChange?.(path);
    }
    private async openStudy(path?:string): Promise<void> {
        const operationId = randomUUID(), started = Date.now(), log = createModuleLogger('study-navigation');
        try {
            await this.openFileInternal('@study');
            await this.studyEditor?.selectDocument(path);
            log.info('study.open', {operationId, stage: 'activate', result: 'success', durationMs: Date.now() - started});
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            log.error('study.open', {operationId, stage: 'activate', result: 'failure', code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'STUDY_NAVIGATION_FAILED', durationMs: Date.now() - started}); throw error;
        }
    }

    private async openFileInternal(nodeId: string, mode?: 'edit' | 'render',elementId?:string): Promise<void> {
        if (nodeId === '/') { await this.openDirectory(nodeId); return; }
        await this.lifecycleUnsubscribe.openResource(nodeId, mode,elementId);
        if (!this.config.defaultWindowId) this.config.onSessionChange?.(nodeId);
        if (this.navigationVisible) this.vfsUI.setSelection([nodeId]);
    }

    public setNodeWaitingInput(nodeId: string, waiting: boolean): void {
        this.vfsUI.setNodeAttention(nodeId, waiting ? t('project.waitingInput') : undefined);
    }

    public firstSidebarResource(): string | undefined {
        if (this.vfsUI.getSnapshot().activeId) return;
        return this.vfsUI.getFirstNavigationResource();
    }

    public getActiveFilePath(): string | null {
        return this.lifecycleUnsubscribe.getActiveResourceId();
    }

    public async setVisible(visible: boolean): Promise<void> {
        if (this.visible === visible) return;
        if (!visible) {this.eventRefresh.pause(); if (this.refreshing) this.dirty = true;}
        this.visible = visible; this.vfsUI.setVisible(visible && this.navigationVisible);
        await this.lifecycleUnsubscribe.setVisible(visible);
        this.syncFavoriteStars();
        if (visible && this.eventRefresh.dirty) await this.eventRefresh.flush();
        else if (visible && this.navigationVisible && (this.dirty || this.engine.revision !== this.loadedRevision || performance.now() - this.loadedAt >= 15000)) await this.refresh();
    }

    public expandNavigation(): void {
        this.vfsUI.setSidebarCollapsed(false);
    }
    public async setNavigationVisible(visible: boolean): Promise<void> {
        if (this.dialogs.signal.aborted) return;
        this.navigationVisible = visible; this.vfsUI.setVisible(visible && this.visible);
        if (!visible || !this.visible) return;
        if (!this.navigationTask) this.dirty = false;
        this.navigationTask ??= this.vfsUI.start().then(() => {}).catch(error => { this.navigationTask = undefined; throw error; });
        await Promise.all([this.navigationTask, this.favorites?.load()]);
        this.syncFavoriteStars();
        if (this.dirty) await this.refresh();
        const id = this.getActiveFilePath(); if (id) this.vfsUI.setSelection([id]);
    }

    public async refresh(): Promise<void> {
        if (!this.navigationVisible || !this.visible) { this.dirty = true; return; }
        const revision = this.engine.revision; this.dirty = false; ++this.refreshing;
        try { await Promise.all([this.vfsUI.refresh(), this.favorites?.load(true)]); this.loadedRevision = revision; this.loadedAt = performance.now(); }
        catch (error) { this.dirty = true; throw error; }
        finally { --this.refreshing; }
    }

    public invalidateFromEvents(): void {
        if (this.dialogs.signal.aborted) return;
        this.dirty = true;
        this.eventRefresh.mark('events');
    }

    public async destroy(): Promise<void> {
        this.dialogs.abort();
        await this.eventRefresh.close();
        try { await this.lifecycleUnsubscribe(); }
        finally { await this.favorites?.destroy(); }
        await this.navigationTask?.catch(() => {});
        this.vfsUI.destroy();
    }
}

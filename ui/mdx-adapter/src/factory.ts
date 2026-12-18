import '@nestos/mdxeditor/style.css';
import {attachReadingPosition} from './reading-position';
import {attachTextChapterOutline} from './text-chapters';
import {mountFileMenu} from './file-menu';
import {StudyTrackingPlugin} from './study-tracking';
import {studyIndex} from './study-index';
import { createMDxEditor as createEditor, defaultEditorFactory as createDefaultEditor, fileReference,
    type ScopedPersistenceStore,type MDxEditor, type PluginConfig, type MDxEditorFactoryConfig } from '@nestos/mdxeditor';
import { t, createModuleLogger, randomUUID } from '@nestos/common';
import { voiceOptions, installNavigationButtonPresentation, editorFilePath, normalizeEditorOptions, type EditorOptions } from '@nestos/ui-common-adapter';
import { createAdapterStore } from './srs-store';
import { createAssetProvider, createFileResourceAssetProvider } from './assets';
import { createDocumentHost } from './document-host';
import { AssetManagerPlugin } from './asset-manager.plugin';

export interface MDxAdapterOptions extends EditorOptions, Pick<MDxEditorFactoryConfig, 'htmlPolicy' | 'scrollMode'> { studyStore?:(path:string)=>ScopedPersistenceStore; onSave?: (content: string) => Promise<void>; }
export type AdaptedMDxEditor = MDxEditor & { updateNodeId(path: string): void };

function refreshStudyIndex(files: EditorOptions['files'], path: string | undefined,activate=false): void {
    if (!files || !path) return;
    const operationId = randomUUID(), started = performance.now();
    const index=studyIndex(files.fs);
    void (activate?index.refreshSaved(path,true):index.refreshSaved(path)).catch(error => {
        const code = (error as {code?: string})?.code;
        createModuleLogger('study-index').warn('study.index', {operationId, stage: 'after-save', result: 'failure',
            code: code && /^[A-Z_][A-Z0-9_]{0,79}$/.test(code) ? code : 'CLOZE_INDEX_FAILED',
            durationMs: Math.round(performance.now() - started)});
    });
}

export function resolveDocumentFormat(options: EditorOptions): 'markdown' | 'text' | 'html' {
    const path = editorFilePath(options);
    if (path && options.resolveContentFormat) return options.resolveContentFormat(path);
    if (!options.contentFormat && /\.html?$/i.test(path ?? '')) return 'html';
    return options.contentFormat ?? (!path || /\.(md|markdown|mdx)$/i.test(path) ? 'markdown' : 'text');
}

function isPluginConfig(value: unknown): value is PluginConfig {
    if (typeof value === 'string') return true;
    if (Array.isArray(value)) return typeof value[0] === 'string';
    return typeof value === 'object' && value !== null && ('name' in value || 'install' in value);
}

/** More-menu order for the document editor; only order is declared, buttons stay core-owned. */
const MORE_MENU_ORDER = ['copy-content', 'print-action', 'save-action', 'ai-action', 'toggle-line-wrapping', 'asset-manager'];

function pluginDefaults(options: MDxAdapterOptions, path?: string, getPath: () => string | undefined = () => path): Record<string, Record<string, any> | undefined> {
    const defaults: Record<string, Record<string, any> | undefined> = {};
    for (const [key, value] of Object.entries(options.defaultPluginOptions ?? {})) {
        if (typeof value === 'object' && value !== null) defaults[key] = value as Record<string, any>;
    }
    defaults['interaction:voice'] = {...voiceOptions(), ...defaults['interaction:voice']};
    defaults['interaction:ai-chat'] = {voice: voiceOptions(), ...defaults['interaction:ai-chat']};
    defaults['codeblock-controls'] = {wrapText: t('editor.wrap.label'), ...defaults['codeblock-controls']};
    defaults['interaction:codeblock-controls'] = {wrapText: t('editor.wrap.label'), ...defaults['interaction:codeblock-controls']};
    const titlebar = (defaults['core:titlebar'] ?? {}) as Record<string, unknown>;
    defaults['core:titlebar'] = { ...titlebar,
        mountTitleBar: titlebar.mountTitleBar ?? options.mountTitleBar,
        aiCallback: titlebar.aiCallback ?? (path && options.hostContext?.chatFromFile ? async (editor: MDxEditor) => {
            const reference = fileReference(editor); await editor.flushPendingSave();
            await options.hostContext!.chatFromFile!(reference);
        } : undefined),
        onSidebarToggle: titlebar.onSidebarToggle ?? (options.hostContext ? () => options.hostContext!.toggleSidebar() : undefined),
        saveCallback: async (editor: MDxEditor) => { await editor.save(); },
        overflowActions: titlebar.overflowActions ?? true,
        inlineActions: titlebar.inlineActions ?? ['copy-content', 'ai-action'],
        // Public ordering contract: the panel keeps its buttons, the host only declares order.
        actionOrder: titlebar.actionOrder ?? MORE_MENU_ORDER,
        mountMoreMenu: (container: HTMLElement, editor: MDxEditor, primary: HTMLElement) => {
            const provided = typeof titlebar.mountMoreMenu === 'function' ? titlebar.mountMoreMenu(container, editor, primary) : undefined;
            const file = mountFileMenu(container, editor, options, getPath);
            return () => {file(); if (typeof provided === 'function') provided();};
        },
        presentButton: (id: string, button: HTMLButtonElement) => {
            const provided = typeof titlebar.presentButton === 'function' ? titlebar.presentButton(id, button) : undefined;
            const navigation = id === 'toggle-sidebar' ? installNavigationButtonPresentation(button) : undefined;
            if (!navigation && typeof provided !== 'function') return;
            return () => {navigation?.(); if (typeof provided === 'function') provided();};
        },
        mountActions: titlebar.mountActions ?? (!options.mountTitleBar && options.mountWindowList ? (container: HTMLElement) => {
            container.dataset.editorMobileNavigation = 'embedded';
            const cleanup = options.mountWindowList!(container);
            return () => {cleanup(); delete container.dataset.editorMobileNavigation;};
        } : undefined),
    };
    return defaults;
}

/** Validation happens before any editor DOM, asset access or save callback is constructed. */
export function adaptEditorOptions(options: MDxAdapterOptions): MDxEditorFactoryConfig {
    normalizeEditorOptions(options);
    let path = editorFilePath(options);
    const host = createDocumentHost(options);
    const rename = host.renameDocument;
    if (rename) host.renameDocument = async (current, title) => {
        const result = await rename(current, title); path = result.path; return result;
    };
    const defaults = pluginDefaults(options, path, () => path);
    const titlebar = defaults['core:titlebar']!;
    const fileAssets = options.fileResource?.assets;
    const assets = options.fileResource
        ? createFileResourceAssetProvider(options.fileResource, () => path, options.signal)
        : createAssetProvider(options.files?.fs, () => path, options.assets);
    const plugins = (options.plugins ?? []).filter(isPluginConfig);
    if (!options.studyStore && options.files && path && !options.readOnly && plugins.some(plugin => plugin === 'cloze:cloze' || Array.isArray(plugin) && plugin[0] === 'cloze:cloze')) plugins.push(new StudyTrackingPlugin(options.files.fs));
    if ((options.fileResource ? fileAssets : assets) && titlebar.enableAssetManager !== false && !plugins.includes('-ui:asset-manager')) {
        plugins.push(new AssetManagerPlugin(options.files?.fs, () => path, options.assets, defaults['ui:asset-manager'], fileAssets));
    }
    const save = options.onSave ?? (path && options.hostContext?.saveContent ? (content: string) => options.hostContext!.saveContent!(path!, content) : undefined);
    return { htmlPolicy: options.htmlPolicy, scrollMode: options.scrollMode, signal: options.signal, documentPath: path, title: options.title, language: options.language,
        initialContent: options.initialContent, initialMode: options.initialMode, contentFormat: options.contentFormat, resolveContentFormat: options.resolveContentFormat,
        onDocumentPathChange: next => { path = next; },
        readOnly: options.readOnly, plugins, defaultPluginOptions: defaults, host, assets, translate: key => t(key as Parameters<typeof t>[0]),
        onSave: save ? async content => {
            const savedPath = path;
            await save(content);
            const activate=plugins.some(p=>p instanceof StudyTrackingPlugin)&&/^(?:\uFEFF?---[ \t]*\r?$|:::card )|--.+--/m.test(content);
            if(!options.studyStore)refreshStudyIndex(options.files, savedPath,activate);
        } : undefined,
        storeFactory: path&&(options.files||options.studyStore)?plugin=>{
            if(plugin==='cloze:memory'&&options.studyStore)return options.studyStore(path!);
            return options.files?createAdapterStore(options.files.fs,path!,plugin):undefined;
        }:undefined,
    };
}

async function construct(container: HTMLElement, options: MDxAdapterOptions, standard: boolean): Promise<AdaptedMDxEditor> {
    const config = adaptEditorOptions(options);
    const editor = await (standard ? createDefaultEditor : createEditor)(container, config) as AdaptedMDxEditor;
    if (options.readingPosition && resolveDocumentFormat(options) !== 'html') attachReadingPosition(editor, options.readingPosition);
    if (config.documentPath) attachTextChapterOutline(editor);
    const updatePath = editor.updateDocumentPath.bind(editor);
    const syncReadingFormat = () => {
        const format = editor.getDocumentFormat();
        if (format === 'markdown' && options.target?.kind === 'file') container.dataset.readingDocument = format;
        else if (format === 'text' && /\.(txt|text)$/i.test(editor.config.documentPath ?? '')) container.dataset.readingDocument = 'text';
        else delete container.dataset.readingDocument;
    };
    syncReadingFormat();
    editor.updateNodeId = path => {updatePath(path); syncReadingFormat();};
    const destroy = editor.destroy.bind(editor);
    editor.destroy = () => {
        const release = destroy();
        void release.then(() => {delete container.dataset.readingDocument;}, () => {});
        return release;
    };
    // Native title-bar renames go through the host's path listeners too.
    editor.updateDocumentPath = path => {
        if (path && path !== editor.config.documentPath) editor.updateNodeId(path);
    };
    return editor;
}
export const createMDxEditor = (container: HTMLElement, options: MDxAdapterOptions = {}) => construct(container, options, false);
export const defaultEditorFactory = (container: HTMLElement, options: MDxAdapterOptions) => construct(container, options, true);

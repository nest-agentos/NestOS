// ── Editor / UI contracts ──
export {
    IEditor,
    type EditorOptions,
    type EditorTarget,
    normalizeEditorOptions,
    editorFilePath,
    editorResourceId,
    type EditorHostContext,
    type ConfigurationFormControls,
    type EditorFileReference,
    type EditorEvent,
    type EditorEventMap,
    type EditorEventCallback,
    type SearchResultSource,
    type UnifiedSearchResult,
    type Heading,
    type CollapseExpandResult
} from './interfaces/IEditor';
export { type EditorFactory } from './interfaces/IEditorFactory';
export type {EditorFileAsset, EditorFileAssets, EditorFileResource} from './interfaces/EditorFileResource';
export {ViewEditor} from './components/ViewEditor';

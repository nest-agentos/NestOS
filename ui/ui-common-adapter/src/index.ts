// @nestos/ui-common-adapter — shared UI components, contracts, and browser utilities.

export * from './editor';
export type {Heading, UnifiedSearchResult, CollapseExpandResult, EditorEventMap, EditorEvent, EditorEventCallback} from './editor';

// ── UI components ──
export * from './components/BaseSettingsEditor';
export {Modal, Toast, showConfirmDialog} from './components/UIComponents';
export type {ModalOptions} from './components/UIComponents';

// ── Browser utilities ──
export { copyText } from './utils/clipboard';
export { readUtf8File } from './utils/read-text-file';
export {installNavigationButtonPresentation, setTimePresentation} from './presentation';

export { SettingsAutoSave, SettingsValidationError, requestSettingsSave } from './components/SettingsAutoSave';
export type { SettingsSave } from './components/SettingsAutoSave';

export * from '@nestos/ui-common';
export {voiceOptions} from './voice';

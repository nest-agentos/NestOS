import './styles/chat';
import {diagnoseDictation} from './shell/dictation-diagnostics';
export { createSessionChatBinding, createSessionChatView } from './independent/session';
export type {SessionChatView} from './independent/session';
export type { SessionChatBindingOptions } from './independent/session';
export { createNativeChatBinding, createNativeChatView, replaceNativeChatBinding } from './independent/native';
export type {NativeChatView} from './independent/native';
export type { NativeChatBindingOptions } from './independent/native';

export type {NativeCommandProvider} from './independent/native-composer';
export {createLazyImageEditingPort as createImageEditingPort} from './independent/image-chat-view';
export type {ImageEditingHost, ImageAssetMetadata} from './independent/image-editing';

export type {ImageChatOptions} from './independent/image-chat-view';

export type {InteractionDraftStorage, InteractionDraftScope, InteractionDraftContent, InteractionDraftRecord, InteractionDraftWrite} from './domain/interaction-draft';
export {InteractionDraftPersistence} from './services/InteractionDraftPersistence';

export {prepareSessionChatRequest} from './independent/session-submission';

export {replaceSessionChatBinding} from './independent/session-view';
export {ChatProjection} from './independent/projection';
export {presentChatMention, sessionReferenceCandidates, sessionReferenceExcerpt} from './independent/session-references';

export {createOutputView, type OutputEntry, type OutputViewOptions} from '@nestos/llm-ui';
import {createComposerInput, type ComposerInputHandle, type ComposerInputOptions} from '@nestos/llm-ui';
export {presentChatButton} from './independent/button-presentation';
import {presentChatButton} from './independent/button-presentation';

export type {ComposerInputHandle, ComposerInputOptions};
export function createChatComposerInput(container: HTMLElement, options: Omit<ComposerInputOptions, 'presentButton'>): ComposerInputHandle {
    return createComposerInput(container, {onDictationDiagnostic: diagnoseDictation, ...options, presentButton: presentChatButton});
}

export {diagnoseDictation};
export {loadChatRendering} from './independent/content-rendering';

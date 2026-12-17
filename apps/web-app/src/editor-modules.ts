import {moduleLoader, preloadProjectWorkspace} from '@nestos/app-shell/startup';

export const loadChatEditor = moduleLoader(() => import('@nestos/llm-ui-adapter/session-editor'));
export const loadFlowEditor = moduleLoader(() => import('@nestos/llm-ui-adapter/chat'));
export const loadNativeEditor = moduleLoader(() => import('@nestos/llm-ui-adapter/conversation'));

/** Fetch only the active route's code alongside the authenticated bootstrap. */
export async function preloadBrowserEditor(type?: string): Promise<void> {
    if (type === 'flows') await loadFlowEditor();
    if (type === 'chat' || type === 'native') {
        await Promise.all([type === 'chat' ? loadChatEditor() : loadNativeEditor(), preloadProjectWorkspace()]);
    }
}

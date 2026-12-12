import {ACTION_ICONS, t} from '@nestos/common';
import type {ContextMenuBuilder} from '@nestos/ui-common-adapter';
import type {BrowserAction, BrowserNode} from '@nestos/vfs-ui';
import type {AssistantShortcut} from './assistant-shortcuts';

export const ASSISTANT_ADD_EVENT = 'nestos:assistant-add-shortcut';
export type ShortcutRequest = Omit<AssistantShortcut, 'id'>;
/** Navigation owns the target; the application menu owns validation and persistence. */
export function requestAssistantShortcut(item: ShortcutRequest): void {
    document.dispatchEvent(new CustomEvent(ASSISTANT_ADD_EVENT, {detail: item}));
}
function shortcutMenu() {
    return {id: 'assistant-add-shortcut', label: t('assistant.addToShortcuts'), iconHTML: ACTION_ICONS.favorite};
}
export function assistantShortcutBrowserAction(target: (node: BrowserNode) => ShortcutRequest): BrowserAction {
    return {...shortcutMenu(), placements: ['menu'], run: async context => {
        if (context.target) requestAssistantShortcut(target(context.target));
    }};
}
export function withAssistantShortcut<T extends object>(build: ContextMenuBuilder<T>, target: (item: T) => ShortcutRequest): ContextMenuBuilder<T> {
    return (item, defaults) => {
        const shortcut = target(item);
        return [...build(item, defaults), {...shortcutMenu(), onClick: () => requestAssistantShortcut(shortcut)}];
    };
}

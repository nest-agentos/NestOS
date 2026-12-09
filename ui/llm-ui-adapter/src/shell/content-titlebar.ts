import type {EditorOptions} from '../contracts';

import type {ToolbarContext} from '@nestos/llm-ui';
const mounted = new WeakMap<HTMLElement, () => void>();

/** Consume public header slots without querying the independent chat DOM. */
export function mountEditorTitleBar(root: HTMLElement, options: Pick<EditorOptions, 'mountTitleBar' | 'mountConversationActions'>, context: ToolbarContext, title?: HTMLElement, contextEmbedded = !!title): () => void {
    const header = context.header;
    mounted.get(root)?.();
    const actions = options.mountConversationActions ? document.createElement('span') : undefined;
    const remove = actions && options.mountConversationActions?.(actions);
    const releaseActions = () => {remove?.(); actions?.remove();};
    if (!options.mountTitleBar || !header) {
        if (actions) (header?.extra ?? root).append(actions);
        return releaseActions;
    }
    const hidden = header.title.hidden; if (title) header.title.hidden = true;
    root.dataset.hostTitlebar = 'true';
    const release = options.mountTitleBar(root, {title: title ?? header.title, contextEmbedded, editable: !!title,
        actions: [header.status, header.extra, header.primary], trailing: actions ? [actions] : undefined, menu: header.menu, menuBody: header.menuBody});
    let closed = false;
    const destroy = () => {if (closed) return; closed = true;
        try {release();} finally {releaseActions();} header.title.hidden = hidden; delete root.dataset.hostTitlebar;
        if (mounted.get(root) === destroy) mounted.delete(root);
    };
    mounted.set(root, destroy); return destroy;
}

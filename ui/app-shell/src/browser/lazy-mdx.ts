import type { EditorFactory } from '@nestos/ui-common-adapter';

export const loadMdxEditor = () => import('@nestos/mdx-adapter');

/** The file editor is only needed when a document opens, after the VFS sidebar paints. */
export const lazyMdxEditorFactory: EditorFactory = async (container, options) =>
    (await loadMdxEditor()).defaultEditorFactory(container, options);

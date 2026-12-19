import type {ChatOptions} from '@nestos/llm-ui';

/** Load the renderer when a chat part or print action first needs it. */
export const loadChatRendering: NonNullable<ChatOptions['loadRendering']> = async () => {
    const [renderer] = await Promise.all([import('@nestos/mdxeditor/render'), import('@nestos/mdxeditor/render.css')]);
    return renderer.contentRendering;
};

import type {ChatOptions} from '@nestos/llm-ui';

/** Load the renderer when a chat part or print action first needs it. */
export const loadChatRendering: NonNullable<ChatOptions['loadRendering']> = async () =>
    (await import('@nestos/mdxeditor/render')).contentRendering;

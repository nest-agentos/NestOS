import {expect, it, vi} from 'vitest';
import type {ChatOptions} from '@nestos/llm-ui';
import {prepareImageChatOptions} from './image-chat-view';

it('shares one image editor on first image use and retires it with the view', async () => {
    const dispose = vi.fn(), prepare = vi.fn(async file => file);
    const createImageEditingPort = vi.fn(() => ({dispose, prepare}));
    const load = vi.fn(() => ({createImageEditingPort}));
    vi.doMock('./image-editing', load);
    try {
        const options = prepareImageChatOptions({} as ChatOptions, {
            getResize: () => ({mode: 'max-edge', maxEdge: 1600}),
            read: vi.fn(), upload: vi.fn(), loadMetadata: vi.fn(), saveMetadata: vi.fn(),
        });
        const port = options.imageEditing!, request = {signal: new AbortController().signal};
        const text = new File([], 'text.txt', {type: 'text/plain'});
        expect(await port.prepare!(text, request)).toBe(text);
        expect(load).not.toHaveBeenCalled();
        const image = new File([], 'file.png', {type: 'image/png'});
        await Promise.all([port.prepare!(image, request), port.prepare!(image, request)]);
        expect(createImageEditingPort).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledTimes(2);
        await options.release!();
        expect(dispose).toHaveBeenCalledOnce();
        await expect(port.prepare!(image, request)).rejects.toMatchObject({name: 'AbortError'});
    } finally {vi.doUnmock('./image-editing');}
});

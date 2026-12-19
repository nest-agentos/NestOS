import {IMAGE_PROCESSOR_VERSION, resolveResize} from '@nestos/image-parser/processing';
import {loadChatRendering} from './content-rendering';
import {diagnoseDictation} from '../shell/dictation-diagnostics';
import {chatAttachmentMenu} from '../shell/chat-attachment-menu';
import {disposeEditorResources} from '../shell/editor-disposal';
import {presentChatButton} from './button-presentation';
import type {ChatOptions} from '@nestos/llm-ui';
import type {createImageEditingPort, ImageEditingHost} from './image-editing';
export type ImageChatOptions = Omit<ChatOptions, 'source' | 'actions' | 'operations'> & {readonly images?: ImageEditingHost};

/** Prepare view-owned image resources; processors and storage still belong to the host. */
export function prepareImageChatOptions(options: ChatOptions, images?: ImageEditingHost): ChatOptions {
    const lifetime = new AbortController(), port = images && !options.imageEditing ? lazyImages(images, lifetime.signal) : undefined;
    const configured: ChatOptions = {deferVoice: true, ...options, loadRendering: options.loadRendering ?? loadChatRendering,
        onDictationDiagnostic: options.onDictationDiagnostic ?? diagnoseDictation, presentButton: options.presentButton ?? presentChatButton, attachmentMenu: options.attachmentMenu ?? chatAttachmentMenu(),
        ...(images ? {imageEditing: options.imageEditing ?? port, upload: options.upload ?? images.upload.bind(images),
            assets: options.assets ?? {read: async (id: string) => (await images.read({id, name: id}, {signal: lifetime.signal})).arrayBuffer()}} : {})};
    return {...configured, release: () => disposeEditorResources([() => options.release?.(),
        () => lifetime.abort(), () => port?.dispose()])};
}

function lazyImages(host: ImageEditingHost, lifetime: AbortSignal): ReturnType<typeof createImageEditingPort> {
    let pending: Promise<ReturnType<typeof createImageEditingPort>> | undefined;
    const load = async (signal: AbortSignal) => {
        lifetime.throwIfAborted(); signal.throwIfAborted();
        const port = await (pending ??= import('./image-editing').then(module => {
            lifetime.throwIfAborted();
            return module.createImageEditingPort(host);
        }).catch(error => {pending = undefined; throw error;}));
        lifetime.throwIfAborted(); signal.throwIfAborted();
        return port;
    };
    return {
        getRevision: () => JSON.stringify([resolveResize(host.getResize()), host.processor?.version ?? IMAGE_PROCESSOR_VERSION]),
        subscribe: changed => host.subscribeResize?.(changed) ?? (() => {}),
        prepare: async (file, options) => file.type.startsWith('image/')
            ? (await load(options.signal)).prepare!(file, options) : file,
        uploaded: async (file, ref, options) => {
            if (file.type.startsWith('image/')) await (await load(options.signal)).uploaded!(file, ref, options);
        },
        refresh: async (items, options) => (await load(options.signal)).refresh!(items, options),
        edit: async (items, id, options) => (await load(options.signal)).edit(items, id, options),
        dispose: async () => {await pending?.then(port => port.dispose(), () => {});},
    };
}

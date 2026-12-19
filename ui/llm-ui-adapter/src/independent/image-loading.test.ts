// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {DraftFilesCodec, readDraftFiles} from '../services/DraftFilesCodec';
import {StoredChatImages} from './stored-chat-images';
import {createImageEditingPort} from '../independent';
import '../conversation';
import '../shell/drafts/ChatDraftEditor';
import '../shell/IndependentSessionEditor';
import '../shell/RemoteConversationEditor';
import {chatSettings} from './text-settings';
import {DeferredImageAttachments} from '../components/input/deferred-image-attachments';

const loads = vi.hoisted(() => ({engine: vi.fn(), processing: vi.fn(), source: vi.fn()}));
vi.mock('@nestos/image-parser', () => {loads.engine(); return {};});
vi.mock('@nestos/image-parser/source', () => {loads.source(); return {};});
vi.mock('@nestos/image-parser/processing', async original => {loads.processing(); return original();});

it('keeps text-only routes free of the parser and validates image metadata before reading any asset', async () => {
    const text = {id: 'text', type: 'text/plain', name: 'note.txt', lastModified: 0};
    const store = new StoredChatImages({read: vi.fn(), upload: vi.fn()});
    await store.restore({}, await readDraftFiles([text]));
    const policy = {mode: 'original'} as const;
    expect(chatSettings({imageResize: JSON.stringify(policy)}).imageResize).toEqual(policy);
    const port = createImageEditingPort(store.host(() => policy, vi.fn()));
    expect(port.getRevision!()).toContain('original');
    const request = {signal: new AbortController().signal};
    const file = new File([], text.name, text);
    expect(await port.prepare!(file, request)).toBe(file);
    expect(await port.refresh!([], request)).toEqual([]);
    await port.dispose();
    const images = new DeferredImageAttachments({getFiles: () => [file], setFiles: vi.fn(), getResize: () => policy, changed: vi.fn()});
    images.refresh(); await images.ready(); images.destroy();
    expect(loads.processing).not.toHaveBeenCalled();
    const read = vi.fn(), codec = new DraftFilesCodec({read, put: vi.fn()});
    const image = {id: 'image', revision: 0, original: text, spec: {version: 1, selection: {kind: 'invalid'}}};
    await expect(codec.decode([text, {...text, image}])).rejects.toMatchObject({code: 'DRAFT_FILE_METADATA_INVALID'});
    expect(read).not.toHaveBeenCalled();
    expect(loads.processing).toHaveBeenCalledOnce();
    expect(loads.engine).not.toHaveBeenCalled();
    expect(loads.source).not.toHaveBeenCalled();
});

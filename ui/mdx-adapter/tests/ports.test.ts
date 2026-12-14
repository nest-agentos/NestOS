// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import { adaptEditorOptions } from '../src/factory';
import { createAssetProvider, createFileResourceAssetProvider } from '../src/assets';
import { AssetManagerPlugin } from '../src/asset-manager.plugin';
import { AssetManagerUI } from '../src/asset-manager.ui';
import type {MDxEditor, PluginContext} from '@nestos/mdxeditor';
import {studyIndex} from '../src/study-index';

it('rejects mismatched namespace and session contexts before touching storage', () => {
    const fs = { viewId: 'granted', driver: new Proxy({}, { get() { throw new Error('storage touched'); } }) };
    for (const target of [{ kind: 'file', path: '/note.md', namespaceId: 'other' },
        { kind: 'file', path: '/note.md', sessionId: 'other' }]) {
        expect(() => adaptEditorOptions({ target, files: { fs, sessionId: 'granted' } } as EditorOptions)).toThrow(/does not match/);
    }
});

it('confirms the document save while its study projection is still pending', async () => {
    const {manager} = await createVFS({rootBackend:new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const save = vi.fn(async () => {});
    const projection = Promise.withResolvers<void>();
    const refresh = vi.spyOn(studyIndex(fs), 'refreshSaved').mockReturnValue(projection.promise);
    const config = adaptEditorOptions({target:{kind:'file', path:'/note.md'}, files:{fs}, onSave:save});
    try {
        await config.onSave!('updated');
        expect(save).toHaveBeenCalledExactlyOnceWith('updated');
        expect(refresh).toHaveBeenCalledExactlyOnceWith('/note.md');
    } finally {
        projection.resolve(); refresh.mockRestore(); await manager.dispose();
    }
});

it('uses the moved document for save, assets and metadata stores', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({ parentPath: '/', name: 'old.md', content: 'old' });
    const save = vi.fn(async () => {});
    const config = adaptEditorOptions({ target: { kind: 'file', path: '/old.md' }, files: { fs },
        hostContext: { saveContent: save, toggleSidebar() {}, navigate: async () => {} } });
    try {
        await fs.driver.rename('/old.md', 'new.md'); config.onDocumentPathChange!('/new.md');
        await config.onSave!('new'); expect(save).toHaveBeenCalledWith('/new.md', 'new');
        const binary = new Uint8Array([1, 2, 3]).buffer;
        await config.assets!.upload!('image.png', binary);
        expect(new Uint8Array((await config.assets!.read('image.png'))!)).toEqual(new Uint8Array(binary));
        const store = config.storeFactory!('test', 'id', '/new.md');
        await store.set('fold', true);
        await vi.waitFor(async () => expect((await fs.driver.getNode('/new.md'))!.metadata?._mdx_plugin_test).toEqual({ fold: true }));
        store.destroy?.(); expect(await fs.driver.exists('/old.md')).toBe(false);
    } finally { await manager.dispose(); }
});

it('rejects attachment traversal without accessing the granted view', async () => {
    const read = vi.fn(); const createFile = vi.fn();
    const provider = createAssetProvider(undefined, () => undefined, { driver: { readContent: read, createFile } } as any)!;
    for (const name of ['../secret', '/secret', 'nested/../secret', 'a\\b']) {
        expect(() => provider.read(name)).toThrow('Invalid attachment name');
        await expect(provider.upload!(name, new ArrayBuffer(0))).rejects.toThrow('Invalid attachment name');
    }
    expect(read).not.toHaveBeenCalled(); expect(createFile).not.toHaveBeenCalled();
});

it('declares UTF-8 for Markdown attachments in both file adapters', () => {
    const read = vi.fn();
    const local = createAssetProvider(undefined, () => undefined, { driver: { readContent: read } } as any)!;
    const resource = createFileResourceAssetProvider({stat: vi.fn(), assets: {read, list: vi.fn()}}, () => '/note.md')!;
    for (const provider of [local, resource]) {
        expect(provider.mimeType?.('report.md')).toBe('text/markdown;charset=utf-8');
        expect(provider.mimeType?.('image.png')).toBe('image/png');
    }
});

it('reads relative images in the document mount and follows document moves', async () => {
    const bytes = new Uint8Array([1, 2]).buffer;
    const readContent = vi.fn(async () => bytes);
    const fs = { driver: { readContent }, discoveryRoot: (path: string) => path.startsWith('/workspace/') ? '/workspace' : '/other' } as any;
    let document = '/workspace/docs/README.md';
    const provider = createAssetProvider(fs, () => document)!;
    const signal = new AbortController().signal;
    await expect(provider.readDocumentImage!('c4/rendered/06-deployment.png', signal)).resolves.toEqual({ data: bytes, mimeType: 'image/png' });
    expect(readContent).toHaveBeenLastCalledWith('/workspace/docs/c4/rendered/06-deployment.png', {encoding: 'binary', signal});
    document = '/workspace/new/docs/README.md';
    await provider.readDocumentImage!('../a%20b.svg?raw=1', signal);
    expect(readContent).toHaveBeenLastCalledWith('/workspace/new/a b.svg', {encoding: 'binary', signal});
    for (const reference of ['../../../other/image.png', '..%2Fimage.png', 'https://outside/image.png', 'folder/..%5Cimage.png', '../note.md']) {
        await expect(provider.readDocumentImage!(reference, signal)).rejects.toThrow();
    }
    expect(readContent).toHaveBeenCalledTimes(2);
});

it('passes public embedding options through without assigning conversation policy', () => {
    const embedded = adaptEditorOptions({ scrollMode: 'host', htmlPolicy: 'literal' });
    expect(embedded.scrollMode).toBe('host'); expect(embedded.htmlPolicy).toBe('literal');
    const defaults = adaptEditorOptions({});
    expect(defaults.scrollMode).toBeUndefined(); expect(defaults.htmlPolicy).toBeUndefined();
});

it('uses the host file resource for rename and subsequent document and attachment operations', async () => {
    const path = '/folder:mine/@files/notes.md', moved = '/folder:mine/@files/moved.md';
    const data = new Uint8Array([1, 2]).buffer, signal = new AbortController().signal;
    const rename = vi.fn(async () => ({path: moved, title: 'moved'}));
    const stat = vi.fn(async () => ({createdAt: 1, modifiedAt: 2}));
    const readDocumentImage = vi.fn(async () => ({data, mimeType: 'image/png'}));
    const assets = {read: vi.fn(async () => data),
        upload: vi.fn(async () => ({name: 'attached.png'})), list: vi.fn(async () => []), prune: vi.fn(async () => 1)};
    const saveContent = vi.fn(async () => {});
    const config = adaptEditorOptions({target: {kind: 'file', path}, signal, fileResource: {stat, rename, readDocumentImage, assets},
        hostContext: {saveContent, toggleSidebar() {}, navigate: async () => {}}});
    expect(stat).not.toHaveBeenCalled(); expect(assets.list).not.toHaveBeenCalled();
    expect(config.storeFactory).toBeUndefined();
    await expect(config.host!.renameDocument!(path, 'moved')).resolves.toEqual({path: moved, title: 'moved'});
    expect(rename).toHaveBeenCalledWith(path, 'moved');
    await config.onSave!('updated'); expect(saveContent).toHaveBeenCalledWith(moved, 'updated');
    await config.assets!.readDocumentImage!('../image.png', signal);
    expect(readDocumentImage).toHaveBeenCalledWith(moved, '../image.png', signal);
    await config.assets!.upload!('attached.png', data); expect(assets.upload).toHaveBeenCalledWith(moved, 'attached.png', data);
    await config.assets!.read('attached.png'); expect(assets.read).toHaveBeenCalledWith(moved, 'attached.png', signal);
    await config.assets!.prune!(); expect(assets.prune).toHaveBeenCalledWith(moved);
    expect(() => config.assets!.read('../secret')).toThrow('Invalid attachment name');
    expect(assets.read).toHaveBeenCalledTimes(1);
});

it('resolves relative images for files on mounts that do not support attachments', async () => {
    const path = '/folder:mine/@files/notes.md', signal = new AbortController().signal;
    const readDocumentImage = vi.fn(async () => ({data: new ArrayBuffer(0), mimeType: 'image/png'}));
    const config = adaptEditorOptions({target: {kind: 'file', path}, fileResource: {stat: async () => null, readDocumentImage}});
    await config.assets?.readDocumentImage?.('image.png', signal);
    expect(readDocumentImage).toHaveBeenCalledWith(path, 'image.png', signal);
    expect(config.plugins).toEqual([]);
    expect(config.assets?.upload).toBeUndefined();
    await expect(config.assets?.read('image.png')).resolves.toBeNull();
});

it('loads attachment metadata and batches explicit deletes through a resource port', async () => {
    const path = '/folder:mine/@files/notes.md';
    let names = ['notes.pdf', 'draft.pdf'];
    const list = vi.fn(async (_path: string, _signal?: AbortSignal) => names.map(name => ({name, size: 1024, createdAt: 1_700_000_000_000})));
    const read = vi.fn(async () => new ArrayBuffer(0));
    const remove = vi.fn(async (_path: string, removed: readonly string[]) => { names = names.filter(name => !removed.includes(name)); });
    const plugin = new AssetManagerPlugin(undefined, () => path, undefined, {}, {list, read, remove});
    const registerCommand = vi.fn(), editor = {getText: () => '![](related.png)'} as MDxEditor;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
        plugin.install({registerCommand, pluginManager: {editorInstance: editor}} as unknown as PluginContext);
        expect(list).not.toHaveBeenCalled();
        await registerCommand.mock.calls[0]![1]();
        const signal = list.mock.calls[0]?.[1];
        expect(list).toHaveBeenCalledWith(path, expect.any(AbortSignal));
        expect(document.querySelectorAll('.mdx-asset-item')).toHaveLength(2);
        expect(read).not.toHaveBeenCalled();
        document.querySelector<HTMLButtonElement>('.mdx-clean-btn')!.click();
        await vi.waitFor(() => expect(document.querySelector('.mdx-asset-list')?.textContent).toContain('暂无附件'));
        expect(remove).toHaveBeenCalledOnce(); expect(remove).toHaveBeenCalledWith(path, ['notes.pdf', 'draft.pdf']);
        expect(signal?.aborted).toBe(true);
    } finally { plugin.destroy(); confirm.mockRestore(); }
});

it('reads attachment previews only when visible and cancels pending reads on close', async () => {
    const observe = vi.fn(), disconnect = vi.fn();
    let notify!: IntersectionObserverCallback;
    vi.stubGlobal('IntersectionObserver', class {
        observe = observe;
        unobserve() {}
        disconnect = disconnect;
        constructor(callback: IntersectionObserverCallback) {notify = callback;}
    });
    const read = vi.fn((_name: string, signal?: AbortSignal) => new Promise<ArrayBuffer | null>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), {once: true});
    }));
    const ui = new AssetManagerUI({list: async () => [{name: 'preview.png', createdAt: 1}], read}, null);
    try {
        await ui.show();
        expect(read).not.toHaveBeenCalled();
        const image = observe.mock.calls[0]![0] as HTMLImageElement;
        notify([{target: image, isIntersecting: true} as IntersectionObserverEntry], {} as IntersectionObserver);
        expect(read).toHaveBeenCalledWith('preview.png', expect.any(AbortSignal));
        ui.close();
        expect(read.mock.calls[0]?.[1]?.aborted).toBe(true);
        expect(disconnect).toHaveBeenCalledOnce();
        expect(document.querySelector('.mdx-asset-modal')).toBeNull();
    } finally {ui.close(); vi.unstubAllGlobals();}
});

it('checks attachment capability once per in-flight group, observes revocation and rejects reserved names',async()=>{
    const capabilitiesAt=vi.fn().mockResolvedValueOnce({assets:true}).mockResolvedValue({assets:false});
    const getAsset=vi.fn(async()=>new Uint8Array([1,2]));
    const provider=createAssetProvider({capabilitiesAt,meta:{assets:{getAsset}}} as any,()=>'/a.md')!;
    const results=await Promise.all(['a.jpg','b.jpg','c.png'].map(name=>provider.read(name)));
    expect(results[1]).toEqual(new Uint8Array([1,2]).buffer);
    expect(capabilitiesAt).toHaveBeenCalledTimes(1);
    for(const name of ['../a','a/b','.hidden'])expect(await provider.read(name)).toBeNull();
    expect(await provider.read('a.jpg')).toBeNull();
    expect(capabilitiesAt).toHaveBeenCalledTimes(2);expect(getAsset).toHaveBeenCalledTimes(3);
});

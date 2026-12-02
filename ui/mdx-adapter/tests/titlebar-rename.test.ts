// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { CoreTitleBarPlugin } from '@nestos/mdxeditor';
import { renameDocument } from '../src/document-host';
import { defaultEditorFactory } from '../src/factory';

it('renames from the actual filename, preserving its suffix until explicitly replaced', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const fs = await manager.openFileSystem('/');
    await fs.driver.createFile({ parentPath: '/', name: 'notes.prj', content: 'keep' });
    const container = document.createElement('div'); document.body.append(container);
    const events = new Map<string, Array<(payload: any) => void>>();
    const listen = (name: string, callback: (payload: any) => void) => {
        events.set(name, [...events.get(name) ?? [], callback]); return () => {};
    };
    const emit = (name: string, payload: unknown) => events.get(name)?.forEach(callback => callback(payload));
    let path = '/notes.prj';
    const editor = { getMode: () => 'edit', container, config: { title: 'notes', documentPath: path, host: { renameDocument: (current: string, title: string) => renameDocument(fs, current, title) } },
        updateDocumentPath: (next: string) => { path = next; editor.config.documentPath = next; },
        setTitle: (title: string) => emit('setTitle', { title }),
    };
    const context = { listen, on: listen, getFileSystem: () => fs, getCurrentNodeId: () => path };
    const plugin = new CoreTitleBarPlugin();
    try {
        plugin.install(context as any);
        emit('editorPostInit', { editor, pluginManager: { getTitleBarButtons: () => [] } });
        const input = container.querySelector('input')!;
        expect(input.value).toBe('notes');
        for (const [requested, filename, title] of [
            ['draft', 'draft.prj', 'draft'],
            ['draft.md', 'draft.md', 'draft'],
            ['final', 'final.md', 'final'],
            ['final.md', 'final.md', 'final'],
        ]) {
            const previous = path;
            input.value = requested; input.dispatchEvent(new Event('blur'));
            await vi.waitFor(() => { expect(path).toBe('/' + filename); expect(input.value).toBe(title); });
            expect(await fs.driver.readContent(path, { encoding: 'utf-8' })).toBe('keep');
            if (previous !== path) expect(await fs.driver.exists(previous)).toBe(false);
        }
    } finally { plugin.destroy(); container.remove(); await manager.dispose(); }
});

it('reports native title-bar renames to host path listeners', async () => {
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
    const container = document.createElement('div'); document.body.append(container);
    const rename = vi.fn(async () => ({path: '/moved.md', title: 'moved'}));
    const editor = await defaultEditorFactory(container, {target: {kind: 'file', path: '/notes.md'}, title: 'notes',
        initialContent: '# Notes', fileResource: {stat: async () => null, rename}});
    try {
        const update = editor.updateNodeId;
        const moved = editor.updateNodeId = vi.fn(update);
        const title = container.querySelector<HTMLInputElement>('.mdx-editor-titlebar__title')!;
        title.value = 'moved'; title.dispatchEvent(new Event('blur'));
        await vi.waitFor(() => expect(moved).toHaveBeenCalledWith('/moved.md'));
        expect(rename).toHaveBeenCalledWith('/notes.md', 'moved');
        expect(editor.config.documentPath).toBe('/moved.md');
        editor.updateDocumentPath('/moved.md');
        expect(moved).toHaveBeenCalledTimes(1);
        editor.updateNodeId('/external.md');
        expect(editor.config.documentPath).toBe('/external.md');
    } finally {await editor.destroy(); container.remove(); vi.unstubAllGlobals();}
});

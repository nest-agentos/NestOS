// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { bindApplicationBackend } from '@nestos/app-core/host';
import type { LocalApplicationServices } from '@nestos/app-contracts/services';
import { Workbench } from '../src/core/Workbench';
import { withInitialDirectory, withInitialFile } from '../src/browser/initial-directory';
import {ClientWorkbenchState} from '../src/persistence/client-workbench-state';
import { VfsJsonStore } from '../src/persistence/vfs-json-store';
import { VfsUIPersistence } from '../src/persistence/vfs-ui-state-store';

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanup.splice(0).reverse()) await close(); document.body.replaceChildren(); vi.restoreAllMocks(); });
async function fixture() {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }); cleanup.push(() => manager.dispose());
    const root = await manager.openFileSystem('/');
    await root.driver.createDirectory({ parentPath: '/home/admin', name: 'notes', recursive: true });
    const fs = await manager.openFileSystem('/home/admin/notes');
    await fs.driver.createFile({ parentPath: '/', name: 'note.md', content: 'body' });
    const backend = bindApplicationBackend({ vfs: manager, kernel: {kernel: {}} } as LocalApplicationServices);
    return { manager, fs, backend };
}
it('consumes explicit metadata once for a matching path and revision and drops it on mutation', async () => {
    const {fs} = await fixture(), files = {fs, cwd: '/'}, path = '/note.md';
    const metadata = {revision: fs.revision, node: await fs.driver.getNode(path)};
    const reads = vi.spyOn(fs.driver, 'getNode');
    expect(withInitialFile(files, '/other.md', metadata)).toBe(files);
    const first = withInitialFile(files, path, metadata).fs;
    expect(await first.driver.getNode(path)).toEqual(metadata.node);
    expect(reads).not.toHaveBeenCalled();
    await first.driver.getNode(path);
    expect(reads).toHaveBeenCalledOnce();
    const pending = withInitialFile(files, path, metadata).fs, stop = pending.on('node:renamed', () => {});
    await fs.driver.rename(path, 'renamed.md');
    expect(await pending.driver.getNode(path)).toBeNull();
    const oldMount = {...metadata, revision: fs.revision - 1};
    expect(await withInitialFile(files, path, oldMount).fs.driver.getNode(path)).toBeNull();
    stop();
});
async function preparedNote() {
    const {fs} = await fixture(), path = '/note.md';
    const metadata = {node: await fs.driver.getNode(path), revision: fs.revision,
        initialText: {kind: 'notes' as const, path, text: 'seed', revision: 'v1'}};
    const reads = vi.spyOn(fs.driver, 'readContent');
    const view = withInitialFile({fs, cwd: '/'}, path, metadata).fs;
    expect(metadata).not.toHaveProperty('initialText');
    return {source: fs, view, path, reads};
}
it('consumes only the first versioned whole editor read and uses live reads thereafter', async () => {
    const {view, path, reads} = await preparedNote();
    const onRevision = vi.fn(), read = () => view.driver.readContent(path, {encoding: 'binary', onRevision});
    expect(new TextDecoder().decode(await read())).toBe('seed');
    expect(onRevision).toHaveBeenCalledExactlyOnceWith('v1');
    expect(reads).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(await read())).toBe('body');
    expect(reads).toHaveBeenCalledOnce();
});
it('invalidates the versioned body on a rename before the editor reads it', async () => {
    const {source, view, path, reads} = await preparedNote();
    const stop = view.on('node:renamed', vi.fn());
    await source.driver.rename(path, 'renamed.md');
    await expect(view.driver.readContent(path, {encoding: 'binary', onRevision: vi.fn()})).rejects.toMatchObject({code: 'ENOENT'});
    expect(reads).toHaveBeenCalledOnce();
    stop();
});
it.each([{offset: 1}, {length: 2}, {ifRevision: 'v2'}, {representation: 'bytes' as const}])(
    'routes non-editor reads to the live port and drops the pending body %o', async options => {
        const {view, path, reads} = await preparedNote();
        const onRevision = vi.fn();
        reads.mockResolvedValue(new TextEncoder().encode('live').buffer);
        await view.driver.readContent(path, {encoding: 'binary', onRevision, ...options});
        expect(reads).toHaveBeenCalledExactlyOnceWith(path, {encoding: 'binary', onRevision, ...options});
        expect(new TextDecoder().decode(await view.driver.readContent(path, {encoding: 'binary', onRevision}))).toBe('live');
        expect(reads).toHaveBeenCalledTimes(2);
    });
it('consumes one aggregated root and UI snapshot without secondary reads or creating an editor', async () => {
    const f = await fixture();
    await f.fs.driver.createFile({ parentPath: '/', name: '.gitignore', content: 'hidden.log\n' });
    await f.fs.driver.createFile({ parentPath: '/', name: 'hidden.log', content: 'hidden' });
    await f.backend.writeUiDocuments({'notes.favorites': [{path: '/note.md', directory: false}]});
    const view = await f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes', fileFavorites: true });
    const fs = withInitialDirectory(view.files.fs, view.directory), reads = vi.spyOn(f.fs.driver, 'readContent'), listing = vi.spyOn(f.fs.driver, 'getChildren'), type = vi.spyOn(f.fs.driver, 'getNodeType');
    const uiRead = vi.spyOn(f.backend, 'readUiDocuments'), store = new VfsJsonStore(f.backend); store.seed(view.documents);
    const state = new VfsUIPersistence(store), sidebar = document.createElement('div'), editor = document.createElement('div'); document.body.append(sidebar, editor);
    const [uiPersistence, workbenchState] = await Promise.all([state.port('notes'), new ClientWorkbenchState('test').port('notes')]);
    const factory = vi.fn();
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: editor, editorFactory: factory,
        scopeId: 'notes', favoriteDocuments: f.backend, initialFavorites: view.documents['notes.favorites'],
        fileTypes: [{ extensions: ['.md', '.log'] }], uiPersistence, workbenchState }); cleanup.push(() => workbench.destroy());
    await workbench.start();
    expect(sidebar.querySelector('[data-section="favorites"] [aria-label="/note.md"]')).not.toBeNull();
    expect(sidebar.textContent).toContain('note'); expect(sidebar.textContent).not.toContain('hidden.log');
    expect(uiRead).not.toHaveBeenCalled(); expect(listing).not.toHaveBeenCalled(); expect(type).not.toHaveBeenCalled(); expect(reads).not.toHaveBeenCalled(); expect(factory).not.toHaveBeenCalled();
    await f.fs.driver.writeContent('/.gitignore', 'note.md\n');
    await workbench.refresh();
    expect(sidebar.querySelector('[data-item-id="/note.md"]')).toBeNull(); expect(sidebar.textContent).toContain('hidden');
    expect(listing).toHaveBeenCalled(); expect(reads).toHaveBeenCalled();
});
it('reuses a clean hidden workbench and refreshes after a mutation while hidden', async () => {
    const f = await fixture(), sidebar = document.createElement('div'), editor = document.createElement('div'); document.body.append(sidebar, editor);
    const workbench = new Workbench({ files: { fs: f.fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: editor,
        editorFactory: vi.fn(), fileTypes: [{ extensions: ['.md'] }] }); cleanup.push(() => workbench.destroy());
    await workbench.start();
    const listing = vi.spyOn(f.fs.driver, 'getChildren');
    await workbench.setVisible(false); await workbench.setVisible(true); expect(listing).not.toHaveBeenCalled();
    await workbench.setVisible(false);
    await f.fs.driver.createFile({ parentPath: '/', name: 'new.md', content: 'new' });
    expect(listing).not.toHaveBeenCalled();
    await workbench.setVisible(true); expect(listing).toHaveBeenCalledOnce(); expect(sidebar.textContent).toContain('new');
});
it('renders the first level while a restored child directory remains blocked', async () => {
    const f = await fixture(); await f.fs.driver.createDirectory({ parentPath: '/', name: 'folder' });
    await f.fs.driver.createFile({ parentPath: '/folder', name: 'child.md', content: 'child' });
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; }), original = f.fs.driver.getChildren.bind(f.fs.driver);
    vi.spyOn(f.fs.driver, 'getChildren').mockImplementation(async (path, options) => { if (path === '/folder') await blocked; return original(path, options); });
    const sidebar = document.createElement('div'), editor = document.createElement('div'); document.body.append(sidebar, editor);
    const workbench = new Workbench({ files: { fs: f.fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: editor,
        editorFactory: vi.fn(), uiPersistence: { load: () => ({ expandedFolderIds: ['/folder'] }), save() {} } });
    cleanup.push(async () => { finish(); await workbench.destroy(); });
    await workbench.start(); expect(sidebar.textContent).toContain('folder');
    expect(sidebar.textContent).not.toContain('child'); finish();
    await vi.waitFor(() => expect(sidebar.textContent).toContain('child'));
});
it('revalidates a normal workbench if hiding interrupts a refresh', async () => {
    const f = await fixture(), sidebar = document.createElement('div'), editor = document.createElement('div');
    document.body.append(sidebar, editor);
    const workbench = new Workbench({ files: { fs: f.fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: editor, editorFactory: vi.fn() });
    cleanup.push(() => workbench.destroy()); await workbench.start();
    const original = f.fs.driver.getChildren.bind(f.fs.driver);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; }); cleanup.push(() => finish());
    const reads = vi.spyOn(f.fs.driver, 'getChildren').mockImplementationOnce(async (...args) => { await blocked; return original(...args); });
    const refresh = workbench.refresh(); await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
    await workbench.setVisible(false); finish(); await refresh;
    await workbench.setVisible(true); expect(reads).toHaveBeenCalledTimes(2);
});
it('discards initial metadata when an observed mutation precedes the first tree read', async () => {
    const f = await fixture();
    const view = await f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes' });
    const fs = withInitialDirectory(view.files.fs, view.directory);
    const sidebar = document.createElement('div'), editor = document.createElement('div'); document.body.append(sidebar, editor);
    const workbench = new Workbench({ files: { fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: editor, editorFactory: vi.fn() });
    cleanup.push(() => workbench.destroy());
    await f.fs.driver.createFile({ parentPath: '/', name: 'fresh.md', content: 'fresh' });
    const listing = vi.spyOn(f.fs.driver, 'getChildren');
    await workbench.start();
    expect(listing).toHaveBeenCalledOnce(); expect(sidebar.textContent).toContain('fresh');
});

it('revalidates on a later revisit so unobserved external writes do not leave the tree cached indefinitely', async () => {
    const f = await fixture(), now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const sidebar = document.createElement('div'), editor = document.createElement('div'); document.body.append(sidebar, editor);
    const workbench = new Workbench({ files: { fs: f.fs, cwd: '/' }, sidebarContainer: sidebar, editorContainer: editor, editorFactory: vi.fn() });
    cleanup.push(() => workbench.destroy()); await workbench.start();
    const listing = vi.spyOn(f.fs.driver, 'getChildren');
    await workbench.setVisible(false); now.mockReturnValue(15001); await workbench.setVisible(true);
    expect(listing).toHaveBeenCalledOnce();
});

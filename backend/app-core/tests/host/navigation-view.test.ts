import { afterEach, expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend } from '@nestos/vfs-core';
import { bindApplicationBackend } from '../../src/host/application-client';
import { restrictApplicationFiles } from '../../src/host/application-access';
import type { LocalApplicationServices } from '@nestos/app-contracts/services';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
async function fixture() {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() }); cleanup.push(() => manager.dispose());
    const root = await manager.openFileSystem('/');
    await root.driver.createDirectory({ parentPath: '/home/admin', name: 'notes', recursive: true });
    const fs = await manager.openFileSystem('/home/admin/notes');
    await fs.driver.createFile({ parentPath: '/', name: 'note.md', content: 'body' });
    const backend = bindApplicationBackend({ vfs: manager } as LocalApplicationServices);
    return { manager, fs, backend };
}
it('shares pinned pages across clients without losing concurrent changes or crossing accounts', async () => {
    const {manager, backend} = await fixture(), other = await fixture();
    const second = bindApplicationBackend({vfs: manager} as LocalApplicationServices);
    const decision = {workspace: 'kanban-workspace', resource: '/board/development/@decision', title: 'Decisions'};
    const notes = {workspace: 'notes-workspace', resource: '/note.md', title: 'Note', createdAt: 1000, modifiedAt: 2000, accessedAt: 3000};
    expect(await second.listPinnedWindows!()).toEqual([]);
    await Promise.all([
        backend.setPinnedWindow!({operationId: 'pin-decision', window: decision, pinned: true}),
        second.setPinnedWindow!({operationId: 'pin-notes', window: notes, pinned: true}),
    ]);
    expect(await second.listPinnedWindows!()).toEqual([notes, decision]);
    expect(await other.backend.listPinnedWindows!()).toEqual([]);
    await second.setPinnedWindow!({operationId: 'unpin-notes', window: notes, pinned: false});
    expect(await backend.listPinnedWindows!()).toEqual([decision]);
});
it('aggregates preferences and root metadata without reading file bodies and shares warm reads across clients', async () => {
    const f = await fixture();
    await f.backend.writeUiDocuments({ 'notes-workspace.ui': { version: 1 }, 'notes-workspace.workbench': { version: 1, tabs: [] } });
    const listing = vi.spyOn(f.fs.driver, 'getChildren'), read = vi.spyOn(f.fs.driver, 'readContent');
    await f.backend.warmNavigation(['/home/admin/notes']);
    const another = bindApplicationBackend({ vfs: f.manager } as LocalApplicationServices);
    const views = await Promise.all([f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes-workspace' }),
        another.navigationView({ root: '/home/admin/notes', scope: 'notes-workspace' })]);
    expect(listing).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled();
    expect(views[0].documents).toEqual({'notes-workspace.ui': {version: 1}});
    expect(views[0].directory.nodes.map(node => node.name)).toContain('note.md');
    views[0].directory.nodes.splice(0); expect(views[1].directory.nodes.length).toBeGreaterThan(0);
});
it('invalidates cached roots on mutation and expiration and never retains a failed read', async () => {
    const f = await fixture(), listing = vi.spyOn(f.fs.driver, 'getChildren');
    await f.backend.warmNavigation(['/home/admin/notes']);
    await f.fs.driver.createFile({ parentPath: '/', name: 'new.md', content: 'new' });
    let view = await f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes' });
    expect(view.directory.nodes.map(node => node.name)).toContain('new.md'); expect(listing).toHaveBeenCalledTimes(2);
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 16000);
    listing.mockRejectedValueOnce(new Error('temporary read failure'));
    await expect(f.backend.warmNavigation(['/home/admin/notes'])).rejects.toThrow('temporary read failure');
    view = await f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes' });
    expect(view.directory.nodes.map(node => node.name)).toContain('new.md'); expect(listing).toHaveBeenCalledTimes(4);
});
it('checks permitted roots before cached navigation reads and prewarming', async () => {
    const f = await fixture();
    const allowed = restrictApplicationFiles({ services: { vfs: f.manager, sessionManager: {} } as never, backend: f.backend }, ['/home/admin/notes', '/etc']);
    await expect(allowed.backend.navigationView({ root: '/var/lib/kernel', scope: 'notes' })).rejects.toMatchObject({ code: 'EACCES' });
    await expect(allowed.backend.warmNavigation(['/home/admin/notes', '/var/lib/kernel'])).rejects.toMatchObject({ code: 'EACCES' });
    await expect(allowed.backend.warmNavigation(Array(3).fill('/home/admin/notes'))).rejects.toMatchObject({ code: 'EINVAL' });
    const etc = await allowed.backend.navigationView({ root: '/etc', scope: 'settings' });
    await expect(etc.files.fs.driver.getNodes!(['/', '/absent'])).resolves.toMatchObject([{node: {path: '/'}}, {node: null}]);
    await expect(etc.files.fs.driver.getChildrenPage!('/', {limit: 1})).resolves.toMatchObject({offset: 0});
    await expect(etc.files.fs.driver.readDirectoryWindow!('/', {limit: 1})).resolves.toMatchObject({hasMore: expect.any(Boolean)});
    await expect(Promise.resolve().then(() => etc.files.fs.driver.createFile({ parentPath: '/', name: 'secret' }))).rejects.toMatchObject({ code: 'EACCES' });
});

async function configurationFixture() {
    const {manager, backend} = await fixture();
    const etc = await manager.openFileSystem('/etc');
    for (const name of ['llm', 'fs', 'ui']) {
        if (!await etc.driver.exists('/' + name)) await etc.driver.createDirectory({parentPath: '/', name});
    }
    const client = {services: {vfs: manager, sessionManager: {}} as never, backend};
    return {backend, restricted: restrictApplicationFiles(client, ['/etc'], true), ordinary: restrictApplicationFiles(client, ['/etc'])};
}

it('keeps restricted configuration clients on filtered reads without private batch results or page totals', async () => {
    const {restricted} = await configurationFixture();
    const {driver} = await restricted.services.vfs.openFileSystem('/etc');
    expect(driver.getNodes).toBeUndefined();
    expect(driver.getChildrenPage).toBeUndefined();
    expect(driver.readDirectoryWindow).toBeUndefined();
    expect(await driver.getNode('/ui')).toMatchObject({path: '/ui'});
    const paths = (await driver.getChildren('/')).map(node => node.path);
    expect(paths).toContain('/ui');
    for (const path of ['/llm', '/fs']) {
        expect(paths).not.toContain(path);
        await expect(Promise.resolve().then(() => driver.getNode(path))).rejects.toMatchObject({code: 'EACCES'});
    }
});

it('filters a shared configuration snapshot per caller without changing the source or ordinary views', async () => {
    const {backend, ordinary, restricted} = await configurationFixture();
    const options = {root: '/etc', scope: 'settings'};
    const original = await backend.navigationView(options);
    vi.spyOn(backend, 'navigationView').mockResolvedValue(original);
    const paths = () => original.directory.nodes.map(node => node.path);
    const unfiltered = paths();
    expect(unfiltered).toEqual(expect.arrayContaining(['/llm', '/fs', '/ui']));
    for (const client of [ordinary, restricted, ordinary, restricted]) {
        const {directory, files} = await client.backend.navigationView(options);
        const expected = client === restricted ? unfiltered.filter(path => !['/llm', '/fs'].includes(path)) : unfiltered;
        expect(directory.nodes.map(node => node.path)).toEqual(expected);
        expect((await files.fs.driver.getChildren('/')).map(node => node.path)).toEqual(expected);
        expect(paths()).toEqual(unfiltered);
    }
});

it('marks a snapshot stale when a content event races the directory read', async () => {
    const f = await fixture(), original = f.fs.driver.getChildren.bind(f.fs.driver);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const listing = vi.spyOn(f.fs.driver, 'getChildren').mockImplementationOnce(async (path, options) => {
        const nodes = await original(path, options); await blocked; return nodes;
    });
    const pending = f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes' });
    await vi.waitFor(() => expect(listing).toHaveBeenCalledOnce());
    await f.fs.driver.createFile({ parentPath: '/', name: 'racing.md', content: 'racing' }); finish();
    expect((await pending).directory.stale).toBe(true);
    const current = await f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes' });
    expect(current.directory.stale).not.toBe(true); expect(current.directory.nodes.map(node => node.name)).toContain('racing.md');
});

it('checks snapshot freshness again after waiting for presentation documents', async () => {
    const f = await fixture(); await f.backend.warmNavigation(['/home/admin/notes']);
    const etc = await f.manager.openFileSystem('/etc'), original = etc.driver.readContent.bind(etc.driver);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const read = vi.spyOn(etc.driver, 'readContent').mockImplementationOnce(async (path, options) => { await blocked; return original(path, options); });
    const pending = f.backend.navigationView({ root: '/home/admin/notes', scope: 'notes' });
    await vi.waitFor(() => expect(read).toHaveBeenCalled()); await new Promise(resolve => setTimeout(resolve, 0));
    await f.fs.driver.createFile({ parentPath: '/', name: 'after-snapshot.md', content: 'new' }); finish();
    expect((await pending).directory.stale).toBe(true);
});

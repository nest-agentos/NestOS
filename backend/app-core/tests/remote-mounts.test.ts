import { it, expect, vi, afterEach } from 'vitest';
import { MemoryBackend, createFileSystemSource, createFileSystemView, createVFS, FSError, type FileSystemSourceOwner } from '@nestos/vfs-core';
import { createSessionBrowser, folderBrowserPath } from '../src/session/session-browser';
import { createApplicationRuntime } from '../src/runtime/create-application-runtime';

afterEach(() => { vi.restoreAllMocks(); });

it('validates the remote source before publishing navigation or occupying an ID', async () => {
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: {
        resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, async open() { throw new Error('not contacted'); },
    } });
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Server', endpoint: 'https://files.test', username: 'user' }, 'password');
        const original = runtime.sessionRepository.createFolder.bind(runtime.sessionRepository);
        const failure = vi.spyOn(runtime.sessionRepository, 'createFolder').mockImplementation(async (path, project) => {
            if (path === '/Interrupted') throw new Error('index failed');
            return original(path, project);
        });
        await expect(runtime.projects.createRemote('Interrupted', null, connection, '/docs')).rejects.toThrow('not contacted');
        expect(failure).not.toHaveBeenCalled();
        expect((await runtime.projects.list()).some(project => project.name === 'Interrupted')).toBe(false);
        const root = await runtime.vfs.openFileSystem('/');
        expect(await root.driver.exists('/home/admin/projects/.nestos/readonly/Interrupted')).toBe(false);
        expect(await root.meta.seq!.getEntry('/etc/project-identities.seq','interrupted')).toBeNull();
        failure.mockRestore();
    } finally { await runtime.dispose(); }
});

it('moves files through a writable remote subdirectory of an ordinary project', async () => {
    const backend = new MemoryBackend(); await backend.init();
    await backend.write('/note.md', new TextEncoder().encode('remote content'));
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: {
        resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, async open() {
            return createFileSystemSource({ backend, viewId: 'remote-transfer', access: 'rw' });
        },
    } });
    const browser = await createSessionBrowser({ repository: runtime.sessionRepository, files: runtime.sessionFiles,
        projects: runtime.projects, kernel: runtime.kernel.kernel });
    try {
        const local = (await runtime.projects.current())!;
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Server', endpoint: 'https://files.test', username: 'user' }, 'password');
        const project = await runtime.projects.create('Remote files');
        const base = await runtime.projects.openFiles(project.path);
        try { await remote.add(project.project.id, { endpoint: 'https://files.test', alias: 'docs', root: '/', at: '/remote', access: 'rw' }, 'password', base.fs); }
        finally { await base.dispose(); }
        const root = await runtime.vfs.openFileSystem('/');
        expect(await root.driver.exists(project.project.directory + '/.nestos/info.seq')).toBe(true);
        const from = folderBrowserPath(project.path) + '/@files/remote', to = folderBrowserPath(local.path) + '/@files';
        await browser.transferItems('move', [from + '/note.md'], to);
        expect(await browser.fs.driver.readContent(to + '/note.md', { encoding: 'utf-8' })).toBe('remote content');
        expect(await browser.fs.driver.exists(from + '/note.md')).toBe(false);
        await browser.transferItems('move', [to + '/note.md'], from);
        expect(await browser.fs.driver.readContent(from + '/note.md', { encoding: 'utf-8' })).toBe('remote content');
        expect(await browser.fs.driver.exists(to + '/note.md')).toBe(false);
        const id = await runtime.sessionRepository.createSession('Move reader', await runtime.projects.sessionFolder(local));
        await runtime.projects.sessionMoves.move(id, await runtime.projects.sessionFolder(project));
        expect((await runtime.sessionFiles.inspect(id))?.mounts).toMatchObject([{ sourceId: 'admin-home' }]);
        const session = await runtime.sessionFiles.acquireFiles(id);
        try { expect(await session.context.fs.driver.readContent('/workspace/remote/note.md', { encoding: 'utf-8' })).toBe('remote content'); }
        finally { await session.release(); }
    } finally { await browser.dispose(); await runtime.dispose(); }
});

it('opens remote project files and Session workspaces using only the remote reference', async () => {
    const backend = new MemoryBackend(); await backend.init();
    await backend.write('/note.md', new TextEncoder().encode('remote content'));
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: {
        resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, async open() {
            return createFileSystemSource({ backend, viewId: 'remote-root', access: 'rw' });
        },
    } });
    const browser = await createSessionBrowser({ repository: runtime.sessionRepository, files: runtime.sessionFiles,
        projects: runtime.projects, kernel: runtime.kernel.kernel });
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Server', endpoint: 'https://files.test', username: 'user' }, 'password');
        const project = await runtime.projects.createRemote('Remote project', null, connection, '/docs');
        const root = await runtime.vfs.openFileSystem('/');
        const files = folderBrowserPath(project.path) + '/@files';
        expect((await browser.fs.driver.getNode(files))?.metadata._disabled).toBe(false);
        expect((await browser.fs.driver.getChildren(files)).map(node => node.name)).toContain('note.md');
        expect(await browser.fs.driver.readContent(files + '/note.md', { encoding: 'utf-8' })).toBe('remote content');
        expect(await root.driver.exists(`/home/admin/projects/${project.project.id}`)).toBe(false);
        const id = await runtime.sessionRepository.createSession('Remote reader', await runtime.projects.sessionFolder(project));
        expect(await root.driver.exists(`/home/admin/projects/.nestos/readonly/Remote project/info.seq`)).toBe(true);
        expect(await root.driver.exists(`/home/admin/projects/.nestos/readonly/Remote project/sessions/${id}/history.seq`)).toBe(true);
        expect((await runtime.sessionFiles.inspect(id))?.mounts).toMatchObject([{ sourceId: `project:${project.project.id}`, access: 'ro' }]);
        await runtime.sessionRepository.writeDocument(id, 'round-local.json', '{"text":"local history"}');
        await runtime.projects.renameProject(project.path, '/Renamed remote');
        expect(await root.driver.exists('/home/admin/projects/.nestos/readonly/Remote project')).toBe(false);
        expect(await root.driver.exists('/home/admin/projects/.nestos/readonly/Renamed remote/info.seq')).toBe(true);
        expect(await runtime.sessionRepository.readDocument(id, 'round-local.json')).toBe('{"text":"local history"}');
        expect((await runtime.sessionRepository.getManifest(id)).folder).toBe('/Renamed remote/@sessions');
        const session = await runtime.sessionFiles.acquireFiles(id);
        try {
            expect(await session.context.fs.driver.readContent('/workspace/note.md', { encoding: 'utf-8' })).toBe('remote content');
            await expect(session.context.fs.driver.writeContent('/workspace/note.md', 'bad')).rejects.toMatchObject({ code: 'EROFS' });
        } finally { await session.release(); }
    } finally { await browser.dispose(); await runtime.dispose(); }
});

it('shares project remote grants with Sessions, retains remote routing during shadow conflicts, and unmounts without deletion', async () => {
    const remoteBackend = new MemoryBackend();
    await remoteBackend.init(); await remoteBackend.write('/guide.md', new TextEncoder().encode('remote'));
    const owners: FileSystemSourceOwner[] = [];
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web',
        remoteSourceProvider: { resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, open: async () => {
            const owner = await createFileSystemSource({ backend: remoteBackend, viewId: 'remote-test', access: 'ro' });
            owners.push(owner); return owner;
        } } });
    try {
        const project = (await runtime.projects.current())!;
        const id = await runtime.sessionRepository.createSession('Remote reader', await runtime.projects.sessionFolder(project));
        const base = await runtime.projects.openFiles(project.path);
        await runtime.projects.remoteMounts!.add(project.project.id, { endpoint: 'https://files.test', alias: 'docs', root: '/', at: '/reference' }, 'secret', base.fs);
        await base.dispose();
        const projectFiles = await runtime.projects.openFiles(project.path);
        expect(await projectFiles.fs.driver.readContent('/reference/guide.md', { encoding: 'utf-8' })).toBe('remote');
        await expect(projectFiles.fs.driver.createDirectory({ parentPath: '/', name: 'reference' })).rejects.toMatchObject({ code: 'EBUSY' });
        await projectFiles.dispose();
        const session = await runtime.sessionFiles.acquireFiles(id);
        expect(await session.context.fs.driver.readContent('/workspace/reference/guide.md', { encoding: 'utf-8' })).toBe('remote');
        await expect(session.context.fs.driver.writeContent('/workspace/reference/guide.md', 'bad')).rejects.toMatchObject({ code: 'EROFS' });
        await session.release();
        const root = await runtime.vfs.openFileSystem('/');
        await root.driver.createDirectory({ parentPath: project.project.directory, name: 'reference' });
        const shadow = await runtime.projects.openFiles(project.path);
        expect(runtime.projects.remoteMounts!.diagnostics.get(project.project.id)).toContain('MOUNT_SHADOW_CONFLICT:/reference');
        expect(runtime.projects.remoteMounts!.degraded(project.project.id)).toBe(true);
        expect(await shadow.fs.driver.readContent('/reference/guide.md', { encoding: 'utf-8' })).toBe('remote'); await shadow.dispose();
        const [mount] = runtime.projects.remoteMounts!.list(project.project.id);
        await runtime.projects.remoteMounts!.remove(project.project.id, mount.mountId);
        expect((await root.driver.getNode(project.project.directory + '/reference'))?.type).toBe('directory');
        const config = await root.meta.seq!.getEntry('/etc/fs/catalog.seq', 'index'); expect(config).not.toContain('secret');
    } finally { await runtime.dispose(); }
});

it('never falls back to a local same-name directory when the remote is unavailable', async () => {
    const { manager } = await createVFS({ rootBackend: new MemoryBackend() });
    const main = await manager.openFileSystem('/home/admin');
    await main.driver.createDirectory({ parentPath: '/', name: 'reference' });
    await main.driver.createFile({ parentPath: '/reference', name: 'private', content: 'local' });
    const missing = await import('../src/vfs/unavailable-directory').then(m => m.createUnavailableDirectory('remote'));
    const view = createFileSystemView({ viewId: 'conflict', mounts: [{ mountId: 'main', at: '/', fs: main, access: 'rw' },
        { mountId: 'remote', at: '/reference', fs: missing.fs, access: 'ro' }] });
    try { await expect(view.driver.readContent('/reference/private')).rejects.toThrow(); }
    finally { await view.dispose(); await missing.dispose(); await manager.dispose(); }
});

it('disables only the disconnected project and restores existing Session views after recovery', async () => {
    let connected = true;
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: {
        resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, async open() {
            const owner = await createFileSystemSource({ backend: new MemoryBackend(), viewId: 'remote', access: 'rw' });
            await owner.fs.driver.createFile({ parentPath: '/', name: 'remote.txt', content: 'remote' });
            const stat = owner.fs.driver.getNode.bind(owner.fs.driver);
            owner.fs.driver.getNode = (path, options) => connected ? stat(path, options) : Promise.reject(new FSError('EIO', 'offline'));
            return owner;
        },
    } });
    const browser = await createSessionBrowser({ repository: runtime.sessionRepository, files: runtime.sessionFiles,
        projects: runtime.projects, kernel: runtime.kernel.kernel });
    try {
        const project = (await runtime.projects.current())!, local = await runtime.projects.create('Local');
        const base = await runtime.projects.openFiles(project.path);
        await base.fs.driver.createFile({ parentPath: '/', name: 'local.txt', content: 'local' });
        const remote = runtime.projects.remoteMounts!;
        await remote.add(project.project.id, { endpoint: 'https://files.test', alias: 'docs', root: '/', at: '/reference' }, 'secret', base.fs);
        await base.dispose();
        const id = await runtime.sessionRepository.createSession('Reader', await runtime.projects.sessionFolder(project));
        const session = await runtime.sessionFiles.acquireFiles(id);
        try {
            connected = false; await remote.checkConnections(project.project.id);
            expect(remote.projectOffline(project.project.id)).toBe(true);
            const node = await browser.fs.driver.getNode(folderBrowserPath(project.path));
            expect(node?.metadata._disabled).toBe(false);
            const sessionPath = `${folderBrowserPath(await runtime.projects.sessionFolder(project))}/${id}`;
            expect((await browser.fs.driver.getNode(sessionPath))?.metadata._disabled).not.toBe(true);
            expect((await browser.fs.driver.getChildren(sessionPath)).some(item => item.name === 'tasks')).toBe(true);
            expect((await browser.fs.driver.getChildren(folderBrowserPath(project.path))).find(item => item.path.endsWith('/@files'))?.metadata._disabled).toBe(true);
            expect((await browser.fs.driver.getNode(folderBrowserPath(local.path)))?.metadata._disabled).toBe(false);
            const children = await browser.fs.driver.getChildren(folderBrowserPath(project.path) + '/@files');
            expect(children.find(item => item.name === 'local.txt')?.metadata._disabled).toBe(true);
            await expect(browser.fs.driver.createFile({ parentPath: folderBrowserPath(project.path) + '/@files', name: 'blocked' })).rejects.toMatchObject({ code: 'EACCES' });
            expect((await session.context.fs.driver.getChildren('/workspace')).some(item => item.name === 'reference')).toBe(true);
            connected = true; await remote.checkConnections(project.project.id);
            expect(remote.projectOffline(project.project.id)).toBe(false);
            expect(await session.context.fs.driver.readContent('/workspace/reference/remote.txt', { encoding: 'utf-8' })).toBe('remote');
        } finally { await session.release(); }
    } finally { await browser.dispose(); await runtime.dispose(); }
});

it('shares named connections across distinct remote roots and reuses the same project for the same path', async () => {
    const opened: Array<{ credentialRef: string; username?: string }> = [];
    const secrets = new Map<string, string>();
    const provider = {
        resolveCredential: (id: string) => secrets.get(id),
        setCredential(id: string, secret: string) { secrets.set(id, secret); }, async dispose() {},
        async open(connection: { credentialRef: string; username?: string }) {
            opened.push(connection);
            expect(secrets.get(connection.credentialRef)).toBe('password-for-files');
            const backend = new MemoryBackend(); await backend.init();
            await backend.mkdir('/a'); await backend.mkdir('/b');
            await backend.write('/a/note.txt', new TextEncoder().encode('project A'));
            await backend.write('/b/note.txt', new TextEncoder().encode('project B'));
            return createFileSystemSource({ backend, viewId: 'shared-server', access: 'ro' });
        },
    };
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: provider });
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Team files', endpoint: 'files.test:8787', username: 'alice' }, 'password-for-files');
        expect(remote.connection(connection).endpoint).toBe('http://files.test:8787');
        const [a, duplicate] = await Promise.all([
            runtime.projects.createRemote('A', null, connection, '/docs/a'),
            runtime.projects.createRemote('Duplicate', null, connection, '/docs//a/'),
        ]);
        expect(duplicate.project.id).toBe(a.project.id);
        expect((await runtime.projects.list()).filter(project => project.name === 'Duplicate')).toHaveLength(0);
        const b = await runtime.projects.createRemote('B', null, connection, '/docs/b');
        expect(a.project.id).not.toBe(b.project.id);
        await expect(runtime.projects.createRemote('Remote parent', null, connection, '/docs')).rejects.toMatchObject({ reason: 'PROJECT_ROOT_OVERLAP' });
        expect((await runtime.projects.list()).some(project => project.name === 'Remote parent')).toBe(false);
        for (const [project, content] of [[a, 'project A'], [b, 'project B']] as const) {
            const files = await runtime.projects.openFiles(project.path);
            expect(await files.fs.driver.readContent('/note.txt', { encoding: 'utf-8' })).toBe(content);
            await expect(files.fs.driver.readContent('/b/note.txt')).rejects.toThrow(); await files.dispose();
        }
        const session = await runtime.sessionRepository.createSession('Reader', await runtime.projects.sessionFolder(a));
        const context = await runtime.sessionFiles.acquireFiles(session);
        expect(await context.context.fs.driver.readContent('/workspace/note.txt', { encoding: 'utf-8' })).toBe('project A'); await context.release();
        expect(new Set(opened.map(item => item.credentialRef)).size).toBe(1);
        expect(opened.every(item => item.username === 'alice')).toBe(true);
        await remote.saveConnection({ name: 'Renamed', endpoint: 'http://files.test:8787/', username: 'alice' }, '', connection);
        expect(remote.findRemoteProject(connection, '/docs/a')).toBe(a.project.id);
        await expect(remote.removeConnection(connection)).rejects.toMatchObject({ code: 'EBUSY' });
        await expect(runtime.projects.createRemote('Escape', null, connection, '/docs/../private')).rejects.toMatchObject({ code: 'EINVAL' });
        const root = await runtime.vfs.openFileSystem('/');
        const saved = (await root.meta.seq!.getEntry(`/etc/fs/remote/${connection}.seq`, 'config'))!;
        expect(await root.driver.exists(`/etc/fs/remote/${connection}.seq`)).toBe(true);
        expect((await runtime.agentService.getMCPServers()).some(server => server.id === connection)).toBe(false);
        expect((await runtime.projects.get(a.project.id)).displayName).toBe('Renamed:A');
        expect((await runtime.projects.get(a.project.id)).path).toBe(a.path);
        expect(remote.findRemoteProject(connection,'/docs/a/')).toBe(a.project.id);
        expect(saved).not.toContain('password-for-files'); expect(saved).toContain('Renamed');
        const { ProjectRemoteMountService } = await import('../src/projects/remote-mounts');
        const reloaded = new ProjectRemoteMountService(root, { ...provider, async dispose() {} }, async () => {}, async () => {});
        await reloaded.init(); expect(reloaded.findRemoteProject(connection, '/docs/a')).toBe(a.project.id); await reloaded.dispose();
        const browser = await createSessionBrowser({ repository: runtime.sessionRepository, files: runtime.sessionFiles, kernel: runtime.kernel.kernel, projects: runtime.projects });
        try {
            const projectEntries = await browser.fs.driver.getChildren(folderBrowserPath(a.path));
            expect(projectEntries.find(node => node.name === '@files')?.metadata._readOnly).toBe(true);
            expect((await browser.fs.driver.getChildren(folderBrowserPath(a.path) + '/@files')).every(node => node.metadata._readOnly === true)).toBe(true);
            expect((await browser.fs.driver.getNode(folderBrowserPath(a.path)))?.metadata._readOnly).toBe(false);
            await browser.fs.driver.delete([folderBrowserPath(b.path)], { recursive: true });
            expect(remote.findRemoteProject(connection, '/docs/b')).toBeUndefined();
            const recreated = await runtime.projects.createRemote('B again', null, connection, '/docs/b');
            expect(recreated.project.id).not.toBe(b.project.id);
        } finally { await browser.dispose(); }
    } finally { await runtime.dispose(); }
});

/** Shared provider that exposes a writable-looking `/a` directory for one export alias. */
function memoryProvider(hooks: { onOpen?: (connection: { credentialRef: string }) => void } = {}) {
    return { resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, async open(connection: { credentialRef: string }) {
        hooks.onOpen?.(connection);
        const backend = new MemoryBackend(); await backend.init(); await backend.mkdir('/a');
        return createFileSystemSource({ backend, viewId: 'remote', access: 'ro' });
    } };
}

it('keeps the same remote path under a different account as a separate grant', async () => {
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: memoryProvider() });
    try {
        const remote = runtime.projects.remoteMounts!;
        const alice = await remote.saveConnection({ name: 'Alice files', endpoint: 'files.test', username: 'alice' }, 'alice-secret');
        const bob = await remote.saveConnection({ name: 'Bob files', endpoint: 'files.test', username: 'bob' }, 'bob-secret');
        const a = await runtime.projects.createRemote('A', null, alice, '/docs/a');
        const b = await runtime.projects.createRemote('B', null, bob, '/docs/a');
        expect(b.project.id).not.toBe(a.project.id);
        expect(remote.list(b.project.id)[0].username).toBe('bob');
        expect(remote.list(a.project.id)[0].username).toBe('alice');
    } finally { await runtime.dispose(); }
});

it('keeps bearer credentials at the same endpoint in separate project grants', async () => {
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: memoryProvider() });
    try {
        const remote = runtime.projects.remoteMounts!;
        const alice = await remote.saveConnection({ name: 'Alice token', endpoint: 'files.test' }, 'alice-token');
        const bob = await remote.saveConnection({ name: 'Bob token', endpoint: 'files.test' }, 'bob-token');
        const a = await runtime.projects.createRemote('A', null, alice, '/docs/a');
        expect(remote.findRemoteProject(bob, '/docs/a')).toBeUndefined();
        const b = await runtime.projects.createRemote('B', null, bob, '/docs/a');
        expect(b.project.id).not.toBe(a.project.id);
        expect(remote.findRemoteProject(alice, '/docs/a')).toBe(a.project.id);
        expect(remote.findRemoteProject(bob, '/docs/a')).toBe(b.project.id);
        await expect(remote.saveConnection({ name: 'Bob token', endpoint: 'other.test' }, 'token')).rejects.toMatchObject({code: 'EEXIST'});
    } finally { await runtime.dispose(); }
});

it('checks that a project is unmountable before destroying its Sessions', async () => {
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: memoryProvider() });
    const browser = await createSessionBrowser({ repository: runtime.sessionRepository, files: runtime.sessionFiles,
        projects: runtime.projects, kernel: runtime.kernel.kernel });
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Files', endpoint: 'files.test', username: 'alice' }, 'secret');
        const project = await runtime.projects.createRemote('Remote', null, connection, '/docs/a');
        remote.assertUnmountable = async () => { throw new FSError('EBUSY', 'busy'); };
        await expect(browser.fs.driver.delete([folderBrowserPath(project.path)], { recursive: true })).rejects.toMatchObject({ code: 'EBUSY' });
        expect((await runtime.projects.list()).some(item => item.project.id === project.project.id)).toBe(true);
        expect(remote.list(project.project.id)).toHaveLength(1);
    } finally { await browser.dispose(); await runtime.dispose(); }
});

it('recovers the connection state after a transient handshake failure and keeps the previous state on cancel', async () => {
    let handshake = true;
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: {
        ...memoryProvider(),
        async check() { if (handshake) throw new FSError('EIO', 'transient'); },
    } });
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Files', endpoint: 'files.test', username: 'alice' }, 'secret');
        await runtime.projects.createRemote('Remote', null, connection, '/docs/a');
        // The handshake failed, but the mount probe succeeded: the connection is reachable.
        await remote.checkConnection(connection, { timeoutMs: 1000 });
        expect(remote.connectionStatus(connection)).toBe('online');
        handshake = false;
        const controller = new AbortController(); controller.abort();
        await remote.checkConnection(connection, { signal: controller.signal });
        expect(remote.connectionStatus(connection)).toBe('online');
    } finally { await runtime.dispose(); }
});

it('skips damaged catalog records instead of blocking startup', async () => {
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: memoryProvider() });
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({ name: 'Files', endpoint: 'files.test', username: 'alice' }, 'secret');
        const project = await runtime.projects.createRemote('Remote', null, connection, '/docs/a');
        const root = await runtime.vfs.openFileSystem('/');
        const path = `/etc/fs/projects/${project.project.id}.seq`;
        const raw = (await root.meta.seq!.getEntry(path, 'config'))!;
        const parsed = JSON.parse(raw);
        parsed.push({ mountId: 'damaged', at: 'relative', root: '/', access: 'ro' });
        await root.meta.seq!.transaction(async tx => {
            await tx.compareAndSet(path, 'config', { expected: raw, value: JSON.stringify(parsed) });
        });
        const { ProjectRemoteMountService } = await import('../src/projects/remote-mounts');
        const reloaded = new ProjectRemoteMountService(root, memoryProvider(), async () => {}, async () => {});
        await reloaded.init();
        expect(reloaded.loadWarnings.some(warning => warning.startsWith('INVALID_MOUNT'))).toBe(true);
        expect(reloaded.list(project.project.id)).toHaveLength(1);
        await reloaded.dispose();
    } finally { await runtime.dispose(); }
});

it('preserves a binding with a missing Cells connection as offline and reports its actual cause', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'web', remoteSourceProvider: memoryProvider()});
    try {
        const remote = runtime.projects.remoteMounts!;
        const connection = await remote.saveConnection({name: 'Files', endpoint: 'files.test', username: 'alice'}, 'secret');
        const project = await runtime.projects.createRemote('Remote', null, connection, '/docs/a');
        const root = await runtime.vfs.openFileSystem('/'), path = '/etc/fs/catalog.seq';
        const raw = (await root.meta.seq!.getEntry(path, 'index'))!, index = {...JSON.parse(raw), connections: []};
        await root.meta.seq!.transaction(async tx => {await tx.compareAndSet(path, 'index', {expected: raw, value: JSON.stringify(index)});});
        const {ProjectRemoteMountService} = await import('../src/projects/remote-mounts');
        const provider = memoryProvider(), reloaded = new ProjectRemoteMountService(root, provider, async () => {}, async () => {});
        await reloaded.init();
        try {
            expect(reloaded.list(project.project.id)).toHaveLength(1);
            expect(reloaded.projectOffline(project.project.id)).toBe(true);
            expect(reloaded.loadWarnings).toContain(`MISSING_CONNECTION:${project.project.id}:${connection}`);
            await expect(reloaded.resolveConnection(connection)).rejects.toMatchObject({code: 'ENOENT', operation: 'remote-connection'});
        } finally {await reloaded.dispose();}
    } finally {await runtime.dispose();}
});

it('quarantines saved Cells mounts and credentials until an administrator assigns the registered project', async () => {
    const {ProjectRemoteMountService} = await import('../src/projects/remote-mounts');
    const {RemoteMountStore} = await import('../src/projects/remote-mount-store');
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'web'});
    const root = await runtime.vfs.openFileSystem('/');
    const connection = {id: 'legacy', name: 'Legacy', endpoint: 'https://files.test', credentialRef: 'legacy-secret', serverId: 'node'};
    const mount = {...connection, mountId: 'legacy-root', connectionId: connection.id, alias: 'docs', root: '/a', at: '/',
        access: 'ro' as const, serverProjectId: 'registered', serverProjectRevision: 1};
    const legacyProvider = {...memoryProvider(), setCredential: vi.fn(), open: vi.fn()};
    const managed = {authorize: vi.fn(async () => {}), open: vi.fn(memoryProvider().open)};
    const remote = new ProjectRemoteMountService(root, legacyProvider, async () => {}, async () => {}, undefined, true, managed);
    try {
        await new RemoteMountStore(root).save({version: 1, revision: 1, connections: [connection], projects: {project: [mount]}},
            {id: connection.id, password: 'STALE_CREDENTIAL'});
        await remote.init();
        expect(remote.projectOffline('project')).toBe(true);
        expect(legacyProvider.setCredential).not.toHaveBeenCalled();
        const denied = {code: 'EACCES', remoteCode: 'CELLS_ADMIN_ASSIGNMENT_REQUIRED'};
        await expect(remote.resolveConnection(connection.id)).rejects.toMatchObject(denied);
        const local = vi.fn();
        await expect(remote.compose('project', local)).rejects.toMatchObject(denied);
        expect(local).not.toHaveBeenCalled();
        expect(legacyProvider.open).not.toHaveBeenCalled();
        const assignment = {...mount, connectionId: undefined, mountId: 'managed-root', credentialRef: 'managed-ref',
            authorization: {principalId: 'shared', revision: 'current', anonymous: false}, managed: 'active' as const, managedIdentity: 'binding'};
        await expect(remote.bindManagedProject('project', [{...assignment, serverProjectId: 'different'}])).rejects.toMatchObject({code: 'ECONFLICT'});
        await remote.bindManagedProject('project', [assignment]);
        const files = await remote.compose('project', local);
        try {expect(await files.fs.driver.getNode('/')).toMatchObject({type: 'directory'});} finally {await files.dispose();}
        expect(managed.open).toHaveBeenCalledOnce();
        expect(legacyProvider.open).not.toHaveBeenCalled();
    } finally {await remote.dispose(); await runtime.dispose();}
});

it('releases the replaced source even when view invalidation fails', async () => {
    const disposed: string[] = [];
    let failAfter = false;
    const provider = { resolveCredential:()=>'fixture-secret', setCredential() {}, async dispose() {}, async open(connection: { credentialRef: string }) {
        const backend = new MemoryBackend(); await backend.init(); await backend.mkdir('/a');
        const owner = await createFileSystemSource({ backend, viewId: connection.credentialRef, access: 'ro' });
        const dispose = owner.dispose.bind(owner);
        owner.dispose = async () => { disposed.push(connection.credentialRef); await dispose(); };
        return owner;
    } };
    const runtime = await createApplicationRuntime({ backend: new MemoryBackend(), ownerKind: 'web' });
    try {
        const root = await runtime.vfs.openFileSystem('/');
        const { ProjectRemoteMountService } = await import('../src/projects/remote-mounts');
        const service = new ProjectRemoteMountService(root, provider, async () => {}, async () => { if (failAfter) throw new Error('after failed'); });
        const connection = await service.saveConnection({ name: 'Files', endpoint: 'files.test', username: 'alice' }, 'secret');
        await service.bindProject('granted', connection, '/docs/a', 'ro');
        failAfter = true;
        await expect(service.reconnect('granted', service.list('granted')[0].mountId, 'new-secret')).rejects.toThrow('after failed');
        expect(disposed).toHaveLength(1);
        await service.dispose();
    } finally { await runtime.dispose(); }
});

it('allows equal project names across servers while retaining one project for each server path',async () => {
    const runtime = await createApplicationRuntime({backend:new MemoryBackend(),ownerKind:'web',remoteSourceProvider:memoryProvider()});
    try {
        const remote = runtime.projects.remoteMounts!;
        const office = await remote.saveConnection({name:'Office',endpoint:'https://office.test',username:'alice'},'secret');
        const laptop = await remote.saveConnection({name:'Laptop',endpoint:'https://laptop.test',username:'alice'},'secret');
        const first = await runtime.projects.createRemote('Notes',null,office,'/docs/a');
        const second = await runtime.projects.createRemote('Notes',null,laptop,'/docs/a');
        expect(first.project.id).not.toBe(second.project.id); expect(first.path).not.toBe(second.path);
        const projects = (await runtime.projects.list()).filter(project => project.name === 'Notes');
        expect(projects.map(project => project.displayName).sort()).toEqual(['Laptop:Notes','Office:Notes']);
        const navigation = await runtime.projects.navigationFolders();
        expect(navigation.find(folder => folder.project?.id === second.project.id)?.name).toBe('Notes');
        const browser = await createSessionBrowser({ repository:runtime.sessionRepository,files:runtime.sessionFiles,kernel:runtime.kernel.kernel,projects:runtime.projects });
        try {
            const node = await browser.fs.driver.getNode(folderBrowserPath(second.path));
            expect(node?.metadata).toMatchObject({title:'Laptop:Notes',renameTitle:'Notes'});
        } finally { await browser.dispose(); }
        const repeated = await Promise.all([runtime.projects.createRemote('Other name',null,office,'/docs/a/'),
            runtime.projects.createRemote('Another name',null,office,'/docs//a')]);
        expect(repeated.every(project => project.project.id === first.project.id)).toBe(true);
        expect((await runtime.projects.list()).filter(project => project.name === 'Notes')).toHaveLength(2);
    } finally { await runtime.dispose(); }
});

it('binds a server-managed writable subdirectory while keeping workbench Session data local',async () => {
    const remoteBackend=new MemoryBackend(); await remoteBackend.init(); await remoteBackend.mkdir('/group');
    const record={id:'server-project',name:'Notes',alias:'docs',path:'group/new',access:'rw' as const,revision:1,mounts:[]};
    const register=vi.fn(async (input: {createDirectory?: boolean}) => {
        if (input.createDirectory) await remoteBackend.mkdir('/group/new'); return record;
    });
    const harnessClose=vi.fn(async () => {}), stopEvents=vi.fn(), subscribeEvents=vi.fn(() => stopEvents), harness=vi.fn(() => ({close:harnessClose,subscribe:subscribeEvents}));
    const client={register,read:async()=>record,close:vi.fn(async()=>{}),harness} as unknown as import('@nestos/cells-driver').ProjectClient;
    const runtime=await createApplicationRuntime({backend:new MemoryBackend(),ownerKind:'web',remoteSourceProvider:{
        resolveCredential:()=>'fixture-secret', setCredential() {},async dispose() {},projects:()=>client,
        discover:vi.fn(async()=>({version:1 as const,fileProtocol:'fs-agent-http-v1' as const,httpEndpoint:'https://files.test',serverId:'node',harness:true,projects:true,projectProtocol:'fs-agent-project-v1'})),
        async open() {return createFileSystemSource({backend:remoteBackend,viewId:'server-files',access:'rw'});},
    }});
    try {
        const remote=runtime.projects.remoteMounts!;
        const connection=await remote.saveConnection({name:'Server',endpoint:'https://files.test',username:'user'},'secret');
        const project=await runtime.projects.createRemote('Notes',null,connection,'/docs/group/new','rw',{createDirectory:true});
        expect(project.project.id).toBe('node-notes');
        expect(register).toHaveBeenCalledWith(expect.objectContaining({name:'Notes',path:'group/new',createDirectory:true,access:'rw'}),expect.anything());
        expect(remote.list(project.project.id)[0]).toMatchObject({serverProjectId:'server-project',serverProjectRevision:1,access:'rw'});
        const id=await runtime.sessionRepository.createSession('Writer',await runtime.projects.sessionFolder(project));
        await runtime.sessionRepository.writeDocument(id,'record.json','{"local":true}');
        const files=await runtime.sessionFiles.acquireFiles(id);
        try {await files.context.fs.driver.createFile({parentPath:'/workspace',name:'note.txt',content:'remote write'});} finally {await files.release();}
        expect(new TextDecoder().decode(await remoteBackend.read('/group/new/note.txt'))).toBe('remote write');
        expect(await runtime.sessionRepository.readDocument(id,'record.json')).toBe('{"local":true}');
        const control=await remote.projectHarness(project.project.id);
        expect(harness).toHaveBeenCalledWith(record,{readOnly:false});
        const unsubscribe = control.subscribe('codex',vi.fn()); expect(typeof unsubscribe).toBe('function'); unsubscribe(); expect(stopEvents).toHaveBeenCalledOnce();
        await control.close();expect(harnessClose).toHaveBeenCalled();
    }finally{await runtime.dispose();}
});

it('keeps mounted Cells endpoint identity protected independently of MCP configuration',async()=>{
    const runtime=await createApplicationRuntime({backend:new MemoryBackend(),ownerKind:'web',remoteSourceProvider:memoryProvider()});
    try {
        const remote=runtime.projects.remoteMounts!;
        const id=await remote.saveConnection({name:'Server',endpoint:'https://files.test',username:'alice'},'secret');
        await runtime.projects.createRemote('Bound',null,id,'/docs/a','ro');
        expect((await runtime.agentService.getMCPServers()).some(server=>server.id===id)).toBe(false);
        await expect(remote.saveConnection({name:'Server',endpoint:'https://other.test',username:'alice'},'',id)).rejects.toMatchObject({code:'EBUSY'});
        await expect(remote.removeConnection(id)).rejects.toMatchObject({code:'EBUSY'});
        expect(remote.connection(id).endpoint).toBe('https://files.test');
    } finally {await runtime.dispose();}
});

it('disables and re-enables a Cells connection while preserving credentials, project bindings, and overview inspection',async()=>{
    const runtime=await createApplicationRuntime({backend:new MemoryBackend(),ownerKind:'web',remoteSourceProvider:memoryProvider()});
    try {
        const remote=runtime.projects.remoteMounts!;
        const id=await remote.saveConnection({name:'Toggleable',endpoint:'https://files.test',username:'alice'},'secret');
        const project=await runtime.projects.createRemote('Bound',null,id,'/docs/a','ro');
        await remote.checkConnection(id);
        expect(remote.connectionStatus(id)).toBe('online');
        expect(remote.projectOffline(project.project.id)).toBe(false);

        await remote.setConnectionEnabled!(id,false);
        expect(remote.connection(id).enabled).toBe(false);
        expect(remote.projectOffline(project.project.id)).toBe(true);
        await expect(remote.resolveConnection(id)).rejects.toMatchObject({code:'CELLS_CONNECTION_DISABLED'});
        await expect(remote.checkConnection(id)).rejects.toMatchObject({code:'CELLS_CONNECTION_DISABLED'});

        // Overview inspection stays readable without hitting live nodeStatus
        const overview=await remote.nodeOverview(id);
        expect(overview.mounts).toHaveLength(1);
        expect(overview.statistics).toEqual({state:'unavailable',code:'CELLS_CONNECTION_DISABLED'});

        await remote.setConnectionEnabled!(id,true);
        expect(remote.connection(id).enabled).toBeUndefined();
        expect(remote.connectionStatus(id)).toBe('online');
        expect(remote.projectOffline(project.project.id)).toBe(false);
    } finally {await runtime.dispose();}
});

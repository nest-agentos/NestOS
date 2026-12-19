import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVFS, MemoryBackend, type IVFSManager, type IFileSystem } from '@nestos/vfs-core';
import { SessionRepository } from '../src/persistence/session-repository';
import { NAVIGATION_SCHEMA } from '../src/persistence/session-navigation-index';
import { createSessionDataProjection } from '../src/persistence/session-projection';

let manager: IVFSManager, fs: IFileSystem, repository: SessionRepository;
beforeEach(async () => {
    ({ manager } = await createVFS({ rootBackend: new MemoryBackend() }));
    fs = await manager.openFileSystem('/'); repository = new SessionRepository(fs); await repository.init();
});
afterEach(async () => { await repository.dispose(); await manager.dispose(); });

describe('Session data repository', () => {
    it('commits the initial draft with the identity and copies input before asynchronous creation', async () => {
        const state = { branchDrafts: { main: { inputText: 'Initial input' } } };
        const notified: Array<Promise<unknown>> = [];
        const release = repository.subscribe(() => {
            notified.push(repository.list().then(rows => Promise.all(rows.map(row => repository.getUIState(row.id)))));
        });
        try {
            const pending = repository.createSession('With input', null, null, state);
            state.branchDrafts.main.inputText = 'Changed by caller';
            const id = await pending;
            expect((await repository.getUIState(id))?.branchDrafts?.main?.inputText).toBe('Initial input');
            expect((await Promise.all(notified)).flat()).toEqual([{ branchDrafts: { main: { inputText: 'Initial input' } } }]);
        } finally { release(); }
    });
    it('shares initialization across concurrent consumers and rejects initialization after disposal', async () => {
        const reader = new SessionRepository(fs);
        const first = reader.init(), second = reader.init();
        expect(first).toBe(second);
        await Promise.all([first, second]);
        await reader.dispose();
        await expect(reader.init()).rejects.toMatchObject({ code: 'EACCES' });
    });

    it('moves existing execution sessions out of navigation and keeps their histories addressable', async () => {
        const owner = 'background-owner';
        await repository.ensureSession(owner, 'Shared title');
        const child = await repository.createSession('Delegated', null, owner);
        const ordinary = await repository.createSession('Shared title');
        await fs.meta.seq!.setEntry('/var/lib/sessions/folders.seq', 'navigation-version', '3');
        const reader = new SessionRepository(fs, undefined, undefined, undefined,
            session => session.id === owner || session.parentSessionId === owner);
        try {
            await reader.init();
            const descendant = await reader.createSession('Child execution', null, child);
            await reader.updateManifest(owner, {title: 'Updated execution'});
            expect((await reader.getManifest(owner)).title).toBe('Updated execution');
            for (const id of [owner, child, descendant]) expect((await reader.getManifest(id)).navigationHidden).toBe(true);
            expect((await reader.listSummaries()).map(row => row.id)).toEqual([ordinary]);
            expect((await reader.listSummariesInFolder(null)).map(row => row.id)).toEqual([ordinary]);
            expect((await reader.listSummaryPage(null, {limit: 1, rootsOnly: true})).items.map(row => row.id)).toEqual([ordinary]);
            expect(await reader.listChildSummaries(owner)).toEqual([]);
            expect((await reader.list()).map(row => row.id)).toEqual(expect.arrayContaining([owner, child, descendant, ordinary]));
        } finally {await reader.dispose();}
    });

    it('reindexes unchanged project summaries without rewriting their navigation rows', async () => {
        const id = await repository.createSession('Indexed');
        await repository.indexProjectSessions('/var/lib/sessions');
        const transaction = fs.meta.seq!.transaction!.bind(fs.meta.seq);
        const writes = vi.fn();
        const seq = new Proxy(fs.meta.seq!, { get(target, key) {
            if (key !== 'transaction') return Reflect.get(target, key);
            return (run: Parameters<typeof transaction>[0]) => transaction(tx => {
                const set = tx.setEntry.bind(tx);
                tx.setEntry = async (...args) => { writes(...args); await set(...args); };
                return run(tx);
            });
        } });
        const reader = new SessionRepository({ ...fs, meta: { ...fs.meta, seq } });
        await reader.indexProjectSessions('/var/lib/sessions');
        expect(writes).not.toHaveBeenCalled();
        await reader.dispose();
        await repository.updateManifest(id, { title: 'Changed' });
        await repository.indexProjectSessions('/var/lib/sessions');
        expect((await repository.listSummariesInFolder(null))[0].title).toBe('Changed');
    });
    it('conditionally migrates project references while preserving identity and rejecting stale updates', async () => {
        const previous = { id: 'legacy', directory: '/home/admin/projects/legacy' };
        await repository.createFolder('/Legacy', previous);
        const next = { id: 'legacy', directory: 'project:legacy', source: { kind: 'remote' as const } };
        await repository.replaceProjectReference('/Legacy', previous, next);
        expect((await repository.listFolders()).find(folder => folder.path === '/Legacy')?.project).toEqual(next);
        await expect(repository.replaceProjectReference('/Legacy', previous, next)).rejects.toMatchObject({ code: 'ECONFLICT' });
        await expect(repository.replaceProjectReference('/Legacy', next, { ...next, id: 'other', directory: 'project:other' }))
            .rejects.toMatchObject({ code: 'EINVAL' });
        await expect(repository.replaceProjectReference('/Legacy', next, { ...next, directory: previous.directory }))
            .rejects.toMatchObject({ code: 'EINVAL' });
        expect((await repository.listFolders()).find(folder => folder.path === '/Legacy')?.project).toEqual(next);
    });
    it('loads fresh navigation summaries in batches without history or editor state', async () => {
        const id = await repository.createSession('One');
        await repository.updateUIState(id, { scrollPosition: 123 });
        await fs.driver.createDirectory({ name: 'interrupted', parentPath: '/var/lib/sessions' });
        const batch = vi.fn(fs.meta.seq!.getEntriesMany.bind(fs.meta.seq));
        const reader = new SessionRepository({ ...fs, meta: { ...fs.meta,
            seq: { ...fs.meta.seq!, walkEntries: fs.meta.seq!.walkEntries.bind(fs.meta.seq), getEntriesMany: batch } } });
        const manifest = vi.spyOn(repository, 'getManifest');
        const summaries = await reader.listSummaries();
        expect(summaries).toHaveLength(1);
        expect(summaries[0]).toMatchObject({ id, title: 'One' });
        expect(summaries[0]).not.toHaveProperty('children');
        expect(summaries[0]).not.toHaveProperty('uiState');
        expect(batch).toHaveBeenCalledTimes(1);
        expect(batch.mock.calls[0][0].every(request => request.key === 'session')).toBe(true);
        expect(manifest).not.toHaveBeenCalled();
        await repository.updateManifest(id, { title: 'Changed' });
        expect((await reader.listSummaries())[0].title).toBe('Changed');
        const raw = JSON.parse((await fs.meta.seq!.getEntry(`/var/lib/sessions/${id}/session.seq`, 'session'))!);
        await fs.meta.seq!.setEntry(`/var/lib/sessions/${id}/session.seq`, 'session', JSON.stringify({ ...raw, storageVersion: 999 }));
        await expect(repository.listSummaries()).rejects.toThrow('version incompatible');
    });
    it('overlaps catalog reads while draining failures before leaving the transaction', async () => {
        await repository.createSession('One');
        await repository.createSession('Two');
        const transaction = fs.meta.seq!.readTransaction!.bind(fs.meta.seq);
        let active = 0, peak = 0;
        const traced: NonNullable<IFileSystem['meta']['seq']>['readTransaction'] = operation => transaction(async tx => {
            const getEntry = tx.getEntry.bind(tx);
            const wrapped = { ...tx, getEntry: async (path: string, key: string) => {
                active++; peak = Math.max(peak, active);
                try {
                    await Promise.resolve();
                    if (key === 'session') throw new Error('Read failed');
                    return await getEntry(path, key);
                } finally { active--; }
            } };
            try { return await operation(wrapped); }
            finally { expect(active).toBe(0); }
        });
        const reader = new SessionRepository({ ...fs, meta: { ...fs.meta, seq: { ...fs.meta.seq!, walkEntries: fs.meta.seq!.walkEntries.bind(fs.meta.seq), readTransaction: traced } } });
        await expect(reader.list()).rejects.toThrow('Read failed');
        expect(peak).toBeGreaterThan(1);
        await reader.dispose();
        expect(await repository.list()).toHaveLength(2);
    });
    it('tracks saved activity without promoting a Session for view-only preferences', async () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            const id = await repository.createSession('Activity');
            now.mockReturnValue(2000);
            await repository.updateUIState(id, { scrollPosition: 50, historyVisibility: 'hidden' });
            expect((await repository.getManifest(id)).updatedAt).toBe(1000);
            await repository.updateUIState(id, { branchDrafts: { main: { inputText: '', inputAgentId: 'default' } } });
            expect((await repository.getManifest(id)).updatedAt).toBe(1000);
            now.mockReturnValue(3000);
            await repository.updateUIState(id, { branchDrafts: { main: { inputText: 'draft' } } });
            expect((await repository.getManifest(id)).updatedAt).toBe(3000);
            now.mockReturnValue(4000);
            await repository.updateManifest(id, { title: 'Renamed' });
            expect(await repository.getManifest(id)).toMatchObject({ createdAt: 1000, updatedAt: 4000 });
        } finally { now.mockRestore(); }
    });
    it('persists execution mode across reopening and isolates it between Sessions', async () => {
        const first = await repository.createSession('Execute');
        const second = await repository.createSession('Chat');
        expect((await repository.getSessionSettings(first)).executionMode).toBeUndefined();
        await repository.saveSessionSettings(first, { executionMode: 'agent' });
        const reopened = new SessionRepository(fs); await reopened.init();
        try {
            expect((await reopened.getSessionSettings(first)).executionMode).toBe('agent');
            expect((await reopened.getSessionSettings(second)).executionMode).toBeUndefined();
        } finally { await reopened.dispose(); }
    });
    it('creates independent Sessions whose identities survive a title change', async () => {
        const ids = await Promise.all([repository.createSession('Same'), repository.createSession('Same')]);
        expect(new Set(ids).size).toBe(2);
        await repository.updateManifest(ids[0], { title: 'Renamed' });
        expect((await repository.getManifest(ids[0])).title).toBe('Renamed');
        expect((await repository.list()).map(session => session.id)).toEqual(expect.arrayContaining(ids));
        expect(await fs.driver.exists(`/var/lib/sessions/${ids[0]}/session.seq`)).toBe(true);
        expect(await fs.driver.exists('/home/admin/chats')).toBe(false);
    });
    it('stores history in records and reads changes through its filesystem projection', async () => {
        const id = await repository.createSession('History');
        const projection = await createSessionDataProjection(repository, id);
        try {
            await repository.writeDocument(id, 'round-one.json', '{"text":"first"}');
            expect(await projection.fs.driver.readContent('/history/round-one.json', { encoding: 'utf-8' })).toBe('{"text":"first"}');
            await repository.writeDocument(id, 'round-one.json', '{"text":"updated"}');
            expect(await projection.fs.driver.readContent('/history/round-one.json', { encoding: 'utf-8' })).toBe('{"text":"updated"}');
            await expect(projection.fs.driver.writeContent('/history/round-one.json', '{}')).rejects.toMatchObject({ code: 'EROFS' });
            expect(await fs.driver.exists(`/var/lib/sessions/${id}/conversation`)).toBe(false);
        } finally { await projection.dispose(); }
    });
    it('projects binary attachments independently from document companion directories', async () => {
        const id = await repository.createSession('Assets');
        await repository.writeAttachment(id, 'image.bin', new Uint8Array([0, 255, 128]).buffer);
        const assets = await repository.openAttachments(id);
        try { expect(new Uint8Array(await assets.driver.readContent('/image.bin', { encoding: 'binary' }))).toEqual(new Uint8Array([0, 255, 128])); }
        finally { await assets.dispose(); }
        await expect(repository.writeAttachment(id, '../escape', new ArrayBuffer(0))).rejects.toMatchObject({ code: 'EINVAL' });
    });
    it('reopens history/settings and merges concurrent independent settings updates', async () => {
        const id = await repository.createSession('Restart');
        await repository.updateUIState(id, { branchDrafts: { main: { inputText: 'draft' } } });
        const second = new SessionRepository(fs);
        await second.init();
        try {
            await Promise.all([repository.updateUIState(id, { historyVisibility: 'hidden' }), second.updateUIState(id, { scrollPosition: 42 })]);
            expect(await second.getUIState(id)).toMatchObject({ branchDrafts: { main: { inputText: 'draft' } }, historyVisibility: 'hidden', scrollPosition: 42 });
        } finally { await second.dispose(); }
    });
    it('merges independent branch drafts and preserves clearing a draft', async () => {
        const id = await repository.createSession('Drafts');
        await Promise.all([
            repository.updateUIState(id, { branchDrafts: { main: { inputText: 'main draft' } } }),
            repository.updateUIState(id, { branchDrafts: { experiment: { inputText: 'branch draft' } } }),
        ]);
        await repository.updateUIState(id, { branchDrafts: { main: { inputText: '' } } });
        expect((await repository.getUIState(id))?.branchDrafts).toEqual({ main: { inputText: '' }, experiment: { inputText: 'branch draft' } });
    });
    it('repairs an interrupted Session creation and list skips the incomplete record', async () => {
        const id = 'interrupted';
        const root = `/var/lib/sessions/${id}`;
        for (const name of ['session.seq', 'history.seq']) {
            await fs.driver.createFile({ name, parentPath: root, type: 'seqfile', recursive: true });
        }
        await fs.driver.createDirectory({ name: 'attachments', parentPath: root });
        expect(await repository.list()).toEqual([]);

        await repository.ensureSession(id, 'Recovered');
        expect((await repository.getManifest(id)).title).toBe('Recovered');
        expect((await repository.list()).map(session => session.id)).toContain(id);
    });

    it('omits a Session whose seqfile was removed while its records remain', async () => {
        const id = await repository.createSession('Interrupted deletion');
        await fs.driver.delete([`/var/lib/sessions/${id}/session.seq`]);
        expect(await fs.driver.exists(`/var/lib/sessions/${id}`)).toBe(true);
        expect(await repository.list()).toEqual([]);
    });

    it('repairs missing history without overwriting an existing Session record', async () => {
        const id = 'partial';
        const root = `/var/lib/sessions/${id}`;
        for (const name of ['session.seq', 'history.seq']) {
            await fs.driver.createFile({ name, parentPath: root, type: 'seqfile', recursive: true });
        }
        await fs.driver.createDirectory({ name: 'attachments', parentPath: root });
        await fs.meta.seq!.setEntry(`${root}/session.seq`, 'session', JSON.stringify({
            storageVersion: 1, id, title: 'Original', origin: 'tauri', createdAt: 1, updatedAt: 1, revision: 0,
        }));

        await repository.ensureSession(id, 'Replacement');
        const manifest = await repository.getManifest(id);
        expect(manifest.title).toBe('Original');
        expect(manifest.currentBranch).toBe('main');
    });

    it('stores Session folders and deletes Sessions/folders recursively', async () => {
        await repository.createFolder('/Work');
        await repository.createFolder('/Work/Projects');
        const id = await repository.createSession('Grouped', '/Work/Projects');
        expect((await repository.getManifest(id)).folder).toBe('/Work/Projects');
        expect((await repository.listFolders()).map(folder => folder.path)).toEqual(['/Work', '/Work/Projects']);

        await repository.deleteFolder('/Work', true);
        expect(await repository.listFolders()).toEqual([]);
        await expect(repository.getManifest(id)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('keeps every folder created concurrently', async () => {
        await Promise.all([repository.createFolder('/a'), repository.createFolder('/b')]);
        await repository.createFolder('/a/inner');
        expect((await repository.listFolders()).map(folder => folder.path)).toEqual(['/a', '/a/inner', '/b']);
    });

    it('refuses to place a Session or rename it into a missing folder', async () => {
        await expect(repository.createSession('Orphan', '/Work')).rejects.toMatchObject({ code: 'ENOENT' });
        const id = await repository.createSession('Rooted');
        await expect(repository.updateManifest(id, { folder: '/Work' })).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await repository.getManifest(id)).folder ?? null).toBeNull();
        const dirs = (await fs.driver.getChildren('/var/lib/sessions')).filter(node => node.type === 'directory');
        expect(dirs.map(node => node.name)).toEqual([id]);
    });

    it('does not resurrect records left behind by a deleted Session identity', async () => {
        const id = 'reused-identity';
        await repository.ensureSession(id, 'Original');
        await repository.writeDocument(id, 'round-r1.json', '{"id":"r1"}');
        // A crash between the physical delete and the record cleanup leaves records.
        await fs.driver.delete([`/var/lib/sessions/${id}`], { recursive: true });
        await repository.ensureSession(id, 'Reused');
        expect((await repository.getManifest(id)).title).toBe('Reused');
        expect(await repository.readDocument(id, 'round-r1.json')).toBeNull();
    });

    it('moves folder records and Session ownership together on rename', async () => {
        await repository.createFolder('/Work');
        await repository.createFolder('/Work/Projects');
        const id = await repository.createSession('Grouped', '/Work/Projects');
        await repository.renameFolder('/Work', '/Archive');
        expect((await repository.listFolders()).map(folder => folder.path)).toEqual(['/Archive', '/Archive/Projects']);
        expect((await repository.getManifest(id)).folder).toBe('/Archive/Projects');
    });

    it('rejects unknown identities and incompatible storage without creating data', async () => {
        await expect(repository.getManifest('missing')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(repository.readDocument('missing', 'round-r1.json')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(repository.readHistoryChain('missing')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(repository.getSessionSettings('missing')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(repository.getLoadState('missing')).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(repository.getManifest('/old.chat')).rejects.toThrow('identity');
        const id = await repository.createSession('Bad version');
        await fs.meta.seq!.setEntry(`/var/lib/sessions/${id}/session.seq`, 'session', JSON.stringify({ id, storageVersion: 0 }));
        await expect(repository.getManifest(id)).rejects.toThrow('incompatible');
        await expect(repository.readDocument(id, 'round-r1.json')).rejects.toThrow('incompatible');
        await expect(repository.readHistoryChain(id)).rejects.toThrow('incompatible');
        await expect(repository.getSessionSettings(id)).rejects.toThrow('incompatible');
        await expect(repository.getLoadState(id)).rejects.toThrow('incompatible');
        await expect(repository.list()).rejects.toThrow('incompatible');
        expect(await fs.driver.exists('/var/lib/sessions/missing')).toBe(false);
    });
});

it('reopens a historical session with a mutable execution preference', async () => {
    const id = await repository.createSession('Mode');
    const path = `/var/lib/sessions/${id}/session.seq`;
    await fs.meta.seq!.transaction!(tx => tx.setEntry(path, 'settings', JSON.stringify({executionMode: 'agent', executionModeLocked: true})));
    expect(await repository.getSessionSettings(id)).toMatchObject({executionMode: 'agent', executionModeLocked: false});
    await repository.saveSessionSettings(id, {executionMode: 'chat', temperature: 0.2});
    const reopened = new SessionRepository(fs);
    expect((await reopened.getLoadState(id)).settings).toMatchObject({executionMode: 'chat', executionModeLocked: false, temperature: 0.2});
});


it('notifies settings changes and restores input preferences from a fresh repository', async () => {
    const id = await repository.createSession('Preferences');
    const changed = vi.fn(), unsubscribe = repository.subscribe(changed);
    await repository.saveSessionSettings(id, { connectionId: 'new-connection', modelTier: 'fast', temperature: 0.4 });
    expect(changed).toHaveBeenCalledWith({ sessionId: id, kind: 'session' });
    await repository.updateUIState(id, { branchDrafts: { main: { inputText: 'draft', inputAgentId: 'new-agent' } } });
    const fresh = new SessionRepository(fs);
    expect((await fresh.getLoadState(id)).settings).toMatchObject({ connectionId: 'new-connection', modelTier: 'fast', temperature: 0.4 });
    expect((await fresh.getUIState(id))?.branchDrafts?.main).toEqual({ inputText: 'draft', inputAgentId: 'new-agent' });
    unsubscribe();
});

it('conditionally updates opaque UI state in the existing Session transaction and rejects a stale writer', async () => {
    const id = await repository.createSession('Conditional UI'), first = await repository.getManifest(id);
    const other = new SessionRepository(fs); const changed = vi.fn(); repository.subscribe(changed);
    try {
        const writes = await Promise.allSettled([
            repository.compareAndSetUIState(id, first.revision!, {operationRecords: [{id: 'one'}]}),
            other.compareAndSetUIState(id, first.revision!, {operationRecords: [{id: 'two'}]}),
        ]);
        expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(writes.find(result => result.status === 'rejected')).toMatchObject({reason: {code: 'SESSION_UI_STATE_CONFLICT'}});
        const current = await repository.getManifest(id); expect(current.revision).toBe(first.revision! + 1);
        expect(current.uiState?.operationRecords).toHaveLength(1);
        expect(changed).toHaveBeenCalledTimes(writes[0].status === 'fulfilled' ? 1 : 0);
    } finally {await other.dispose();}
});
it('copies conditional UI input before storage awaits and never persists a caller-supplied revision', async () => {
    const id = await repository.createSession('Copied UI'), first = await repository.getManifest(id), patch = {scrollPosition: 12};
    const pending = repository.compareAndSetUIState(id, first.revision!, patch); patch.scrollPosition = 99; await pending;
    expect((await repository.getUIState(id))?.scrollPosition).toBe(12);
    await repository.updateManifest(id, {revision: 123456});
    expect((await repository.getManifest(id)).revision).toBe(first.revision! + 1);
    await expect(repository.compareAndSetUIState(id, -1, {scrollPosition: 0})).rejects.toMatchObject({code: 'SESSION_UI_STATE_VERSION_INVALID'});
    expect((await repository.getUIState(id))?.scrollPosition).toBe(12);
});
it('logs conditional UI outcomes without opaque data and preserves results when diagnostics fail', async () => {
    const id = await repository.createSession('Diagnostics'), before = await repository.getManifest(id);
    const debug = vi.fn((_message: string, _data?: unknown) => {throw new Error('Sink failed');}), warn = vi.fn((_message: string, _data?: unknown) => {throw new Error('Sink failed');});
    const reader = new SessionRepository(fs, undefined, {debug, warn, info() {}, error() {}});
    try {
        await reader.compareAndSetUIState(id, before.revision!, {operationRecords: [{input: 'PRIVATE_PAYLOAD'}]});
        await expect(reader.compareAndSetUIState(id, before.revision!, {})).rejects.toMatchObject({code: 'SESSION_UI_STATE_CONFLICT'});
        expect(debug.mock.calls[0][1]).toMatchObject({operation: 'session.ui-state.update', stage: 'conditional-write', result: 'success'});
        expect(warn.mock.calls[0][1]).toMatchObject({code: 'SESSION_UI_STATE_CONFLICT', result: 'failure'});
        expect(JSON.stringify([...debug.mock.calls, ...warn.mock.calls])).not.toContain('PRIVATE_PAYLOAD');
    } finally {await reader.dispose();}
});

it('pages a time-ordered summary index and maintains it across updates, moves and deletion', async () => {
    await repository.createFolder('/Rows'); await repository.createFolder('/Other');
    const ids: string[] = [];
    const clock = vi.spyOn(Date, 'now');
    try {
    for (let i = 0; i < 24; i++) {
        clock.mockReturnValue(i + 1);
        const id = await repository.createSession(`row-${i}`, '/Rows', null, undefined, {agentId: i % 2 ? 'writer' : 'reader'});
        await repository.updateManifest(id, {updatedAt: i + 1}); ids.push(id);
    }
    const history = vi.spyOn(repository, 'getManifest'), scan = vi.spyOn(repository, 'listSummariesInFolder');
    const page = await repository.listSummaryPage('/Rows', {limit: 15});
    expect(page.items.map(row => row.id)).toEqual(ids.slice(9).reverse());
    expect(page.nextCursor).toBeDefined();
    expect(history).not.toHaveBeenCalled(); expect(scan).not.toHaveBeenCalled();
    expect((await repository.listSummaryPage('/Rows', {cursor: page.nextCursor, limit: 15})).items).toHaveLength(9);
    clock.mockReturnValue(100);
    const inserted = await repository.createSession('Inserted after paging', '/Rows');
    expect((await repository.listSummaryPage('/Rows', {cursor: page.nextCursor, limit: 15})).items.map(row => row.id)).toEqual(ids.slice(0, 9).reverse());
    await repository.deleteSession(inserted);
    expect((await repository.listSummaryPage('/Rows', {limit: 15, agentId: 'writer'})).items).toHaveLength(12);
    clock.mockReturnValue(100);
    await repository.updateManifest(ids[0], {title: 'Latest'});
    expect((await repository.listSummaryPage('/Rows', {limit: 1})).items[0].id).toBe(ids[0]);
    await repository.updateManifest(ids[0], {folder: '/Other'});
    expect((await repository.listSummaryPage('/Rows', {limit: 1})).items[0].id).toBe(ids[23]);
    await repository.deleteSession(ids[23]);
    expect((await repository.listSummaryPage('/Rows', {limit: 1})).items[0].id).toBe(ids[22]);
    } finally {clock.mockRestore();}
});

it('rebuilds the ordered index from existing metadata once and preserves off-page parent titles', async () => {
    await repository.createFolder('/Indexed');
    const parent = await repository.createSession('Old parent', '/Indexed');
    for (let i = 0; i < 18; i++) await repository.createSession(`child-${i}`, '/Indexed', parent);
    const path = '/var/lib/sessions/folders.seq';
    await fs.meta.seq!.setEntry(path, 'navigation-version', '1');
    const keys: string[] = [];
    await fs.meta.seq!.walkEntries(path, entry => {keys.push(entry.key); return true;}, {keyPrefix: 'recent/'});
    await fs.meta.seq!.transaction!(async tx => {for (const key of keys) await tx.deleteEntry(path, key);});
    const reader = new SessionRepository(fs);
    try {
        await reader.init();
        const page = await reader.listSummaryPage('/Indexed', {limit: 15});
        expect(page.items).toHaveLength(15);
        expect(page.items.filter(row => row.parentSessionId === parent).every(row => row.parentTitle === 'Old parent')).toBe(true);
        expect(await fs.meta.seq!.getEntry(path, 'navigation-version')).toBe(NAVIGATION_SCHEMA);
    } finally {await reader.dispose();}
});

it.each(['private fixture summary', JSON.stringify({id: 'bad', title: 'private fixture summary'})])('reports a malformed summary index without exposing its stored contents: %s', async raw => {
    const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()};
    await fs.meta.seq!.setEntry('/var/lib/sessions/folders.seq', 'recent//all/0000000000000000/bad', raw);
    const reader = new SessionRepository(fs, undefined, logger);
    await expect(reader.listSummaryPage(null, {limit: 15})).rejects.toMatchObject({code: 'EIO', message: expect.not.stringContaining('private fixture')});
    expect(logger.error).toHaveBeenCalledWith('session.navigation', expect.objectContaining({code: 'SESSION_SUMMARY_PARSE_FAILED', operationId: expect.any(String), stage: 'index-page'}));
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private fixture');
    await reader.dispose();
});

it('stops cold summary traversal before reading the next storage batch', async () => {
    for (let i = 0; i < 65; i++) await repository.createSession(`Summary ${i}`);
    const read = vi.fn(fs.meta.seq!.getEntriesMany.bind(fs.meta.seq)), visit = vi.fn(async () => false);
    const seq = new Proxy(fs.meta.seq!, {get: (target, key) => key === 'getEntriesMany' ? read : Reflect.get(target, key)});
    const reader = new SessionRepository({...fs, meta: {...fs.meta, seq}});
    try {await reader.walkSummaries(visit);} finally {await reader.dispose();}
    expect(visit).toHaveBeenCalledTimes(1); expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0]).toHaveLength(64);
    expect(await repository.listSummaries()).toHaveLength(65);
});
it('propagates a summary visitor failure without reading further batches', async () => {
    await repository.createSession('Summary');
    await expect(repository.walkSummaries(async () => {throw new Error('VISITOR_FAILED');})).rejects.toThrow('VISITOR_FAILED');
});


it('publishes the latest completed assistant response in both navigation summaries', async () => {
    const id = await repository.createSession('Response timing');
    const createdAt = (await repository.getManifest(id)).createdAt;
    const save = (name: string, completedAt: number, role: string, status = 'completed') =>
        repository.writeDocument(id, `round-${name}.json`, JSON.stringify({completedAt, status, output: [{role}]}));
    await save('new', createdAt + 4, 'assistant');
    await save('old', createdAt + 1, 'assistant');
    await save('user', createdAt + 5, 'user');
    await save('failed', createdAt + 6, 'assistant', 'failed');
    await repository.updateManifest(id, {title: 'Renamed'});
    const expected = {id, title: 'Renamed', createdAt, lastResponseAt: createdAt + 4};
    expect(await repository.listSummariesInFolder(null)).toEqual([expect.objectContaining(expected)]);
    expect((await repository.listSummaryPage(null, {limit: 1})).items).toEqual([expect.objectContaining(expected)]);
});

it('isolates failing observers from successful writes and later listeners', async () => {
    const received = vi.fn();
    repository.subscribe(() => {throw new Error('Observer failed');});
    repository.subscribe(received);
    const id = await repository.createSession('Committed');
    await repository.updateManifest(id, {title: 'Renamed'});
    expect((await repository.getManifest(id)).title).toBe('Renamed');
    expect(received).toHaveBeenCalledTimes(2);
});

it('reads relocation fences and child flags for only the selected navigation window',async()=>{
    const parent=await repository.createSession('parent');
    await repository.createSession('child',null,parent);
    const other=await repository.createSession('moving');
    const scan=vi.spyOn(repository,'pendingStorageSessionIds');
    await fs.meta.seq!.setEntry('/var/lib/sessions/folders.seq','moving/'+other,'pending');
    const page=await repository.listSummaryPage(null,{limit:50,rootsOnly:true});
    expect(page.items.map(row=>[row.id,row.hasChildren])).toEqual([[parent,true]]);
    expect(scan).not.toHaveBeenCalled();
    await fs.meta.seq!.deleteEntry('/var/lib/sessions/folders.seq','moving/'+other);
});

it('maintains the active root window across folder moves, archive, deletion and reopening', async () => {
    await repository.createFolder('/One');
    await repository.createFolder('/Two');
    const root = await repository.createSession('Root', '/One');
    await repository.createSession('Child', '/One', root);
    const other = await repository.createSession('Other', '/Two');
    const read = () => repository.listActiveRootWindow(['/One'], 10);
    expect(await read()).toMatchObject([{id: root, hasChildren: true}]);
    await repository.updateManifest(other, {folder: '/One'});
    expect(await read()).toHaveLength(2);
    await repository.updateManifest(other, {archivedAt: Date.now()});
    expect(await read()).toMatchObject([{id: root}]);
    await repository.updateManifest(other, {archivedAt: undefined});
    await repository.deleteSession(other);
    const reopened = new SessionRepository(fs);
    try {
        await reopened.init();
        expect(await reopened.listActiveRootWindow(['/One', '/Two'], 10)).toMatchObject([{id: root}]);
    } finally {await reopened.dispose();}
});

it('refreshes folder presence and pending deletion between navigation snapshots', async () => {
    repository.setNavigationContext(new AsyncLocalStorage<object>());
    const read = (folder: string | null) => repository.withNavigationSnapshot(async () =>
        Promise.all([repository.listSummariesInFolder(folder), repository.pendingSessionDeletions()]));
    expect(await read(null)).toEqual([[], []]);
    const id = await repository.createSession('Directory');
    expect((await read(null))[0]).toMatchObject([{id}]);
    await repository.createFolder('/Work');
    await repository.updateManifest(id, {folder: '/Work'});
    expect(await read(null)).toEqual([[], []]);
    expect((await read('/Work'))[0]).toMatchObject([{id}]);
    await repository.requestSessionDeletion(id, 'remove-directory');
    expect((await read('/Work'))[1]).toMatchObject([{id}]);
});

it('invalidates a primed directory across repositories and isolates returned rows', async () => {
    repository.setNavigationContext(new AsyncLocalStorage<object>());
    const read = () => repository.withNavigationSnapshot(() => repository.listSummariesInFolder(null));
    const id = await repository.createSession('Initial');
    const writer = new SessionRepository(fs);
    await writer.init();
    try {
        (await read())[0]!.title = 'Caller mutation';
        expect((await read())[0]!.title).toBe('Initial');
        await writer.updateManifest(id, {title: 'Changed'});
        expect((await read())[0]!.title).toBe('Changed');
        await writer.requestSessionDeletion(id, 'other-writer');
        expect(await read()).toEqual([]);
    } finally {await writer.dispose();}
});

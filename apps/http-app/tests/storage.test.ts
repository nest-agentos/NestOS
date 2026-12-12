import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openLocalFSBackend, type LocalFSBackend } from '@nestos/vfsdriver-local';
import { NodeSqliteSidecarDb } from '@nestos/node-host/storage';
import { guardHostStorage } from '@nestos/node-host/storage';

let directory: string, backend: LocalFSBackend;
beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'nestos-host-'));
    backend = await openLocalFSBackend({ rootDir: path.join(directory, 'data'), sidecarDir: path.join(directory, 'meta'), createDb: NodeSqliteSidecarDb.open });
});
afterEach(async () => { await backend.close(); await rm(directory, { recursive: true, force: true }); });
it('commits and rolls back records across two SeqFiles inside the daemon', async () => {
    await backend.records.transaction!(async transaction => {
        await transaction.setRecordField('/a.seq', 'revision', 1); await transaction.setRecordField('/b.seq', 'result', 'keep');
    });
    await expect(backend.records.transaction!(async transaction => {
        await transaction.setRecordField('/a.seq', 'revision', 2); await transaction.setRecordField('/b.seq', 'result', 'discard'); throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await backend.records.getRecordFieldsMany!([{ path: '/a.seq', field: 'revision' }, { path: '/b.seq', field: 'result' }])).toEqual([1, 'keep']);
});
it('blocks symlink escapes, private metadata and traversal beneath the application runtime', async () => {
    await writeFile(path.join(directory, 'secret'), 'private'); await symlink(directory, path.join(directory, 'data', 'escape'));
    const storage = guardHostStorage(backend, path.join(directory, 'data'));
    await expect(storage.read('/escape/secret')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(storage.read('/../secret')).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(storage.read('/_meta/private')).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(storage.writeAtomic!('/_meta/private', new Uint8Array(), {createOnly: true})).rejects.toMatchObject({code: 'EINVAL'});
    await expect(storage.assertMutableSubtree!('/__vfs_namespace_journal__')).rejects.toMatchObject({code: 'EINVAL'});
    await expect(storage.writeAtomic!('/escape/secret', new Uint8Array(), {offset: 0})).rejects.toMatchObject({code: 'EACCES'});
});

it('serves a read snapshot while another Node connection has an uncommitted write', async () => {
    await backend.records.setRecordField('/a.seq', 'state', 'committed');
    const writer = await NodeSqliteSidecarDb.open(path.join(directory, 'meta/index.db'));
    await writer.begin();
    try {
        await writer.setRecordField('/a.seq', 'state', 'pending');
        backend.resetSidecarStats();
        expect(await backend.records.getRecordField('/a.seq', 'state')).toBe('committed');
        expect(backend.sidecarStats.begin).toBe(0);
        expect(backend.sidecarStats.readTransaction).toBe(1);
    } finally {await writer.rollback(); await writer.close();}
});

it('reads externally edited global Kanban files without rebuilding or reopening the filesystem',async()=>{
    const {createVFS}=await import('@nestos/vfs-core');
    const {ensureKanbanConfiguration}=await import('../../../backend/app-core/src/presets/kanban-global-configuration');
    const {resolveKanbanConfiguration}=await import('../../../backend/app-core/src/presets/kanban-configuration-files');
    const {manager}=await createVFS({rootBackend:backend});
    try{
        const fs=await manager.openFileSystem('/');await ensureKanbanConfiguration(fs);
        await writeFile(path.join(directory,'data/etc/kanban/development/planning.md'),'Externally tuned planning prompt');
        expect((await resolveKanbanConfiguration(fs,fs,'development')).find(file=>file.name==='planning.md')?.content).toBe('Externally tuned planning prompt');
    }finally{await manager.dispose();}
});

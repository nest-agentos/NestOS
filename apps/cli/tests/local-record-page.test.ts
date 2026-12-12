import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFSBackend } from '@nestos/vfsdriver-local';
import { NodeSqliteSidecarDb } from '@nestos/node-host/storage';
import type { ISidecarDb } from '@nestos/vfsdriver-local';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it.each(['node'] as const)('bounds SQLite page payloads and retains totals and transaction visibility (%s)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'record-page-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    let db!: ISidecarDb;
    const backend = new LocalFSBackend({ rootDir: root, sidecarDir: join(root, '.meta'),
        createDb: async path => db = await NodeSqliteSidecarDb.open(path) });
    await backend.init(); cleanup.push(() => backend.close());
    await backend.records.transaction!(async tx => {
        for (let i = 0; i < 120; i++) await tx.setRecordField('/r', `a_%/${String(i).padStart(3, '0')}`, { i });
        await tx.setRecordField('/r', 'aXother', 'excluded');
    });
    const page = vi.spyOn(db as Required<ISidecarDb>, 'listRecordFieldsPage');
    const full = vi.spyOn(db, 'listRecordFields');
    const visit = vi.fn((_field: string) => true);
    expect(await backend.records.walkRecordFields('/r', visit, { prefix: 'a_%/', offset: 50, limit: 3 }))
        .toEqual({ total: 120, processed: 3 });
    expect(visit.mock.calls.map(call => call[0])).toEqual(['a_%/050', 'a_%/051', 'a_%/052']);
    expect((await page.mock.results[0].value).rows).toHaveLength(3);
    expect(full).not.toHaveBeenCalled();
    expect(await backend.records.walkRecordFields('/r', visit, { prefix: 'a_%/', offset: 200, limit: 3 }))
        .toEqual({ total: 120, processed: 0 });
    expect(await backend.records.walkRecordFields('/r', visit, { prefix: 'a_%/', limit: 0 }))
        .toEqual({ total: 120, processed: 0 });
    expect(await backend.records.walkRecordFields('/missing', visit, { limit: 3 })).toEqual({ total: 0, processed: 0 });
    expect(await backend.records.walkRecordFields('/r', () => false, { limit: 3 })).toEqual({ total: 121, processed: 0 });
    await expect(backend.records.transaction!(async tx => {
        await tx.setRecordField('/r', 'new', 1);
        expect(await tx.walkRecordFields('/r', () => true, { prefix: 'new', limit: 1 })).toEqual({ total: 1, processed: 1 });
        throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await backend.records.walkRecordFields('/r', () => true, { prefix: 'new', limit: 1 })).toEqual({ total: 0, processed: 0 });
    // A reader opened before the intent must recover it before serving a bounded page.
    await backend.mkdir('/old');
    await backend.records.setRecordField('/old/r', 'item', 1);
    await db.setRecordField('/__vfs_namespace_journal__', 'intent', { id: 1, fromPath: '/old', toPath: '/new' });
    if (db.movePathData) {
        expect(await backend.records.walkRecordFields('/new/r', () => true, { limit: 1 })).toEqual({ total: 1, processed: 1 });
        expect(await db.getRecordField('/__vfs_namespace_journal__', 'intent')).toBeUndefined();
    } else {
        await expect(backend.records.walkRecordFields('/new/r', () => true, { limit: 1 })).rejects.toThrow('recoverable rename support');
        expect(await db.getRecordField('/__vfs_namespace_journal__', 'intent')).toBeDefined();
    }
});

async function nodeSidecar() {
    const root = await mkdtemp(join(tmpdir(), 'node-sqlite-sidecar-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'index.db');
    const db = await NodeSqliteSidecarDb.open(file);
    cleanup.push(() => db.close());
    const native = db as unknown as { db: import('@nestos/vfsdriver-local').RowDatabase; statements: Map<string, unknown> };
    return { db, file, native };
}

it('uses WAL/FULL on node:sqlite and waits for a writer without blocking its commit', async () => {
    const { db, native, file } = await nodeSidecar();
    expect(db.durability).toBe('full');
    expect(native.db.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 });
    expect(native.db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    expect(native.db.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 0 });
    await db.begin();
    await db.setRecordField('/r', 'key', 'new');
    const other = await NodeSqliteSidecarDb.open(file);
    cleanup.push(() => other.close());
    expect(await other.readTransaction(tx => tx.getRecordField('/r', 'key'))).toBeUndefined();
    const pending = other.begin();
    await db.commit();
    await pending;
    expect(await other.getRecordField('/r', 'key')).toBe('new');
    await other.rollback();
});

it('bounds node:sqlite bindings and statement retention for large heterogeneous requests', async () => {
    const { db, native } = await nodeSidecar();
    const names = Array.from({ length: 33_000 }, (_, index) => 'k' + index);
    await db.setRecordField('/r', 'k32999', 1);
    expect(await db.getRecordFields('/r', names)).toEqual({ k32999: 1 });
    for (let size = 1; size <= 130; size++) await db.getRecordFields('/r', names.slice(0, size));
    expect(native.statements.size).toBe(128);
});

it('preserves the host startup diagnostic when an incompatible schema is detected', async () => {
    const { native, file } = await nodeSidecar();
    native.db.exec('UPDATE _schema_version SET version = 9999');
    await expect(NodeSqliteSidecarDb.open(file)).rejects.toMatchObject({
        code: 'DATABASE_SCHEMA_INCOMPATIBLE',
        startupDiagnostic: { stage: 'storage.sidecar.initialize', database: file, code: 'DATABASE_SCHEMA_INCOMPATIBLE' },
    });
    expect(native.db.prepare('SELECT version FROM _schema_version').get()).toMatchObject({ version: 9999 });
});

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { RowDatabase } from '@nestos/vfsdriver-local';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { TauriSqlSidecarDb } from '../src/db/tauri-sql-sidecar';

interface Invocation {
    query: string;
    values: unknown[];
    transactionId?: number;
    commit?: boolean;
}

function sqliteHost(db: RowDatabase) {
    let next = 0;
    let transaction: number | undefined;
    return (command: string, request: Invocation) => {
        if (command === 'sidecar_open_scope') return 1;
        if (command === 'sidecar_open_database' || command === 'sidecar_close_database') return;
        if (command === 'sidecar_begin') {
            db.exec('BEGIN');
            return transaction = ++next;
        }
        assert.equal(request.transactionId, transaction);
        if (command === 'sidecar_finish') {
            db.exec(request.commit ? 'COMMIT' : 'ROLLBACK');
            transaction = undefined;
            return;
        }
        const statement = db.prepare(request.query);
        if (command.endsWith('_select')) return statement.all(...request.values);
        assert.ok(command.endsWith('_execute'));
        return statement.run(...request.values);
    };
}

async function exerciseMerge(sidecar: TauriSqlSidecarDb, statementCount: () => number) {
    const path = '/bulk.seq';
    const fields = Object.fromEntries(Array.from({length: 4096}, (_, i) => ['x' + i, i]));
    await sidecar.setRecordField(path, 'kept', true);
    const before = statementCount();
    await sidecar.transaction(tx => tx.setRecordFields!(path, fields));
    assert.equal(statementCount() - before, 16);
    assert.equal(await sidecar.getRecordField(path, 'kept'), true);
    assert.equal(await sidecar.getRecordField(path, 'x4095'), 4095);
    await assert.rejects(sidecar.transaction(async tx => {
        await tx.setRecordFields!(path, {x4095: 0, big: 'x'.repeat(600 * 1024)});
        throw new Error('injected');
    }), /injected/);
    assert.equal(await sidecar.getRecordField(path, 'x4095'), 4095);
    assert.equal(await sidecar.getRecordField(path, 'big'), undefined);
}

async function exercisePins(sidecar: TauriSqlSidecarDb, root: string, child: string, sibling: string) {
    const row = {icon: null, device_handler: null, is_asset_dir: 0, tags: null, extra: null};
    await sidecar.upsertMetaExt({...row, path: child, metadata: '{"vfsFixedLayout":true}'});
    await assert.rejects(sidecar.readTransaction(tx => tx.assertMutableSubtree!(root)), {code: 'EBUSY'});
    await sidecar.upsertMetaExt({...row, path: child, metadata: '{"vfsFixedLayout":false}'});
    await sidecar.upsertMetaExt({...row, path: sibling, metadata: '{"vfsFixedLayout":true}'});
    await sidecar.assertMutableSubtree(root);
}

async function exerciseDeletion(sidecar: TauriSqlSidecarDb) {
    const root = '/中_%😀', child = root + '/叶', sibling = root + '0';
    for (const path of [root, child, sibling]) {
        await sidecar.setRecordField(path, 'kept', 42);
        await sidecar.syncTags(path, ['tag']);
    }
    await assert.rejects(sidecar.transaction(async tx => {
        await tx.clearRecordSubtree!(root);
        await tx.deleteMetaExt(root);
        throw new Error('rollback');
    }), /rollback/);
    assert.equal(await sidecar.getRecordField(child, 'kept'), 42);
    assert.equal((await sidecar.queryByTag('tag')).length, 3);
    await exercisePins(sidecar, root, child, sibling);
    await sidecar.transaction(async tx => {
        await tx.movePathData!(root, '/moved');
        await tx.clearRecordSubtree!('/moved');
        await tx.deleteMetaExt('/moved');
    });
    await sidecar.assertPathDataVacant('/moved');
    await sidecar.assertPathDataVacant(root);
    assert.equal(await sidecar.getRecordField(sibling, 'kept'), 42);
    assert.deepEqual(await sidecar.queryByTag('tag'), [sibling]);
}

test('runs Tauri field merges and literal subtree deletes on the transaction-scoped connection', async () => {
    const moduleName = 'node:sqlite';
    const { DatabaseSync } = await import(moduleName) as { DatabaseSync: new (path: string) => RowDatabase & { close(): void } };
    const db = new DatabaseSync(':memory:');
    const invoke = sqliteHost(db);
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    try {
        let upserts = 0;
        mockIPC((command, args) => {
            const request = args as unknown as Invocation;
            if (request.query?.startsWith('INSERT INTO records(')) upserts++;
            return invoke(command, request);
        });
        const sidecar = await TauriSqlSidecarDb.open('test.db');
        try {
            await exerciseMerge(sidecar, () => upserts);
            await exerciseDeletion(sidecar);
        } finally { await sidecar.close(); }
    } finally {
        clearMocks();
        Reflect.deleteProperty(globalThis, 'window');
        db.close();
    }
});

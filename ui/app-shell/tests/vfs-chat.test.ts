/**
 * SessionRepository integration through LocalFS and the real Node SQLite sidecar.
 */

import { describe, it, expect, beforeEach, onTestFinished } from 'vitest';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createVFS } from '@nestos/vfs-core';
import { openLocalFSBackend } from '@nestos/vfsdriver-local';
import { NodeSqliteSidecarDb } from '@nestos/node-host/storage';
import { SessionRepository } from '@nestos/llm-session';

async function createFixture(): Promise<SessionRepository> {
    const base = await fsp.mkdtemp(join(tmpdir(), 'nestos-session-localfs-'));
    onTestFinished(() => fsp.rm(base, { recursive: true, force: true }));
    const backend = await openLocalFSBackend({
        rootDir: join(base, 'data'),
        sidecarDir: join(base, 'sidecar'),
        createDb: NodeSqliteSidecarDb.open,
    });
    const { manager: vfs } = await createVFS({ rootBackend: backend });
    onTestFinished(() => vfs.dispose());
    const engine = new SessionRepository(await vfs.openFileSystem('/'));
    onTestFinished(() => engine.dispose());
    await engine.init();
    return engine;
}

describe('Session repository on LocalFS', () => {
    let repository: SessionRepository;
    beforeEach(async () => { repository = await createFixture(); });
    it('persists Session metadata, history and binary attachments', async () => {
        const id = await repository.createSession('Session');
        await repository.writeDocument(id, 'round-one.json', '{"content":"hello"}');
        await repository.writeAttachment(id, 'image.bin', new Uint8Array([0, 255]).buffer);
        expect((await repository.getManifest(id)).title).toBe('Session');
        expect(await repository.readDocument(id, 'round-one.json')).toBe('{"content":"hello"}');
        expect(new Uint8Array(await (await repository.readSessionAsset(id, 'image.bin'))!.arrayBuffer())).toEqual(new Uint8Array([0, 255]));
    });
    it('lists independent Sessions after title changes', async () => {
        const ids = await Promise.all([repository.createSession('A'), repository.createSession('B')]);
        await repository.updateManifest(ids[0], { title: 'Renamed' });
        expect((await repository.list()).map(session => session.id)).toEqual(expect.arrayContaining(ids));
        expect((await repository.getManifest(ids[0])).title).toBe('Renamed');
    });
});

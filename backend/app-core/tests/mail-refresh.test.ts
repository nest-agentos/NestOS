import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {randomUUID} from '@nestos/common';
import {mailView} from '../src/host/mail-view';
import {mailCollection} from '../src/mail/collection';
import {MailLifecycle, stopMailArchiveCleanup} from '../src/mail/lifecycle';
import {MailState} from '../src/mail/state';
import {acquireCollectionFiles} from '../src/digital-twin/collection-files';

const path = '/reddit/abc.email';
const target = {kind: 'tool' as const, id: 'fixture.collect', version: '1', digest: 'fixture'};
const message = (body: string) => 'Subject: Fixture\nMessage-ID: <abc@reddit.com>\n\n' + body;

async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const files = await manager.openFileSystem('/home/admin/emails');
    await files.driver.createFile({parentPath: '/reddit', name: '.mail-source.json', recursive: true,
        content: JSON.stringify({format: 'nestos.mail-source', version: 1, provider: {id: 'reddit', name: 'Reddit'}, account: {id: 'public', name: 'Reddit'}})});
    await files.driver.createFile({parentPath: '/reddit', name: 'abc.email', content: message('Original')});
    const mail = await mailView(manager);
    const queue = mailCollection(manager);
    const version = (await mail.readThread({id: path})).messages[0].archiveVersion!;
    return {manager, files, mail, queue, version};
}

it('keeps only the latest admitted request and rejects an older scanner result', async () => {
    const f = await fixture();
    const scan = acquireCollectionFiles(await f.manager.openFileSystem('/'), 'mail-refresh',
        {target, destination: 'emails'}, async () => {}, undefined, f.queue);
    try {
        const a = {id: path, version: f.version, operationId: randomUUID()};
        const b = {...a, operationId: randomUUID()};
        await f.mail.requestMessageRefresh!(a);
        expect((await f.mail.readThread({id: path})).messages[0].refreshPending).toBe(true);
        await f.mail.requestMessageRefresh!(b);
        await f.mail.requestMessageRefresh!(a);
        const rows = await scan.vfs.pendingMailRefresh!('reddit', 20);
        expect(rows).toEqual([{path: 'reddit/abc.email', operationId: b.operationId}]);
        expect(await scan.vfs.publishMailRefresh!(rows[0].path, a.operationId, message('Old'))).toBe('obsolete');
        expect(await scan.vfs.publishMailRefresh!(rows[0].path, b.operationId, message('Current'))).toBe('published');
        expect(await f.files.driver.readContent(path, {encoding: 'utf-8'})).toBe(message('Current'));
        expect(await scan.vfs.pendingMailRefresh!('reddit', 20)).toEqual([]);
        await f.mail.requestMessageRefresh!(b);
        expect(await scan.vfs.pendingMailRefresh!('reddit', 20)).toEqual([]);
        await expect(scan.vfs.pendingMailRefresh!('../reddit', 1)).rejects.toThrow();
    } finally {await scan.release(); await f.mail.dispose(); await f.manager.dispose();}
});

it('retains the request on a write failure and verifies an unknown successful publish', async () => {
    const f = await fixture();
    const operationId = randomUUID(), replacement = message('Replacement');
    try {
        await f.mail.requestMessageRefresh!({id: path, version: f.version, operationId});
        const failBefore = async () => {throw new Error('Before write');};
        await expect(f.queue.publishRefresh(path, operationId, replacement, failBefore)).rejects.toThrow('Before write');
        expect(await f.files.driver.readContent(path, {encoding: 'utf-8'})).toBe(message('Original'));
        expect(await f.queue.pendingRefresh('/reddit', 20)).toHaveLength(1);
        await expect(f.queue.publishRefresh(path, operationId, replacement, async () => {
            await f.files.driver.writeContent(path, replacement);
            throw new Error('After write');
        })).rejects.toThrow('After write');
        const write = vi.fn();
        expect(await f.queue.publishRefresh(path, operationId, message('Source changed again'), write)).toBe('published');
        expect(write).not.toHaveBeenCalled();
        expect(await f.queue.pendingRefresh('/reddit', 20)).toEqual([]);
        expect(await f.files.driver.readContent(path, {encoding: 'utf-8'})).toBe(replacement);
    } finally {await f.mail.dispose(); await f.manager.dispose();}
});

it('resumes accepted archive deletion without a management Session after shutdown', async () => {
    const f = await fixture();
    const resumed = new MailLifecycle(f.files, new MailState(await f.manager.openFileSystem('/var/lib')));
    try {
        const page = await f.mail.queryMail(), operationId = randomUUID();
        const threadIds = page.threads.map(row => row.id);
        const input = {threadIds, revision: page.revision, operationId};
        const receipt = await f.mail.deleteThreads!(input);
        await stopMailArchiveCleanup(f.manager);
        expect(receipt).toEqual({succeeded: threadIds, failed: [], cleanupPending: true});
        expect(await f.files.driver.exists(path)).toBe(true);
        expect((await f.mail.queryMail()).threads).toEqual([]);
        expect(await f.mail.deleteThreads!(input)).toEqual(receipt);
        await expect(f.mail.deleteThreads!({...input, threadIds: ['other']})).rejects.toMatchObject({code: 'ECONFLICT'});
        const authorize = vi.fn(async () => {throw new Error('A management Session is required');});
        await resumed.maintain(authorize);
        await vi.waitFor(async () => expect(await f.files.driver.exists(path)).toBe(false));
        expect(authorize).not.toHaveBeenCalled();
        const write = vi.fn(async () => {});
        expect(await resumed.publish(path, write)).toBe('suppressed');
        expect(write).not.toHaveBeenCalled();
    } finally {await resumed.stopArchiveCleanup(); await stopMailArchiveCleanup(f.manager); await f.mail.dispose(); await f.manager.dispose();}
});

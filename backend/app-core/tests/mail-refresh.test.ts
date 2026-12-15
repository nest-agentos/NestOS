import {expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {randomUUID, sha256HexSync} from '@nestos/common';
import {mailView} from '../src/host/mail-view';
import {mailCollection} from '../src/mail/collection';
import {mailLifecycle, MailLifecycle, stopMailArchiveCleanup} from '../src/mail/lifecycle';
import {MailState} from '../src/mail/state';
import {acquireCollectionFiles} from '../src/digital-twin/collection-files';
import {readMailDigestInput} from '../src/superadmin/mail-archive';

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

it('replaces a mail immediately and prevents a stale download or queued refresh from overwriting it', async () => {
    const f = await fixture();
    const scan = acquireCollectionFiles(await f.manager.openFileSystem('/'), 'mail-replace',
        {target, destination: 'emails'}, async () => {}, undefined, f.queue);
    try {
        const operationId = randomUUID(), expected = sha256HexSync(message('Original'));
        await f.mail.requestMessageRefresh!({id: path, version: f.version, operationId});
        await expect(scan.vfs.publishFile!(path.slice(1), message('Direct update'), expected)).resolves.toBe('published');
        await expect(scan.vfs.publishFile!(path.slice(1), message('Direct update'), expected)).resolves.toBe('published');
        await expect(scan.vfs.publishFile!(path.slice(1), message('Stale update'), expected)).rejects.toMatchObject({code: 'ECONFLICT'});
        await expect(scan.vfs.publishMailRefresh!(path.slice(1), operationId, message('Queued update'))).resolves.toBe('obsolete');
        expect(await f.files.driver.readContent(path, {encoding: 'utf-8'})).toBe(message('Direct update'));
    } finally {await scan.release(); await f.mail.dispose(); await f.manager.dispose();}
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
        const restore = {replaceExisting: true, restoreOperationId: randomUUID()};
        const write = vi.fn(async () => {});
        await expect(resumed.publish(path, write, restore)).rejects.toMatchObject({code: 'ECONFLICT'});
        expect(write).not.toHaveBeenCalled();
        expect(await f.mail.deleteThreads!(input)).toEqual(receipt);
        await expect(f.mail.deleteThreads!({...input, threadIds: ['other']})).rejects.toMatchObject({code: 'ECONFLICT'});
        const authorize = vi.fn(async () => {throw new Error('A management Session is required');});
        await resumed.maintain(authorize);
        await vi.waitFor(async () => expect(await f.files.driver.exists(path)).toBe(false));
        expect(authorize).not.toHaveBeenCalled();
        expect(await resumed.publish(path, write)).toBe('suppressed');
        expect(write).not.toHaveBeenCalled();
        await expect(resumed.publish(path, async () => {throw new Error('Write failed');}, restore)).rejects.toThrow('Write failed');
        expect(await resumed.suppressed(path)).toBe(true);
    } finally {await resumed.stopArchiveCleanup(); await stopMailArchiveCleanup(f.manager); await f.mail.dispose(); await f.manager.dispose();}
});

it('exports a stable archive while management cleanup removes already hidden messages', async () => {
    const f = await fixture(), lifecycle = await mailLifecycle(f.manager);
    try {
        const ids = [path, '/reddit/two.email', '/reddit/three.email'];
        for (const id of [...ids.slice(1), '/reddit/keep.email']) await f.files.driver.createFile({
            parentPath: '/reddit', name: id.split('/').pop()!, content: 'Subject: ' + id.split('/').pop() + '\n\nFixture'});
        const confirmationId = randomUUID(), authorize = async () => {};
        const items = await Promise.all(ids.map(async (id, i) => ({path: id, confirmationId, sessionId: 'management', batch: true,
            operationId: randomUUID(), revision: i === 0 ? f.version : (await f.mail.readThread({id})).messages[0].archiveVersion!})));
        const observed = vi.fn(), stop = lifecycle.observe(observed);
        await lifecycle.admitBatch(items, confirmationId, authorize);
        const readChildren = f.files.driver.getChildren.bind(f.files.driver);
        let cleanWhileListing = true;
        const spy = vi.spyOn(f.files.driver, 'getChildren').mockImplementation(async (directory, options) => {
            const snapshot = await readChildren(directory, options);
            if (directory === '/reddit' && cleanWhileListing) {
                cleanWhileListing = false;
                for (const item of items) await lifecycle.remove(item, authorize);
            }
            return snapshot;
        });
        try {
            const material = await readMailDigestInput(f.manager, {}, new AbortController().signal);
            expect(material.items.map(row => row.subject)).toEqual(['keep.email']);
            expect(observed).toHaveBeenCalledTimes(1);
            for (const id of ids) expect(await f.files.driver.exists(id)).toBe(false);
        } finally {spy.mockRestore(); stop();}
    } finally {await f.mail.dispose(); await f.manager.dispose();}
});

it('keeps an archived download read across replacement, while a new reply returns it to the inbox', async () => {
    const f = await fixture();
    try {
        const query = {downloadIds: [path], followDownload: true};
        const thread = (await f.mail.queryMail()).threads[0]!;
        const threads = [{id: thread.id}];
        await f.mail.setThreadsRead!({threads, read: true});
        await f.mail.setThreadsArchived!({threads, archived: true});
        expect((await f.mail.queryMail(query)).downloadView).toBe('archived');
        await f.queue.publish(path, async () => {await f.files.driver.writeContent(path, message('Updated article'));},
            {replaceExisting: true, restoreOperationId: randomUUID()});
        await f.mail.refreshMail();
        expect(await f.mail.queryMail(query)).toMatchObject({downloadView: 'archived', threads: [{id: thread.id, archived: true, unread: false}]});
        await f.files.driver.createFile({parentPath: '/reddit', name: 'reply.email', content: message('New reply')});
        await f.mail.refreshMail();
        expect(await f.mail.queryMail(query)).toMatchObject({downloadView: 'inbox', threads: [{count: 2, archived: false, unread: true}]});
    } finally {await f.mail.dispose(); await f.manager.dispose();}
});

it('resolves a web redirect alias inside the authorized mail archive', async () => {
    const f = await fixture();
    const requested = 'a'.repeat(64), actual = 'b'.repeat(64), dir = '/web/example.org';
    try {
        await f.files.driver.createFile({parentPath: dir + '/.aliases', name: requested, recursive: true, content: actual});
        await f.files.driver.createFile({parentPath: dir, name: actual + '.email', content: 'Subject: Article\n\nBody'});
        await f.mail.refreshMail();
        const query = {downloadIds: [dir + '/' + requested + '.email'], followDownload: true};
        const result = await f.mail.queryMail(query);
        expect(result.threads[0]?.subject).toBe('Article');
        expect(result.downloadThreads).toEqual([result.threads[0]?.id]);
    } finally {await f.mail.dispose(); await f.manager.dispose();}
});

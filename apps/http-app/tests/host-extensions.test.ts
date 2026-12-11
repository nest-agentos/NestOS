import {randomUUID} from 'node:crypto';
import {access, lstat, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, test, vi} from 'vitest';
import {sha256} from '../../node-host/src/extensions/bundle';
import {HostExtensions, type ResourceControl} from '../../node-host/src/extensions/registry';
import {writePrivateJSON} from '../../node-host/src/storage/private-json';

const authorize = async () => true;
const deny = async () => false;
const id = 'fixture';
const input = Buffer.from(JSON.stringify({
    format: 1, id, title: 'Fixture', version: '1.0.0', capabilities: ['accounts.read', 'audit.write'],
    artifacts: [{id: 'asset', base64: 'YWJj'}],
    pages: [{id: 'settings', title: 'Settings', script: 'document.body.dataset.fixture = "ready"'}],
    entry: `module.exports.activate = async context => {
        const users = await context.users();
        return {
            async invoke({method, resource, body, ip}) {
                if (method === 'POST') {
                    const {requestId} = JSON.parse(body);
                    await context.audit.append(requestId, {ip, userId: users[0], projectId: 'demo',
                        operation: 'tools/list', stage: 'execution', result: 'success', code: 'OK', durationMs: 2, requestId});
                }
                return {status: 200, body: await context.audit.recent({})};
            },
            async dispose() {}
        };
    } `,
}));

async function scope(run: (host: HostExtensions, reopen: () => Promise<HostExtensions>) => Promise<void>, resources?: ResourceControl) {
    const root = await mkdtemp(join(tmpdir(), 'nestos-extension-test-'));
    const open = () => HostExtensions.open(root, {write: vi.fn(), close: async () => {}}, async () => ['admin'], resources);
    let host = await open();
    const reopen = async () => {await host.close(); host = await open(); return host;};
    try {await run(host, reopen);}
    finally {await host.close(); await rm(root, {recursive: true, force: true});}
}
async function approve(host: HostExtensions, managed = false, bytes = input) {
    await writePrivateJSON(join(host.storage.root, 'approved', id + '.json'), {sha256: sha256(bytes), managed});
}

test('loads the approved module in process, restores it without a browser, and stores audit events in a private SeqFile', async () => {
    await scope(async (host, reopen) => {
        await expect(host.install(randomUUID(), input, authorize)).resolves.toMatchObject({code:'EXTENSION_PACKAGE_NOT_APPROVED'});
        await approve(host);
        const operation = randomUUID();
        const receipt = await host.install(operation, input, authorize);
        expect(receipt).toMatchObject({result: 'succeeded', operationId: operation});
        expect(await host.install(operation, input, authorize)).toEqual(receipt);
        expect(await host.list()).toMatchObject([{state: 'disabled', ready: false, pages: []}]);
        await expect(host.page(id)).rejects.toMatchObject({code: 'EXTENSION_NOT_ENABLED'});
        expect(await host.control(randomUUID(), id, 'enable', authorize)).toMatchObject({result: 'succeeded'});
        expect(await host.install(randomUUID(), input, authorize)).toMatchObject({result: 'succeeded'});
        expect(await host.page(id)).toMatchObject({title: 'Fixture'});
        const requestId = randomUUID(), body = Buffer.from(JSON.stringify({requestId}));
        await expect(host.invoke(id, 'POST', '/', body, '127.0.0.1', deny)).rejects.toMatchObject({code: 'ADMIN_REQUIRED'});
        const reply = await host.invoke(id, 'POST', '/', body, '127.0.0.1', authorize);
        expect(reply.body).toMatchObject({water: 1, groups: [{ip:'127.0.0.1', recent: [{requestId, userId:'admin', operation:'tools/list'}]}]});
        expect((await lstat(join(host.storage.directory(id), 'audit', 'files', 'audit.seq'))).isFile()).toBe(true);
        const restarted = await reopen();
        await vi.waitFor(async () => expect(await restarted.list()).toMatchObject([{state:'enabled', ready:true}]));
        expect(await restarted.invoke(id, 'GET', '/', Buffer.alloc(0), '127.0.0.1', authorize)).toEqual(reply);
    });
});

test('imports another version only while disabled and preserves the SeqFile', async () => {
    await scope(async host => {
        await approve(host);
        await host.install(randomUUID(), input, authorize);
        await host.control(randomUUID(), id, 'enable', authorize);
        const requestId = randomUUID();
        const before = await host.invoke(id, 'POST', '/', Buffer.from(JSON.stringify({requestId})), '127.0.0.1', authorize);
        const upgrade = Buffer.from(JSON.stringify({...JSON.parse(input.toString()), version:'2.0.0'}));
        await approve(host, false, upgrade);
        expect(await host.install(randomUUID(), upgrade, authorize)).toMatchObject({code:'EXTENSION_DISABLE_BEFORE_UPDATE'});
        await host.control(randomUUID(), id, 'disable', authorize);
        expect(await host.install(randomUUID(), upgrade, authorize)).toMatchObject({result:'succeeded'});
        expect(await host.list()).toMatchObject([{version:'2.0.0', state:'disabled', ready:false}]);
        await host.control(randomUUID(), id, 'enable', authorize);
        expect(await host.invoke(id, 'GET', '/', Buffer.alloc(0), '127.0.0.1', authorize)).toEqual(before);
    });
});

test('revokes ingress, retries managed cleanup and removes extension data and code', async () => {
    const resources = vi.fn<ResourceControl>().mockResolvedValue(undefined);
    await scope(async host => {
        await approve(host, true);
        expect(await host.install(randomUUID(), input, authorize)).toMatchObject({result:'succeeded'});
        expect(resources.mock.calls).toEqual([[id, 'check']]);
        expect(await host.list()).toMatchObject([{state:'disabled', ready:false}]);
        resources.mockRejectedValueOnce(new Error('resources unavailable'));
        expect(await host.control(randomUUID(), id, 'enable', authorize)).toMatchObject({result:'failed'});
        expect(await host.list()).toMatchObject([{state:'disabled', ready:false}]);
        expect(await host.control(randomUUID(), id, 'enable', authorize)).toMatchObject({result:'succeeded'});
        expect(await host.control(randomUUID(), id, 'disable', authorize)).toMatchObject({result:'succeeded'});
        await expect(host.page(id)).rejects.toMatchObject({code:'EXTENSION_NOT_ENABLED'});
        expect(await host.control(randomUUID(), id, 'enable', authorize)).toMatchObject({result:'succeeded'});
        resources.mockRejectedValueOnce(new Error('temporary cleanup failure'));
        await expect(host.control(randomUUID(), id, 'remove', authorize)).resolves.toMatchObject({result:'failed'});
        expect(await host.list()).toMatchObject([{state:'removing', ready:false}]);
        await expect(host.page(id)).rejects.toMatchObject({code:'EXTENSION_NOT_ENABLED'});
        const operation = randomUUID();
        const removed = await host.control(operation, id, 'remove', authorize);
        expect(removed).toMatchObject({result:'succeeded'});
        expect(await host.control(operation, id, 'remove', authorize)).toEqual(removed);
        expect(resources.mock.calls).toEqual([[id, 'check'], [id, 'check'], [id, 'check'], [id, 'check'], [id, 'purge'], [id, 'purge']]);
        expect(await host.list()).toEqual([]);
        await expect(access(host.storage.directory(id))).rejects.toMatchObject({code:'ENOENT'});
        await expect(access(join(host.storage.root, 'approved', id + '.json'))).rejects.toMatchObject({code:'ENOENT'});
    }, resources);
});

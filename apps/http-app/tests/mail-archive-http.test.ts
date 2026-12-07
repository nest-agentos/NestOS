import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {expect, it, vi} from 'vitest';
import {workspaceRoot} from '@nestos/app-contracts';
import {appBusMailClient, createNestosAppBusClient, HttpViewClient} from '@nestos/app-transport/http';
import {createCertificates} from '@nestos/node-host/http';
import {createNodeRuntime} from '@nestos/node-host/runtime';
import {NodeSqliteSidecarDb} from '@nestos/node-host/storage';
import {openLocalFSBackend} from '@nestos/vfsdriver-local';
import {createSuperadminTools} from '../../../backend/app-core/src/superadmin';
import {mailLifecycle} from '../../../backend/app-core/src/mail/lifecycle';
import {SuperadminStore} from '../../../backend/app-core/src/superadmin/store';
import {RuntimeApi} from '../../node-host/src/http/runtime-api';
import {authenticatedFetch, close, secureServers} from './tls-fixture';

it('opens an archived message and confirms its deletion over authenticated HTTPS', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nestos-mail-https-'));
    try {await verifyArchive(directory);}
    finally {await rm(directory, {recursive: true, force: true});}
}, 30_000);

async function verifyArchive(directory: string) {
    const root = join(directory, 'data'), certs = join(directory, 'certs'), ui = join(directory, 'ui');
    await Promise.all([mkdir(ui), createCertificates(certs, ['127.0.0.1'])]);
    const backend = await openLocalFSBackend({rootDir: root, sidecarDir: join(directory, 'meta'), createDb: NodeSqliteSidecarDb.open});
    const runtime = await createNodeRuntime(backend, root, {startupMode: 'server', ownerKind: 'httpd'}, undefined, true);
    const api = new RuntimeApi(Promise.resolve(runtime));
    const server = await secureServers(backend, root, ui, certs, api), auth = await authenticatedFetch(certs);
    let http = 0;
    const fetcher: typeof fetch = (input, init) => {http++; return auth.fetcher(input, init);};
    const view = new HttpViewClient('mail-https-verify', server.origin + '/api/application', fetcher);
    const bus = createNestosAppBusClient({baseUrl: server.origin, fetcher});
    try {
        const archive = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
        for (let i = 0; i < 508; i++) await archive.driver.createFile({parentPath: '/source', name: i + '.email', recursive: true,
            content:  `Subject: ${i ? 'Fixture ' + i : 'Unique delete target'}\nDate: Fri, 04 Dec 2026 08:00:00 GMT\n\n## Fixture content`});
        const app = await view.start({deferEvents: true}), mail = appBusMailClient(bus);
        await measureRead(mail, () => http, 'cold');
        await measureRead(mail, () => http, 'warm');
        await verifyConfirm(runtime, app, mail, () => http);
        expect(await archive.driver.exists('/source/0.email')).toBe(false);
        await verifyArchiveBatch(backend, mail, archive, () => http);
    } finally {
        await Promise.allSettled([view.close(), bus.close()]);
        auth.close(); await close(server.server); await api.close(); await backend.close();
    }
}

async function verifyArchiveBatch(backend: Awaited<ReturnType<typeof openLocalFSBackend>>, mail: ReturnType<typeof appBusMailClient>,
    archive: Awaited<ReturnType<Awaited<ReturnType<typeof createNodeRuntime>>['vfs']['openFileSystem']>>, http: () => number) {
    const page = await mail.queryMail(), ids = page.threads.map(thread => thread.id), operationId = randomUUID();
    const target = (await mail.readThread({id: ids[0]!})).messages[0]!.id;
    const remove = backend.delete.bind(backend);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const pause = vi.spyOn(backend, 'delete').mockImplementation(async (path, options) => {
        if (path.endsWith('.email')) await gate;
        return remove(path, options);
    });
    const before = http(), started = performance.now();
    const input = {threadIds: ids, revision: page.revision, operationId};
    try {
        const receipt = await mail.deleteThreads!(input);
        expect(receipt).toEqual({succeeded: ids, failed: [], cleanupPending: true});
        expect((await mail.queryMail()).threads.some(thread => ids.includes(thread.id))).toBe(false);
        expect(http() - before).toBe(2);
        expect(performance.now() - started).toBeLessThan(5000);
        expect(await archive.driver.exists(target)).toBe(true);
        expect(await mail.deleteThreads!(input)).toEqual(receipt);
    } finally {release(); pause.mockRestore();}
    await vi.waitFor(async () => expect(await archive.driver.exists(target)).toBe(false));
}

async function measureRead(mail: ReturnType<typeof appBusMailClient>, http: () => number, temperature: string) {
    const before = http(), started = performance.now();
    const page = await mail.queryMail({search: 'Unique delete target'});
    const thread = await mail.readThread({id: page.threads[0].id});
    expect(thread.messages[0].bodyFormat).toBe('markdown');
    const elapsed = Math.round(performance.now() - started), requests = http() - before;
    expect(elapsed).toBeLessThan(5000);
    expect(requests).toBe(2);
    console.info(JSON.stringify({operation: 'mail.archive.https', temperature, messages: 508, durationMs: elapsed, logical: 2, http: requests}));
}

async function verifyConfirm(runtime: Awaited<ReturnType<typeof createNodeRuntime>>,
    app: Awaited<ReturnType<HttpViewClient['start']>>, mail: ReturnType<typeof appBusMailClient>, http: () => number) {
    const service = runtime.superadmin!, session = await service.createSessionDraft({title: 'Fixture'});
    const tools = createSuperadminTools(() => service);
    const invoke = async (id: string, args: Record<string, unknown>) => JSON.parse(await tools.find(tool => tool.meta.id === id)!
        .invoke(args, {sessionId: session.sessionId, abortSignal: new AbortController().signal} as never) as string);
    await verifyMailRepreview(runtime, app, session.sessionId, await invoke('superadmin_propose_batch_action',
        {action: 'mail.delete', mailMatch: {field: 'subject', term: 'Unique delete target'}}));
    const read = await invoke('superadmin_query_mail', {mode: 'messages', subjectPattern: '^Unique delete target$'});
    const count = await invoke('superadmin_query_mail', {mode: 'summary', subjectPattern: '^Unique delete target$'});
    expect(count).toMatchObject({status: 'ok', matchingMessages: 1, totalThreads: 1});
    expect(count).not.toHaveProperty('items');
    const targets = [read.items[0].ref];
    let cursor: string | undefined;
    while (targets.length < 50) {
        const page = await invoke('superadmin_query_mail', {mode: 'messages', subjectPattern: '^Fixture', cursor});
        targets.push(...page.items.slice(0, 50 - targets.length).map((item: {ref: unknown}) => item.ref));
        cursor = page.nextCursor;
        if (!cursor) break;
    }
    expect(targets).toHaveLength(50);
    const confirmation = await service.proposeToolBatchAction({action: 'mail.delete', targets, sessionId: session.sessionId});
    await verifyBackgroundCleanup(runtime, app, mail, http, session.sessionId, confirmation.requestId);
}

async function verifyMailRepreview(runtime: Awaited<ReturnType<typeof createNodeRuntime>>,
    app: Awaited<ReturnType<HttpViewClient['start']>>, sessionId: string, preview: {requestId: string}) {
    const port = app.backend.superadmin!, store = new SuperadminStore(await runtime.vfs.openFileSystem('/'));
    const expired = await store.updateConfirmation(preview.requestId, row => ({...row!, expiresAt: Date.now() - 1000}));
    const input = {requestId: expired.requestId, expectedDigest: expired.digest};
    await expect(port.repreviewMailDeletion!({...input, expectedDigest: 'wrong'})).rejects.toMatchObject({code: 'ECONFLICT'});
    const next = await port.repreviewMailDeletion!(input);
    expect(next).toMatchObject({status: 'pending', sessionId, params: {matchField: 'subject', matchTerm: 'Unique delete target'}});
    expect(next.items.map(item => item.target)).toEqual(expired.items.map(item => item.target));
    expect(next.operationId).not.toBe(expired.operationId);
    expect(next.expiresAt).toBeGreaterThan(Date.now());
    await port.rejectAction(next.requestId);
}

async function verifyBackgroundCleanup(runtime: Awaited<ReturnType<typeof createNodeRuntime>>,
    app: Awaited<ReturnType<HttpViewClient['start']>>, mail: ReturnType<typeof appBusMailClient>, http: () => number,
    sessionId: string, requestId: string) {
    const lifecycle = await mailLifecycle(runtime.vfs);
    const remove = lifecycle.remove.bind(lifecycle);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {release = resolve;});
    const paused = vi.spyOn(lifecycle, 'remove').mockImplementation(async (...args) => {await gate; await remove(...args);});
    const before = http(), started = performance.now();
    try {
        const [card] = await app.backend.superadmin!.listConfirmations({sessionId});
        expect(card.requestId).toBe(requestId);
        const request = {requestId, expectedDigest: card.digest};
        const acceptance = await app.backend.superadmin!.confirmAction({...request, background: true});
        expect(acceptance).toMatchObject({status: 'executing', operationId: card.operationId});
        const elapsed = Math.round(performance.now() - started), requests = http() - before;
        expect(elapsed).toBeLessThan(5000);
        expect(requests).toBe(2);
        console.info(JSON.stringify({operation: 'mail.confirm.https', temperature: 'warm', messages: 508,
            selected: 50, durationMs: elapsed, logical: 2, http: requests}));
        const archive = await runtime.vfs.openFileSystem(workspaceRoot('emails'));
        expect(await archive.driver.exists('/source/0.email')).toBe(true);
        expect((await mail.queryMail({summaryOnly: true})).messageCount).toBe(458);
        release();
        const receipt = await app.backend.superadmin!.confirmAction(request);
        expect(receipt).toMatchObject({status: 'succeeded', operationId: card.operationId});
        expect(receipt.items.filter(item => item.status === 'succeeded')).toHaveLength(50);
    } finally {release(); paused.mockRestore();}
}

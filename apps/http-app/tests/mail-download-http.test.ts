import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect, it, vi} from 'vitest';
import {appBusMailClient, createNestosAppBusClient, HttpViewClient} from '@nestos/app-transport/http';
import {createCertificates} from '@nestos/node-host/http';
import {createNodeRuntime} from '@nestos/node-host/runtime';
import {NodeSqliteSidecarDb} from '@nestos/node-host/storage';
import {openLocalFSBackend} from '@nestos/vfsdriver-local';
import {RuntimeApi} from '../../node-host/src/http/runtime-api';
import {authenticatedFetch, close, secureServers} from './tls-fixture';

const source = `import {createHash} from 'node:crypto';
export function createTools({buildTool, z}) {
    return [buildTool({name: 'fixture.mail-archive', version: '1', inputSchema: z.object({url: z.string().url(), revision: z.number(),
        mode: z.literal('links'), replaceExisting: z.literal(true)}),
        async description() {return 'Fixture mail capture';},
        async prompt() {return 'Fixture mail capture';},
        async call({url, revision}, {vfs}) {
            const path = 'reddit/capture.email';
            const before = await vfs.readFile(path).catch(error => {if (error.code !== 'ENOENT') throw error;});
            const digest = before === undefined ? null : createHash('sha256').update(before).digest('hex');
            const status = await vfs.publishFile(path, 'From: r/example\\nSubject: Captured link\\nContent-Type: text/markdown\\n\\n' + url + ' Revision ' + revision, digest);
            return {data: {collection: {version: 1, complete: true, processed: 1, batchCount: status === 'published' ? 1 : 0}}};
        },
        mapToolResultToToolResultBlockParam(data, id) {
            return {type: 'tool_result', tool_use_id: id, content: JSON.stringify(data)};
        }})];
}`;

it('collects a link once over authenticated HTTPS and reads the resulting inbox entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mail-download-https-'));
    try {await verifyDownload(directory);}
    finally {vi.unstubAllEnvs(); await rm(directory, {recursive: true, force: true});}
}, 30_000);

async function verifyDownload(directory: string) {
    const root = join(directory, 'data'), ui = join(directory, 'ui'), certs = join(directory, 'certs');
    const module = join(directory, 'collector.mjs');
    await Promise.all([mkdir(ui), createCertificates(certs, ['127.0.0.1']), writeFile(module, source)]);
    vi.stubEnv('NESTOS_TOOL_MODULES', JSON.stringify([module]));
    vi.stubEnv('NESTOS_TOOL_PACKAGE_DIRS', '[]');
    const backend = await openLocalFSBackend({rootDir: root, sidecarDir: join(directory, 'meta'), createDb: NodeSqliteSidecarDb.open});
    const runtime = await createNodeRuntime(backend, root, {startupMode: 'server', ownerKind: 'httpd'});
    const api = new RuntimeApi(Promise.resolve(runtime));
    const web = await secureServers(backend, root, ui, certs, api), auth = await authenticatedFetch(certs);
    let http = 0;
    const fetcher: typeof fetch = (input, init) => {http++; return auth.fetcher(input, init);};
    const view = new HttpViewClient('mail-download-test', web.origin + '/api/application', fetcher);
    const bus = createNestosAppBusClient({baseUrl: web.origin, fetcher});
    try {await verifyReceipt(view, appBusMailClient(bus), () => http);}
    finally {
        await Promise.allSettled([view.close(), bus.close()]);
        auth.close(); await close(web.server); await api.close(); await backend.close();
    }
}

async function verifyReceipt(view: HttpViewClient, mail: ReturnType<typeof appBusMailClient>, http: () => number) {
    const app = await view.start({deferEvents: true});
    const twin = app.services.digitalTwin!;
    const start = performance.now(), before = http();
    const target = (await twin.collectionTools()).find(tool => tool.target.id === 'fixture.mail-archive')!.target;
    const input = {operationId: 'download-via-https', name: 'Download mail',
        collection: {target, destination: 'emails' as const,
            values: {url: 'https://www.reddit.com/r/example/comments/test/', revision: 1, mode: 'links', replaceExisting: true}}};
    const runId = await twin.collectOnce!(input);
    await twin.waitScanRun(runId);
    const viewModel = await twin.readView!({page: 'runs', runId});
    expect(viewModel.scans.runs[0]?.data).toMatchObject({state: 'succeeded', collectionProgress: {batchCount: 1}});
    await mail.refreshMail();
    const query = {downloadIds: ['/reddit/capture.email'], followDownload: true};
    const first = await mail.queryMail(query);
    expect(first.downloadView).toBe('inbox');
    expect(first.threads).toMatchObject([{subject: 'Captured link', from: 'r/example', count: 1}]);
    const ms = Math.round(performance.now() - start);
    console.info(JSON.stringify({operation: 'mail.download.https', temperature: 'cold', dataSize: 1, durationMs: ms, logical: 6, http: http() - before}));
    expect(await twin.collectOnce!(input)).toBe(runId);
    const threads = [{id: first.threads[0]!.id}];
    await mail.setThreadsArchived!({threads, archived: true, operationId: 'archive-download'});
    const warm = performance.now(), baseline = http();
    expect((await mail.queryMail(query)).downloadView).toBe('archived');
    const update = await twin.collectOnce!({...input, operationId: 'replace-download-via-https',
        collection: {...input.collection, values: {...input.collection.values, revision: 2}}});
    await twin.waitScanRun(update);
    await mail.refreshMail();
    const result = await mail.queryMail(query);
    expect(result.downloadView).toBe('archived');
    console.info(JSON.stringify({operation: 'mail.download.https', temperature: 'warm', dataSize: 1,
        durationMs: Math.round(performance.now() - warm), logical: 5, http: http() - baseline}));
    expect(result.threads).toHaveLength(1);
    const thread = await mail.readThread({id: result.threads[0]!.id});
    expect(thread.messages[0]!.body).toContain('Revision 2');
    await mail.setThreadsArchived!({threads, archived: false, operationId: 'unarchive-download'});
    await verifyRedownload(twin, mail, input);
}

async function verifyRedownload(twin: NonNullable<Awaited<ReturnType<HttpViewClient['start']>>['services']['digitalTwin']>,
    mail: ReturnType<typeof appBusMailClient>, input: Parameters<NonNullable<typeof twin.collectOnce>>[0]) {
    const page = await mail.queryMail();
    const threadIds = page.threads.map(thread => thread.id);
    expect((await mail.deleteThreads!({threadIds, revision: page.revision, operationId: 'delete-before-redownload'})).succeeded).toEqual(threadIds);
    expect((await mail.queryMail()).threads).toEqual([]);
    const runId = await twin.collectOnce!({...input, operationId: 'restore-download-via-https',
        collection: {...input.collection, values: {...input.collection.values, revision: 3}}});
    await twin.waitScanRun(runId);
    const receipt = await twin.readView!({page: 'runs', runId});
    expect(receipt.scans.runs[0]?.data).toMatchObject({state: 'succeeded', collectionProgress: {batchCount: 1}});
    await mail.refreshMail();
    const restored = await mail.queryMail();
    expect(restored.threads).toHaveLength(1);
    expect((await mail.readThread({id: restored.threads[0]!.id})).messages[0]!.body).toContain('Revision 3');
}

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import {connect, constants, type ClientHttp2Session, type ClientHttp2Stream} from 'node:http2';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {RPC_VERSION} from '@nestos/app-transport/rpc';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCertificates, loadCertificates, startHost } from '@nestos/node-host/http';
import { APPBUS_KANBAN_DECISION_QUERY, APPBUS_PROJECT_FILES, NESTOS_APPBUS_CONTRACT, appBusProjectFiles, createNestosAppBusClient, HttpViewClient, overlayAppBusBackend, overlayAppBusKanban } from '@nestos/app-transport/http';
import type { KanbanDecisionQuery } from '@nestos/kanban/contracts';
import { folderBrowserPath } from '@nestos/app-contracts';
import { authenticatedFetch } from './tls-fixture';
import { SqliteOperationStore } from '../../../apps/node-host/src/storage/appbus-operations';

let temp: string;
let host: Awaited<ReturnType<typeof startHost>>;
let clientAuth: Awaited<ReturnType<typeof authenticatedFetch>>;

beforeAll(async () => {
  temp = await mkdtemp(path.join(tmpdir(), 'nestos-appbus-mtls-'));
  const certs = path.join(temp, 'certs');
  const ui = path.join(temp, 'ui');
  await createCertificates(certs, ['127.0.0.1']);
  await mkdir(ui);
  await writeFile(path.join(ui, 'index.html'), '<title>AppBus mTLS</title>');
  clientAuth = await authenticatedFetch(certs);
  host = await startFixture();
}, 30000);

async function startFixture() {
  return startHost({
    authMode: 'single-user-dev',
    root: path.join(temp, 'server'),
    sidecar: path.join(temp, 'meta.sqlite'),
    authDir: path.join(temp, 'auth'),
    staticDir: path.join(temp, 'ui'),
    auditFile: path.join(temp, 'audit.jsonl'),
    certificates: await loadCertificates(path.join(temp, 'certs')),
    port: 0,
    host: '127.0.0.1',
    backlog: 32,
  });
}

afterAll(async () => {
  clientAuth?.close();
  await host?.close();
  await rm(temp, { recursive: true, force: true });
});

const origin = () => `https://127.0.0.1:${(host.server.address() as { port: number }).port}`;

async function h2Request(session: ClientHttp2Session, endpoint: string, input?: object, requestOrigin?: string, operationId?: string) {
  const stream = session.request({':path': endpoint, ':method': input ? 'POST' : 'GET',
    ...(input && {'content-type': 'application/json'}), ...(requestOrigin && {origin: requestOrigin}),
    ...(operationId && {'idempotency-key': operationId, 'x-appbus-version': String(NESTOS_APPBUS_CONTRACT.protocolVersion)})});
  const reply = once(stream, 'response');
  stream.end(input && JSON.stringify(input));
  const [headers] = await reply;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return {status: headers[':status'], body: JSON.parse(Buffer.concat(chunks).toString())};
}

async function openH2Events(session: ClientHttp2Session, endpoint: string, streams: ClientHttp2Stream[]) {
  const stream = session.request({':path': endpoint});
  streams.push(stream);
  const reply = once(stream, 'response');
  stream.resume();
  const [headers] = await reply;
  expect(headers[':status']).toBe(200);
  expect(headers['content-type']).toBe('text/event-stream');
  expect(headers.connection).toBeUndefined();
  return stream;
}

it('multiplexes both authorized event streams and a same-origin write over HTTP/2', async () => {
  const [ca, cert, key] = await Promise.all(['ca.crt', 'client.crt', 'client.key'].map(name => readFile(path.join(temp, 'certs', name))));
  const session = connect(origin(), {ca, cert, key});
  const streams: ClientHttp2Stream[] = [];
  try {
    await once(session, 'connect');
    expect(session.alpnProtocol).toBe('h2');
    expect(await h2Request(session, '/api/identity')).toEqual({status: 200, body: {userId: 'admin'}});
    const view = {clientId: 'http2-multiplex', version: RPC_VERSION};
    expect((await h2Request(session, '/api/application', {...view, kind: 'bootstrap'}, origin())).status).toBe(200);
    const [bus, rpc] = await Promise.all([
      openH2Events(session, '/api/v1/bus/events?scopes=application', streams),
      openH2Events(session, '/api/application/events?clientId=' + view.clientId, streams),
    ]);
    const data = {documents: {'h2-fixture': {saved: true}}};
    expect((await h2Request(session, '/api/application', {...view, kind: 'close'}, 'https://other.invalid')).status).toBe(403);
    expect((await h2Request(session, '/api/health')).body.ready).toBe(true);
    expect(await h2Request(session, '/api/v1/bus/command/uiDocuments.write', data, origin(), 'h2-save'))
      .toMatchObject({status: 200, body: {status: 'succeeded'}});
    expect(bus.closed || rpc.closed).toBe(false);
    const closed = once(bus, 'close');
    bus.close(constants.NGHTTP2_CANCEL);
    await closed;
    expect((await h2Request(session, '/api/identity')).status).toBe(200);
    expect(rpc.closed).toBe(false);
    await vi.waitFor(async () => {
      const rows = (await readFile(path.join(temp, 'audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const requests = rows.filter(row => row.httpVersion === '2.0' && row.event === 'request.received' && row.route.startsWith('/api/application'));
      expect(requests.length).toBeGreaterThan(1);
      expect(requests[0].connectionId).toBeTruthy();
      expect(new Set(requests.map(row => row.connectionId)).size).toBe(1);
    });
  } finally {
    for (const stream of streams) stream.close(constants.NGHTTP2_CANCEL);
    session.destroy();
  }
}, 15000);

it('rejects an HTTP/2 request without a client certificate', async () => {
  const ca = await readFile(path.join(temp, 'certs', 'ca.crt'));
  const session = connect(origin(), {ca});
  session.on('error', () => {});
  try {await expect(h2Request(session, '/api/identity')).rejects.toThrow();}
  finally {session.destroy();}
});

describe('AppBus mTLS protection and stateless API migration', () => {
  it('keeps acknowledged receipts and refuses replay of interrupted operations after restart', async () => {
    const original = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    const operationId = 'receipt-restart', next = {documents: {'appbus-restart': {saved: true}}};
    expect(await original.command('uiDocuments.write', next, {operationId})).toMatchObject({status: 'succeeded'});
    expect(await original.capabilities()).toMatchObject({durableIdempotency: true});
    await original.close();
    await host.close();
    const interrupted = {userId: 'admin', operationId: 'interrupted-write', operationType: 'kanban.execute', requestHash: 'digest', resourceScope: 'kanban'};
    const storage = await SqliteOperationStore.open(path.join(temp, 'auth'));
    try {
      await storage.createOrGet(interrupted);
      await storage.update('admin', interrupted.operationId, {status: 'running'});
      expect(await storage.get('another-user', operationId)).toBeNull();
    } finally {storage.close();}
    host = await startFixture();
    const restarted = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    try {
      expect(await restarted.getOperation(operationId)).toMatchObject({operationId, status: 'succeeded'});
      expect(await restarted.getOperation(interrupted.operationId)).toMatchObject({status: 'unknown'});
      expect(await restarted.command('uiDocuments.write', next, {operationId})).toMatchObject({status: 'succeeded'});
      await expect(restarted.command('uiDocuments.write', {documents: {}}, {operationId})).rejects.toMatchObject({code: 'IDEMPOTENCY_MISMATCH'});
    } finally {await restarted.close();}
  }, 30000);
  it('reads authorized page data directly without preparing a View', async () => {
    const setup = new HttpViewClient('page-fixture', origin() + '/api/application', clientAuth.fetcher);
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    try {
      const {services} = await setup.start();
      const kanban = overlayAppBusKanban(services.kanban!, bus);
      const board = await kanban.create({id: 'page-fixture', title: 'Page fixture', scope: {kind: 'system'},
        members: [{kind: 'human', id: 'admin', responsibility: 'Manage', roles: ['worker', 'reviewer', 'coordinator']}]});
      await kanban.execute(board.id, {operationId: 'page-seed', expectedRevision: board.revision,
        command: {type: 'create-item', item: {id: 'guide', title: 'Guide', responsibility: 'Guide', acceptance: 'Verified'}}});
    } finally {await Promise.all([setup.close(), bus.close()]);}
    const read = {documents: ['theme', 'locale'], eventBaseline: true,
      task: {boardId: 'page-fixture', itemId: 'guide', includeSidebar: false}};
    const url = (page: string, request: unknown) => origin() + '/api/v1/bus/pages/' + page +
      '?' + new URLSearchParams({read: JSON.stringify(request)});
    const required = await clientAuth.fetcher(url('assistant', {modules: {assistant: 'required'}}));
    expect(await required.json()).toMatchObject({modules: {assistant: {value: {level: 'required', data: {unread: expect.any(Number)}}}}});
    const full = await clientAuth.fetcher(url('assistant', {modules: {assistant: 'full'}}));
    expect(await full.json()).toMatchObject({modules: {assistant: {value: {level: 'full', data: {
      overview: {events: expect.any(Array)}, notifications: {items: expect.any(Array)},
    }}}}});
    const task = await clientAuth.fetcher(url('kanban', read));
    expect(task.status).toBe(200);
    expect(task.headers.get('cache-control')).toBe('no-store');
    expect(task.headers.get('x-nestos-authenticated-user')).toBe('admin');
    const value = await task.json();
    expect(value).toMatchObject({request: read, documents: {value: {}},
      eventBaseline: {value: {sequence: expect.any(Number)}}, unreadNotifications: {value: expect.any(Number)},
      task: {value: {sidebarIncluded: false, detail: {item: {id: 'guide'}}}}});
    expect(value).not.toHaveProperty('decision');
    expect(value).not.toHaveProperty('inbox');
    expect(value).not.toHaveProperty('services');
    const mailbox = await clientAuth.fetcher(url('emails', {inbox: true}));
    expect(await mailbox.json()).toMatchObject({inbox: {value: {page: 1, threads: []}}});
    expect((await clientAuth.fetcher(url('notes', read))).status).toBe(400);
  });

  it('reads a decision on startup and applies later filters through the AppBus resource without a legacy RPC', async () => {
    const view = new HttpViewClient('decision-fixture', origin() + '/api/application', clientAuth.fetcher);
    const requests: string[] = [];
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: (input, init) => {
      requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return clientAuth.fetcher(input, init);
    }});
    try {
      const {services} = await view.start();
      const legacy = services.kanban!;
      expect(legacy.decisionSnapshot).toBeUndefined();
      const board = await legacy.create({id: 'decision-fixture', title: 'Decision fixture', scope: {kind: 'system'},
        members: [{kind: 'human', id: 'admin', responsibility: 'Manage', roles: ['coordinator']}]});
      const kanban = overlayAppBusKanban(legacy, bus);
      const decision = {id: 'fixture-decision', kind: 'decision' as const, title: 'Select the storage plan', content: 'Context',
        rationale: 'Reason', itemIds: [], sources: []};
      await kanban.execute(board.id, {operationId: 'decision-fixture-append', expectedRevision: board.revision,
        command: {type: 'append-record', record: decision}});
      requests.length = 0;
      const query: KanbanDecisionQuery = {sections: ['page'], search: 'storage'};
      const initial = await bus.request('pages.open', {page: 'kanban', read: {decision: {boardId: board.id, query}}});
      expect(initial.decision?.value?.page?.items.map(item => item.id)).toEqual([decision.id]);
      const refreshed = await kanban.decisionSnapshot!(board.id, query);
      expect(refreshed.page?.items).toEqual(initial.decision?.value?.page?.items);
      expect((await kanban.decisionSnapshot!(board.id, {...query, search: 'no match'})).page?.items).toEqual([]);
      await expect(kanban.decisionSnapshot!(board.id, {...query, limit: 51})).rejects.toMatchObject({code: 'INVALID_DECISION_LIMIT'});
      expect(requests).toEqual(['GET /api/v1/bus/pages/kanban', ...Array(3).fill('POST ' + APPBUS_KANBAN_DECISION_QUERY)]);
    } finally {await Promise.allSettled([bus.close(), view.close()]);}
  });

  it('enforces mTLS, rejects forged x-nestos-user header and cross-origin requests on /api/v1/bus/*', async () => {
    // 1. Forged x-nestos-user mismatch must be rejected with 403.
    const forged = await clientAuth.fetcher(`${origin()}/api/v1/bus/capabilities`, {
      method: 'GET',
      headers: { 'x-nestos-user': 'spoofed-user' },
    });
    expect(forged.status).toBe(403);

    // 2. Cross-origin request must be rejected with 403.
    const crossOrigin = await clientAuth.fetcher(`${origin()}/api/v1/bus/capabilities`, {
      method: 'GET',
      headers: { origin: 'https://evil.example', 'x-nestos-user': 'admin' },
    });
    expect(crossOrigin.status).toBe(403);

    // 3. Cross-site sec-fetch-site must be rejected with 403.
    const crossSite = await clientAuth.fetcher(`${origin()}/api/v1/bus/capabilities`, {
      method: 'GET',
      headers: { 'sec-fetch-site': 'cross-site', 'x-nestos-user': 'admin' },
    });
    expect(crossSite.status).toBe(403);
  });

  it('reads and marks mail through REST after removing the legacy Mail capability', async () => {
    const setup = new HttpViewClient('mail-rest-fixture', origin() + '/api/application', clientAuth.fetcher);
    try {
      const {services, backend} = await setup.start();
      expect(backend.mailView).toBeUndefined();
      const files = await services.vfs.openFileSystem('/home/admin/emails');
      const parentPath = '/fixture/inbox';
      await files.driver.createFile({parentPath, name: '.mail-source.json', recursive: true, content: JSON.stringify({
        format: 'nestos.mail-source', version: 1, name: 'Inbox',
        provider: {id: 'fixture', name: 'Fixture'}, account: {id: 'inbox', name: 'inbox@example.test'},
      })});
      await files.driver.createFile({parentPath, name: 'test.email', content: 'From: sender@example.test\nTo: inbox@example.test\nSubject: REST mail\n\nOnly the thread exposes this body'});
    } finally {await setup.close();}
    const calls: string[] = [];
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: (input, init) => {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return clientAuth.fetcher(input, init);
    }});
    try {
      const backend = overlayAppBusBackend({} as Parameters<typeof overlayAppBusBackend>[0], bus);
      const mail = await backend.mailView();
      const page = await mail.queryMail();
      const thread = page.threads.find(row => row.subject === 'REST mail')!;
      expect(thread.unread).toBe(true);
      expect(JSON.stringify(page)).not.toContain('Only the thread exposes');
      const preview = await bus.request('pages.open', {page: 'emails', read: {inbox: true, inboxPreview: true}});
      expect(preview.inbox?.value?.threads[0].id).toBe(thread.id);
      expect(preview.inboxThread?.value?.id).toBe(thread.id);
      expect((await bus.request('pages.open', {page: 'emails', read: {inbox: true}})).inboxThread).toBeUndefined();
      const mobileThread = await bus.request('pages.open', {page: 'emails', read: {inboxThreadId: thread.id}});
      expect(mobileThread.inbox).toBeUndefined();
      expect(mobileThread.inboxThread?.value?.id).toBe(thread.id);
      const detail = await mail.readThread({id: thread.id});
      expect(detail.messages[0].body).toContain('Only the thread exposes');
      await mail.confirmThreadRead({id: thread.id, readSnapshot: detail.readSnapshot});
      expect((await mail.queryMail()).threads.find(row => row.id === thread.id)?.unread).toBe(false);
      expect(calls.filter(call => call.startsWith('GET /api/v1/bus/mail') || call.startsWith('PUT /api/v1/bus/mail')))
        .toEqual(['GET /api/v1/bus/mail','GET /api/v1/bus/mail/threads','PUT /api/v1/bus/mail/read-status','GET /api/v1/bus/mail']);
    } finally {await bus.close();}
  });

  it('queues a Reddit message update over authenticated REST with stable retry identity', async () => {
    const setup = new HttpViewClient('mail-refresh-fixture', origin() + '/api/application', clientAuth.fetcher);
    const parentPath = '/fixture-refresh/reddit', id = parentPath + '/abc.email';
    try {
      const {services} = await setup.start();
      const files = await services.vfs.openFileSystem('/home/admin/emails');
      await files.driver.createFile({parentPath, name: '.mail-source.json', recursive: true, content: JSON.stringify({
        format: 'nestos.mail-source', version: 1, provider: {id: 'reddit', name: 'Reddit'}, account: {id: 'public', name: 'Reddit'},
      })});
      await files.driver.createFile({parentPath, name: 'abc.email', content: 'Subject: Refresh fixture\n\nOriginal body'});
    } finally {await setup.close();}
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    try {
      const mail = await overlayAppBusBackend({} as Parameters<typeof overlayAppBusBackend>[0], bus).mailView();
      const message = (await mail.readThread({id})).messages[0];
      expect(message.refreshPending).toBe(false);
      const request = {id, version: message.archiveVersion!, operationId: randomUUID()};
      await mail.requestMessageRefresh!(request);
      await mail.requestMessageRefresh!(request);
      expect((await mail.readThread({id})).messages[0]).toMatchObject({refreshPending: true, body: 'Original body'});
    } finally {await bus.close();}
  });

  it('executes stateless AppBus queries, idempotent commands, conflict checks, and operation lookups without View/clientId', async () => {
    const pinnedFetcher: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('x-nestos-user', 'admin');
      return clientAuth.fetcher(input, { ...init, headers });
    };

    const bus = createNestosAppBusClient({
      baseUrl: origin(),
      fetcher: pinnedFetcher,
    });

    try {
      const caps = await bus.capabilities();
      expect(caps.protocolVersion).toBe(1);
      expect(caps.features.eventBatch).toBe(true);

      // Stateless query works with zero View bootstrap / clientId.
      const presets = await bus.request('studyPromptPresets.list', {});
      expect(Array.isArray(presets)).toBe(true);

      // Idempotent command + operation lookup.
      const op1 = await bus.command(
        'uiDocuments.write',
        { documents: { 'appbus-test': { theme: 'dark' } } },
        { operationId: 'op-ui-doc-1' },
      );
      expect(op1.status).toBe('succeeded');

      // Re-reading via stateless AppBus query confirms persisted state.
      const docs = await bus.request('uiDocuments.read', { names: ['appbus-test'] });
      expect(docs['appbus-test']).toEqual({ theme: 'dark' });

      // Query operation receipt via GET /api/v1/operations/:id.
      const lookedUp = await bus.getOperation('op-ui-doc-1');
      expect(lookedUp.status).toBe('succeeded');

      // Same operationId with different payload must fail with 409 IDEMPOTENCY_MISMATCH.
      await expect(
        bus.command(
          'uiDocuments.write',
          { documents: { 'appbus-test': { theme: 'light' } } },
          { operationId: 'op-ui-doc-1' },
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH' });

    } finally {
      await bus.close();
    }
  });

  it('shares committed Kanban changes between independent clients and rejects a stale write', async () => {
    const seed = new HttpViewClient('kanban-seed', origin() + '/api/application', clientAuth.fetcher);
    const other = await authenticatedFetch(path.join(temp, 'certs'));
    const a = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    const b = createNestosAppBusClient({baseUrl: origin(), fetcher: other.fetcher});
    const urls: string[] = [];
    const trace = createNestosAppBusClient({baseUrl: origin(), fetcher: (input, init) => {
      urls.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      return clientAuth.fetcher(input, init);
    }});
    try {
      const {services} = await seed.start();
      const kanban = services.kanban!;
      const board = await kanban.create({id: 'appbus-weak-network', title: 'Weak network', scope: {kind: 'system'},
        members: [{kind: 'human', id: 'admin', responsibility: 'Manage', roles: ['worker', 'coordinator', 'reviewer']}]});
      const baseline = await b.request('applicationEvents.baseline', {});
      let hints = 0;
      const subscription = b.subscribe('application.changed', () => {hints++;}, {scopes: ['application']});
      await vi.waitFor(() => expect(b.getEventConnectionState()).toBe('Live'));
      const command = {type: 'create-item' as const, item: {id: 'card', title: 'Card A', responsibility: 'Work', acceptance: 'Verified'}};
      const first = {boardId: board.id, request: {operationId: 'client-a', expectedRevision: board.revision, command}};
      const saved = await trace.command('kanban.execute', first, {operationId: first.request.operationId});
      expect(saved).toMatchObject({status: 'succeeded'});
      expect(await a.command('kanban.execute', first, {operationId: first.request.operationId})).toMatchObject({status: 'succeeded'});
      await vi.waitFor(() => expect(hints).toBeGreaterThan(0));
      await expect(b.command('kanban.execute', {boardId: board.id, request: {
        operationId: 'client-b', expectedRevision: board.revision, command: {...command, item: {...command.item, title: 'Card B'}},
      }}, {operationId: 'client-b'})).rejects.toMatchObject({code: 'CONFLICT', details: {domainCode: 'REVISION_CONFLICT'}});
      expect(await trace.request('kanban.taskSnapshot', {boardId: board.id, itemId: 'card', options: {includeSidebar: false}}))
        .toMatchObject({detail: {item: {id: 'card', title: 'Card A'}}, sidebarIncluded: false});
      expect(urls).toEqual(['POST /api/v1/bus/kanban/operations', 'GET /api/v1/bus/kanban/appbus-weak-network/tasks/card']);
      const page = await b.request('applicationEvents.read', {after: baseline, limit: 100});
      expect(page.events.some(event => event.value.type === 'kanban.create-item' && event.value.operationId === 'client-a')).toBe(true);
      subscription.close();
      const before = hints;
      expect(kanban.execute).toBeUndefined();
      await overlayAppBusKanban(kanban, a).execute(board.id, {operationId: 'after-unsubscribe', expectedRevision: saved.result!.revision,
        command: {...command, item: {...command.item, id: 'next-card'}}});
      const later = await a.request('applicationEvents.read', {after: page.cursor});
      expect(later.events.some(event => event.value.operationId === 'after-unsubscribe')).toBe(true);
      expect(hints).toBe(before);
      const revision = (await kanban.read(board.id)).revision;
      const simultaneous = await Promise.allSettled([a, b].map((bus, index) => {
        const operationId = `simultaneous-${index}`;
        return bus.command('kanban.execute', {boardId: board.id, request: {operationId, expectedRevision: revision,
          command: {...command, item: {...command.item, id: operationId}}}}, {operationId});
      }));
      expect(simultaneous.filter(row => row.status === 'fulfilled')).toMatchObject([{value: {status: 'succeeded'}}]);
      expect(simultaneous.filter(row => row.status === 'rejected'))
        .toMatchObject([{reason: {code: 'CONFLICT', details: {domainCode: 'REVISION_CONFLICT'}}}]);
    } finally {await Promise.allSettled([a.close(), b.close(), trace.close(), seed.close()]); other.close();}
  });

  it('reads and saves real project files with REST, revision checks and durable receipts', async () => {
    const {route, root, projectId} = await seedProjectFiles();
    const calls: string[] = [];
    let dropWriteReply = false, droppedReplies = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push(`${init?.method} ${url.pathname}`);
      const response = await clientAuth.fetcher(input, init);
      if (dropWriteReply && init?.method === 'PUT' && url.pathname === APPBUS_PROJECT_FILES) {
        droppedReplies++;
        await response.body?.cancel();
        throw new TypeError('fetch failed');
      }
      return response;
    };
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher});
    const other = await authenticatedFetch(path.join(temp, 'certs'));
    const second = createNestosAppBusClient({baseUrl: origin(), fetcher: other.fetcher});
    const files = appBusProjectFiles(bus), secondFiles = appBusProjectFiles(second);
    try {
      const initial = await files.read(route);
      expect(initial).toMatchObject({path: route, kind: 'text', content: 'original', readonly: false, revision: expect.any(String),
        node: {metadata: {title: 'Original title'}, size: 8}});
      expect(initial.node.metadata).toEqual({title: 'Original title'});
      expect(calls).toEqual(['GET ' + APPBUS_PROJECT_FILES]);
      await expect(files.write(route, 'unconditional save', undefined, 'project-file-unconditional'))
        .rejects.toMatchObject({code: 'ECONFLICT', outcome: 'failed'});
      const same = await secondFiles.read(route);
      expect(same.revision).toBe(initial.revision);
      const baseline = await second.request('applicationEvents.baseline', {});
      const hint = vi.fn();
      const subscription = second.subscribe('application.changed', hint, {scopes: ['application']});
      await vi.waitFor(() => expect(second.getEventConnectionState()).toBe('Live'));
      const changes = await Promise.allSettled([
        files.write(route, 'first save', initial.revision, 'project-file-a'),
        secondFiles.write(route, 'second save', same.revision, 'project-file-b'),
      ]);
      const winner = changes.findIndex(result => result.status === 'fulfilled');
      expect(winner).toBeGreaterThanOrEqual(0);
      expect(changes[1 - winner]).toMatchObject({status: 'rejected', reason: {code: 'ECONFLICT', outcome: 'failed'}});
      const saved = await files.read(route);
      const token = winner === 0 ? 'project-file-a' : 'project-file-b';
      const body = winner === 0 ? 'first save' : 'second save';
      const stale = winner === 0 ? {token: 'project-file-b', body: 'second save'} : {token: 'project-file-a', body: 'first save'};
      expect(saved).toMatchObject({content: body, revision: expect.any(String)});
      expect(saved.revision).not.toBe(initial.revision);
      expect(await files.write(route, body, initial.revision, token)).toMatchObject({revision: saved.revision});
      await expect(secondFiles.write(route, stale.body, initial.revision, stale.token))
        .rejects.toMatchObject({code: 'ECONFLICT', outcome: 'failed', operationId: stale.token});
      await vi.waitFor(() => expect(hint).toHaveBeenCalled());
      const eventPage = await second.request('applicationEvents.read', {after: baseline});
      expect(eventPage.events.filter(event => event.value.type === 'project.file.changed').map(event => event.value))
        .toEqual([{type: 'project.file.changed', resourceId: route, operationId: token, projectFile: {projectId, action: 'updated'}}]);

      dropWriteReply = true;
      expect(await files.write(route, 'reply dropped', saved.revision, 'project-file-drop')).toHaveProperty('revision');
      expect(droppedReplies).toBe(1);
      expect(await secondFiles.read(route)).toMatchObject({content: 'reply dropped'});
      subscription.close();
      await expect(files.read(root + '/../outside')).rejects.toMatchObject({code: 'EINVAL'});
      expect(calls.every(call => call.startsWith('GET /api/v1/') || call.startsWith('PUT /api/v1/'))).toBe(true);
    } finally {await Promise.allSettled([bus.close(), second.close()]); other.close();}
  }, 15000);

  it('opens legacy project text and preserves its encoding on revision-checked saves', async () => {
    const {root} = await seedProjectFiles('appbus-project-encoding');
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    const files = appBusProjectFiles(bus);
    const gbk = root + '/legacy.txt';
    try {
      const original = await files.read(gbk);
      expect(original).toMatchObject({kind: 'text', encoding: 'gbk', content: '宝鉴'});
      if (original.kind !== 'text') throw new Error('Expected editable GBK text');
      await expect(files.write(gbk, '宝鉴😀', original.revision, 'encoding-rejected', original.encoding))
        .rejects.toMatchObject({code: 'FILE_TEXT_UNREPRESENTABLE', outcome: 'failed'});
      expect(new Uint8Array(await files.readBytes(gbk))).toEqual(Uint8Array.of(0xb1, 0xa6, 0xbc, 0xf8));
      await files.write(gbk, '宝鉴!', original.revision, 'encoding-preserved', original.encoding);
      expect(new Uint8Array(await files.readBytes(gbk))).toEqual(Uint8Array.of(0xb1, 0xa6, 0xbc, 0xf8, 0x21));

      const utf16 = root + '/unicode.txt';
      const unicode = await files.read(utf16);
      expect(unicode).toMatchObject({kind: 'text', encoding: 'utf-16be', content: '宝鉴'});
      if (unicode.kind !== 'text') throw new Error('Expected editable UTF-16 text');
      await files.write(utf16, '宝!', unicode.revision, 'encoding-utf16', unicode.encoding);
      expect(new Uint8Array(await files.readBytes(utf16))).toEqual(Uint8Array.of(0xfe, 0xff, 0x5b, 0x9d, 0x00, 0x21));
      expect(await files.read(root + '/gb18030.txt')).toMatchObject({kind: 'text', encoding: 'gb18030', content: '😀'});
      expect(await files.read(root + '/unrecognized.txt')).toMatchObject({kind: 'binary'});
    } finally {await bus.close();}
  }, 15000);

  it('stores one reading line per project file without changing the file revision', async () => {
    const {route, root} = await seedProjectFiles('appbus-reading-position');
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    const reader = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    const files = appBusProjectFiles(bus), other = appBusProjectFiles(reader);
    const read = (path: string) => other.read(path, undefined, {includeReadingPosition: true});
    try {
      const original = await read(route);
      expect(original).toMatchObject({kind: 'text', readingLine: null});
      await files.saveReadingPosition!(route, 40, 'reading-line-40');
      await files.saveReadingPosition!(route, 99, 'reading-line-99');
      await files.saveReadingPosition!(route, 40, 'reading-line-40');
      await expect(files.saveReadingPosition!(route, 0, 'reading-line-invalid')).rejects.toMatchObject({code: 'EINVAL'});
      expect(await read(route)).toMatchObject({content: 'original', revision: original.revision, readingLine: 99});
      expect(await files.read(route)).not.toHaveProperty('readingLine');
      expect(await read(root + '/binary')).not.toHaveProperty('readingLine');
      await expect(files.saveReadingPosition!(root + '/missing.txt', 2, 'reading-line-missing')).rejects.toMatchObject({code: 'ENOENT'});
    } finally {await Promise.allSettled([bus.close(), reader.close()]);}
  }, 15000);

  it('loads directory metadata and binary resources, and operates on document attachments without a View', async () => {
    const {route, root} = await seedProjectFiles('appbus-project-assets');
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
    const files = appBusProjectFiles(bus);
    try {
      expect(await files.read(root + '/folder')).not.toHaveProperty('entries');
      expect(await files.read(root + '/folder', undefined, {includeEntries: true})).toMatchObject({kind: 'directory', entries: []});
      expect(await files.read(root + '/binary')).toMatchObject({kind: 'binary'});
      expect(new Uint8Array(await files.readBytes(root + '/binary', {offset: 1, length: 3}))).toEqual(Uint8Array.of(2));
      const raw = await clientAuth.fetcher(origin() + APPBUS_PROJECT_FILES + '/bytes?' + new URLSearchParams({path: root + '/binary'}));
      expect(raw.headers.get('content-type')).toBe('application/octet-stream');
      expect(new Uint8Array(await raw.arrayBuffer())).toEqual(Uint8Array.of(255, 2));
      const image = await files.readImage(route, './picture.png?ignored=yes');
      expect(image.mimeType).toBe('image/png');
      expect(new Uint8Array(image.data)).toEqual(Uint8Array.of(3, 4));
      await expect(files.readImage(route, '../outside.png')).rejects.toMatchObject({code: 'EACCES'});
      await expect(files.readAsset(route, '../binary')).rejects.toMatchObject({code: 'EINVAL'});

      expect(await files.listAssets(route)).toEqual([]);
      const operationId = 'asset-binary-compatibility';
      expect(await files.writeAsset(route, 'picture.png', Uint8Array.of(5, 6).buffer, operationId)).toEqual({name: 'picture.png'});
      const legacy = {path: route, name: 'picture.png', data: 'BQY='};
      expect(await bus.execute('projectFiles.writeAsset', legacy, {operationId})).toEqual({name: 'picture.png'});
      await expect(files.writeAsset(route, 'picture.png', Uint8Array.of(7).buffer, operationId))
        .rejects.toMatchObject({code: 'IDEMPOTENCY_MISMATCH'});
      const batch = await bus.batch([{key: 'notifications.summary', input: {}}, {key: 'applicationEvents.baseline', input: {}}]);
      expect(batch.map(item => item.status)).toEqual(['fulfilled','fulfilled']);
      expect(await files.listAssets(route)).toMatchObject([{name: 'picture.png', size: 2}]);
      expect(new Uint8Array((await files.readAsset(route, 'picture.png'))!)).toEqual(Uint8Array.of(5, 6));
      const target = root + '/renamed.md';
      expect(await files.rename(route, 'renamed', 'project-files-rename')).toEqual({path: target, title: 'renamed'});
      expect(await files.stat(target)).toMatchObject({path: target, node: {metadata: {title: 'renamed'}}});
      expect(await files.listAssets(target)).toMatchObject([{name: 'picture.png', size: 2}]);
      await files.deleteAssets(target, ['picture.png']);
      expect(await files.readAsset(target, 'picture.png')).toBeNull();
      await files.delete(target);
      await expect(files.read(target)).rejects.toMatchObject({code: 'ENOENT'});
    } finally {await bus.close();}
  }, 15000);
});

it('opens existing document chat anchors across independent stateless requests', async () => {
  const {route} = await seedProjectFiles('appbus-document-chat');
  const bus = createNestosAppBusClient({baseUrl: origin(), fetcher: clientAuth.fetcher});
  const backend = overlayAppBusBackend({} as Parameters<typeof overlayAppBusBackend>[0], bus);
  const writer = backend.projectDocumentChat!(route), reader = backend.projectDocumentChat!(route);
  try {
    expect(await reader.get('anchor')).toEqual({});
    const link = await writer.create('anchor', 'A selected passage', 'Question about the passage');
    expect(link).toMatchObject({anchorId: 'anchor', status: 'unbound'});
    expect((await reader.get('anchor')).link?.id).toBe(link.id);
    expect(await backend.projectFiles!.read(route)).toMatchObject({storedAnchors: true, content: 'original',
      node: {metadata: {title: 'Original title'}}});
    await writer.reconcile([]);
    expect((await reader.get('anchor')).link?.status).toBe('detached');
  } finally {await writer.dispose(); await reader.dispose(); await bus.close();}
});

async function seedProjectFiles(projectId = 'appbus-project') {
  const view = new HttpViewClient('project-file-seed-' + projectId, origin() + '/api/application', clientAuth.fetcher);
  try {
    const {services} = await view.start();
    if (projectId === 'appbus-project') await services.sessionRepository.createFolder('/文件分组');
    const project = await services.projects.create('笔记-' + projectId, projectId === 'appbus-project' ? '/文件分组' : null, undefined, projectId);
    const source = await services.projects.openFiles(project.path);
    try {
      await source.fs.driver.createFile({parentPath: '/', name: 'note.md', content: 'original', metadata: {title: 'Original title', privateField: true}});
      await source.fs.driver.createDirectory({parentPath: '/', name: 'folder'});
      await source.fs.driver.createFile({parentPath: '/', name: 'binary', content: Uint8Array.of(255, 2).buffer});
      await source.fs.driver.createFile({parentPath: '/', name: 'picture.png', content: Uint8Array.of(3, 4).buffer});
      if (projectId === 'appbus-project-encoding') {
        for (const [name, bytes] of [
          ['legacy.txt', [0xb1, 0xa6, 0xbc, 0xf8]],
          ['unicode.txt', [0xfe, 0xff, 0x5b, 0x9d, 0x92, 0x74]],
          ['gb18030.txt', [0x94, 0x39, 0xfc, 0x36]],
          ['unrecognized.txt', [0xff, 0x00, 0x02]],
        ] as const) {
          await source.fs.driver.createFile({parentPath: '/', name, content: Uint8Array.from(bytes).buffer});
        }
      }
    } finally {await source.dispose();}
    const root = folderBrowserPath(project.path) + '/@files';
    return {root, route: root + '/note.md', projectId};
  } finally {await view.close();}
}

it('loads settings over mTLS after a slow first response without a second request', async () => {
  const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await clientAuth.fetcher(input, init);
    await new Promise(resolve => setTimeout(resolve, 3600));
    init?.signal?.throwIfAborted();
    return response;
  });
  const bus = createNestosAppBusClient({baseUrl: origin(), fetcher});
  const read = {documents: ['theme', 'locale', 'nestos_assistant_menu_v1', 'reading-background', 'settings-workspace.ui'], eventBaseline: true};
  try {
    const result = await bus.request('pages.open', {page: 'settings', read});
    expect(result.request).toEqual(read);
    expect(fetcher).toHaveBeenCalledOnce();
  } finally { await bus.close(); }
}, 10000);

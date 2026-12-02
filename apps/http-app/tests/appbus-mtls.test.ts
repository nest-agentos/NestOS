import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCertificates, loadCertificates, startHost } from '@nestos/node-host/http';
import { APPBUS_KANBAN_DECISION_QUERY, createNestosAppBusClient, HttpViewClient, matchResourceChange, overlayAppBusBackend, overlayAppBusKanban } from '@nestos/app-transport/http';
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
    try {
      const {services} = await setup.start();
      const board = await services.kanban!.create({id: 'page-fixture', title: 'Page fixture', scope: {kind: 'system'},
        members: [{kind: 'human', id: 'admin', responsibility: 'Manage', roles: ['worker', 'reviewer', 'coordinator']}]});
      await services.kanban!.execute(board.id, {operationId: 'page-seed', expectedRevision: board.revision,
        command: {type: 'create-item', item: {id: 'guide', title: 'Guide', responsibility: 'Guide', acceptance: 'Verified'}}});
    } finally {await setup.close();}
    const read = {documents: ['theme', 'locale'], eventBaseline: true,
      task: {boardId: 'page-fixture', itemId: 'guide', includeSidebar: false}};
    const url = (page: string, request: unknown) => origin() + '/api/v1/bus/pages/' + page +
      '?' + new URLSearchParams({read: JSON.stringify(request)});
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

      // Single-request stateless REST file read rejects path traversal with 403.
      const traversal = await pinnedFetcher(
        `${origin()}/api/v1/bus/files?path=${encodeURIComponent('/home/admin/../../etc/passwd')}`,
      );
      expect(traversal.status).toBe(403);

      // Single-request stateless REST sidebar read returns directory summary entries without View/clientId.
      const restSidebar = await pinnedFetcher(
        `${origin()}/api/v1/bus/sidebar?path=${encodeURIComponent('/home/admin')}`,
      );
      expect(restSidebar.status).toBe(200);
      const sidebarBody = (await restSidebar.json()) as { path: string; entries: unknown[] };
      expect(sidebarBody.path).toBe('/home/admin');
      expect(Array.isArray(sidebarBody.entries)).toBe(true);

      // Merged single-request workbench-open reads sidebar + file in 1 mTLS GET without View/clientId.
      const mergedOpen = await pinnedFetcher(
        `${origin()}/api/v1/bus/workbench-open?path=${encodeURIComponent('/home/admin')}`,
      );
      expect(mergedOpen.status).toBe(200);
      const mergedBody = (await mergedOpen.json()) as {
        path: string;
        sidebar: { path: string; entries: unknown[] };
      };
      expect(mergedBody.path).toBe('/home/admin');
      expect(Array.isArray(mergedBody.sidebar.entries)).toBe(true);

      // O(1) lightweight resource.changed ID matching ignores unrelated paths and matches active/sidebar IDs.
      const ignored = matchResourceChange(
        { action: 'deleted', resourceId: '/folder:other/@files/a.md', parentPath: '/folder:other/@files' },
        { activeResourceId: '/folder:x1/@files/doc/nestos-api.md', expandedParents: new Set(['/folder:x1/@files/doc']) },
      );
      expect(ignored.matched).toBe(false);

      const hit = matchResourceChange(
        { action: 'renamed', resourceId: '/folder:x1/@files/doc/nestos-api.md', nextPath: '/folder:x1/@files/doc/api.md' },
        { activeResourceId: '/folder:x1/@files/doc/nestos-api.md', expandedParents: new Set(['/folder:x1/@files/doc']) },
      );
      expect(hit.matched).toBe(true);
      expect(hit.affectsActive).toBe(true);
      expect(hit.affectsSidebar).toBe(true);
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
      await kanban.execute(board.id, {operationId: 'legacy-client', expectedRevision: saved.result!.revision,
        command: {...command, item: {...command.item, id: 'legacy-card'}}});
      const legacy = await a.request('applicationEvents.read', {after: page.cursor});
      expect(legacy.events.some(event => event.value.operationId === 'legacy-client')).toBe(true);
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

  it('reads and saves real project files without a View and preserves write receipts', async () => {
    const view = new HttpViewClient('project-file-seed', origin() + '/api/application', clientAuth.fetcher);
    let route: string;
    try {
      const {services} = await view.start();
      await services.sessionRepository.createFolder('/文件分组');
      const project = await services.projects.create('笔记项目', '/文件分组', undefined, 'appbus-project');
      const source = await services.projects.openFiles(project.path);
      try { await source.fs.driver.createFile({parentPath: '/', name: 'note.md', content: 'original'}); }
      finally { await source.dispose(); }
      route = folderBrowserPath(project.path) + '/@files/note.md';
    } finally { await view.close(); }

    let dropWriteReply = false, writesDuringRecovery = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const response = await clientAuth.fetcher(input, init);
      if (dropWriteReply && init?.method === 'PUT' && String(input).endsWith('/bus/files')) {
        writesDuringRecovery++;
        await response.body?.cancel();
        throw new TypeError('fetch failed');
      }
      return response;
    };
    const bus = createNestosAppBusClient({baseUrl: origin(), fetcher});
    try {
      const http = await clientAuth.fetcher(`${origin()}/api/v1/bus/files?path=${encodeURIComponent(route)}`);
      expect(http.status).toBe(200);
      expect(await http.json()).toMatchObject({path: route, content: 'original', size: 8});
      const backend = overlayAppBusBackend({} as Parameters<typeof overlayAppBusBackend>[0], bus);
      const initial = await backend.readStatelessFile!(route);
      const receipt = {operationId: 'project-file-receipt'};
      const firstWrite = {path: route, content: 'first save', ifRevision: initial.revision};
      expect(await bus.command('files.write', firstWrite, receipt)).toMatchObject({status: 'succeeded'});
      const saved = await backend.writeStatelessFile!(route, 'modified', initial.revision);
      expect(saved).toBeDefined();
      expect(await bus.getOperation(receipt.operationId)).toMatchObject({status: 'succeeded'});
      expect(await bus.command('files.write', firstWrite, receipt)).toMatchObject({status: 'succeeded'});
      expect(await bus.request('files.read', {path: route})).toMatchObject({content: 'modified'});
      await expect(backend.writeStatelessFile!(route, 'stale', 'unsupported-local-revision'))
        .rejects.toMatchObject({code: 'ECAPABILITY', outcome: 'failed', operationId: expect.any(String)});
      expect(await bus.request('files.read', {path: route})).toMatchObject({content: 'modified'});
      dropWriteReply = true;
      expect(await backend.writeStatelessFile!(route, 'reply dropped')).toBeDefined();
      expect(writesDuringRecovery).toBe(1);
      expect(await bus.request('files.read', {path: route})).toMatchObject({content: 'reply dropped'});
    } finally { await bus.close(); }
  });
});

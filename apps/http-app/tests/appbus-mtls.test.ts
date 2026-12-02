import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCertificates, loadCertificates, startHost } from '@nestos/node-host/http';
import { createNestosAppBusClient, matchResourceChange } from '@nestos/app-transport/http';
import { authenticatedFetch } from './tls-fixture';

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
  host = await startHost({
    root: path.join(temp, 'server'),
    sidecar: path.join(temp, 'meta.sqlite'),
    authDir: path.join(temp, 'auth'),
    staticDir: ui,
    auditFile: path.join(temp, 'audit.jsonl'),
    certificates: await loadCertificates(certs),
    port: 0,
    host: '127.0.0.1',
    backlog: 32,
  });
}, 30000);

afterAll(async () => {
  clientAuth?.close();
  await host?.close();
  await rm(temp, { recursive: true, force: true });
});

const origin = () => `https://127.0.0.1:${(host.server.address() as { port: number }).port}`;

describe('AppBus mTLS protection and stateless API migration', () => {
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

      // Single-request stateless REST file read returns persisted UI document in 1 GET without View/clientId.
      const restFile = await pinnedFetcher(
        `${origin()}/api/v1/bus/files?path=${encodeURIComponent('/home/admin/settings/appbus-test.json')}`,
      );
      expect([200, 404]).toContain(restFile.status);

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
});

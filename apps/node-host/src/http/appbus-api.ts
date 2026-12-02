import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AppBusServerRouter,
  EventStreamSession,
  InMemoryEventHub,
  InMemoryOperationStore,
  type AuthContext,
  type SseWritableSink,
} from '@nestos/appbus/server';
import { BusError } from '@nestos/appbus/core';
import type { ApplicationRuntime } from '@nestos/app-core';
import { openApplicationView } from '@nestos/app-core/host';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import { APPBUS_API_PREFIX, NESTOS_APPBUS_CONTRACT } from '@nestos/app-transport/http';
import { MAX_BODY_BYTES } from '@nestos/app-transport/rpc';
import type { AuditPort } from '../logging/audit-log';
import { compressedJson, readBytes } from './http-response';
import { responseOpen, startViewHeartbeat } from './view-heartbeat';

export function isAppBusRoute(pathname: string): boolean {
  return (
    pathname.startsWith(`${APPBUS_API_PREFIX}/bus/`) ||
    pathname.startsWith(`${APPBUS_API_PREFIX}/operations/`) ||
    pathname.startsWith(`${APPBUS_API_PREFIX}/terminals/`)
  );
}

/**
 * Stateless mTLS-protected AppBus server adapter for NestOS.
 * Borrows the user's ApplicationRuntime directly without binding business calls to View/clientId.
 */
export class AppBusApi {
  private readonly operationStore = new InMemoryOperationStore({ durable: false });
  private readonly eventHub = new InMemoryEventHub({ maxJournalSize: 2048 });
  private readonly router: AppBusServerRouter<typeof NESTOS_APPBUS_CONTRACT>;
  private readonly activeStreams = new Set<EventStreamSession>();
  private backendPromise?: Promise<{ backend: ApplicationBackend; close(): Promise<void> }>;

  constructor(
    private readonly runtime: Promise<ApplicationRuntime>,
    private readonly audit?: AuditPort,
    private readonly configurationReadonly = false,
    private readonly userId = 'admin',
  ) {
    this.router = new AppBusServerRouter({
      contract: NESTOS_APPBUS_CONTRACT,
      apiPrefix: APPBUS_API_PREFIX,
      operationStore: this.operationStore,
      eventSource: this.eventHub,
      maxBodyBytes: MAX_BODY_BYTES,
      maxConcurrentRequestsPerUser: 64,
    });
    this.registerHandlers();
  }

  private getBackend(): Promise<ApplicationBackend> {
    this.backendPromise ??= this.runtime.then(async (rt) => {
      const view = await openApplicationView(rt, {
        preload: false,
        configurationReadonly: this.configurationReadonly,
      });
      return { backend: view.backend, close: () => view.close() };
    });
    return this.backendPromise.then((v) => v.backend);
  }

  private registerHandlers(): void {
    this.router.registerQuery('rooms.list', async ({ projectId }) => {
      const backend = await this.getBackend();
      if (!backend.listRooms) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.listRooms(projectId);
    });
    this.router.registerQuery('rooms.targets', async ({ projectId }) => {
      const backend = await this.getBackend();
      if (!backend.roomTargets) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.roomTargets(projectId);
    });
    this.router.registerQuery('rooms.mentions', async (req) => {
      const backend = await this.getBackend();
      if (!backend.roomMentions) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.roomMentions(req);
    });
    this.router.registerQuery('rooms.previewReferences', async (req) => {
      const backend = await this.getBackend();
      if (!backend.previewRoomReferences) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.previewRoomReferences(req);
    });
    this.router.registerQuery('rooms.read', async (req) => {
      const backend = await this.getBackend();
      if (!backend.readRoom) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.readRoom(req);
    });
    this.router.registerCommand('rooms.change', async (req) => {
      const backend = await this.getBackend();
      if (!backend.changeRoom) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      const view = await backend.changeRoom(req);
      const scopeId = (req as { projectId?: string }).projectId ?? 'default';
      const roomId = (req as { roomId?: string }).roomId;
      this.eventHub.publish({
        type: 'rooms.changed',
        scope: `project:${scopeId}`,
        resourceId: roomId,
        reliability: 'invalidation',
        payload: { projectId: scopeId, roomId },
      });
      return view;
    });

    this.router.registerQuery('uiDocuments.read', async ({ names }) => {
      return (await this.getBackend()).readUiDocuments(names);
    });
    this.router.registerCommand('uiDocuments.write', async ({ documents }) => {
      await (await this.getBackend()).writeUiDocuments(documents);
      return { ok: true };
    });

    this.router.registerQuery('pinnedWindows.list', async () => {
      const backend = await this.getBackend();
      return backend.listPinnedWindows ? backend.listPinnedWindows() : [];
    });
    this.router.registerCommand('pinnedWindows.set', async (change) => {
      const backend = await this.getBackend();
      if (!backend.setPinnedWindow) throw new BusError({ code: 'UNAVAILABLE', message: 'Pinned windows unavailable' });
      await backend.setPinnedWindow(change);
      return { ok: true };
    });

    this.router.registerQuery('models.listText', async (options) => {
      return (await this.getBackend()).listTextModels(options);
    });
    this.router.registerQuery('studyPromptPresets.list', async () => {
      return (await this.getBackend()).studyPromptPresets();
    });
    this.router.registerQuery('assistant.overview', async () => {
      const backend = await this.getBackend();
      if (!backend.assistantOverview) throw new BusError({ code: 'UNAVAILABLE', message: 'Assistant overview unavailable' });
      return backend.assistantOverview();
    });

    this.router.registerQuery('agentProjectScopes.read', async ({ ids }) => {
      return (await this.getBackend()).readAgentProjectScopes(ids);
    });
    this.router.registerCommand('agentProjectScopes.save', async ({ id, scope }) => {
      await (await this.getBackend()).saveAgentProjectScope(id, scope);
      return { ok: true };
    });

    this.router.registerQuery('gameSaves.list', async (req) => {
      const backend = await this.getBackend();
      if (!backend.listGameSaves) throw new BusError({ code: 'UNAVAILABLE', message: 'Game saves unavailable' });
      return backend.listGameSaves(req);
    });
    this.router.registerQuery('gameSaves.read', async (req) => {
      const backend = await this.getBackend();
      if (!backend.readGameSave) throw new BusError({ code: 'UNAVAILABLE', message: 'Game saves unavailable' });
      return backend.readGameSave(req);
    });
    this.router.registerCommand('gameSaves.write', async (req) => {
      const backend = await this.getBackend();
      if (!backend.writeGameSave) throw new BusError({ code: 'UNAVAILABLE', message: 'Game saves unavailable' });
      await backend.writeGameSave(req);
      return { ok: true };
    });

    this.router.registerQuery('diagnostics.report', async (diagnostic) => {
      const backend = await this.getBackend();
      if (backend.reportClientDiagnostic) {
        await backend.reportClientDiagnostic(diagnostic);
      }
      return { ok: true };
    });
  }

  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    authorize?: () => Promise<boolean>,
  ): Promise<void> {
    // Re-verify mTLS certificate on every request.
    if (authorize && !(await authorize())) {
      const err = new BusError({ code: 'AUTH_REQUIRED', message: 'Client certificate is no longer authorized' });
      await compressedJson(response, err.httpStatus, err.toWire());
      return;
    }

    const url = new URL(request.url ?? '/', 'https://localhost');
    const auth: AuthContext = { userId: this.userId };

    if (request.method === 'GET' && url.pathname === `${APPBUS_API_PREFIX}/bus/events`) {
      await this.handleEventStream(response, url, auth, authorize);
      return;
    }

    let rawBodyBytes = 0;
    let body: unknown;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const bytes = await readBytes(request);
      rawBodyBytes = bytes.byteLength;
      if (rawBodyBytes > 0) {
        try {
          body = JSON.parse(bytes.toString('utf8'));
        } catch {
          const err = new BusError({ code: 'INVALID_ARGUMENT', message: 'Malformed JSON body' });
          await compressedJson(response, err.httpStatus, err.toWire());
          return;
        }
      }
    }

    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    }
    const query: Record<string, string | undefined> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }

    const res = await this.router.handle({
      method: request.method ?? 'GET',
      path: url.pathname,
      query,
      headers,
      body,
      rawBodyBytes,
      auth,
    });

    for (const [k, v] of Object.entries(res.headers)) {
      if (k.toLowerCase() !== 'content-type') {
        response.setHeader(k, v);
      }
    }
    await compressedJson(response, res.status, res.body);
  }

  private async handleEventStream(
    response: ServerResponse,
    url: URL,
    auth: AuthContext,
    authorize?: () => Promise<boolean>,
  ): Promise<void> {
    if (!responseOpen(response)) return;

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });

    let active = true;
    const sink: SseWritableSink = {
      write: (chunk) => (responseOpen(response) ? response.write(chunk) : false),
      onceDrain: (cb) => {
        response.once('drain', cb);
      },
      end: () => {
        active = false;
        if (!response.destroyed) response.end();
      },
    };

    const scopesParam = url.searchParams.get('scopes');
    const scopes = scopesParam ? scopesParam.split(',').filter(Boolean) : undefined;
    const after = url.searchParams.get('after') ?? undefined;

    const session = new EventStreamSession({
      eventSource: this.eventHub,
      auth,
      sink,
      after,
      scopes,
      heartbeatIntervalMs: 15_000,
    });
    this.activeStreams.add(session);

    const cleanup = () => {
      active = false;
      this.activeStreams.delete(session);
      session.close();
    };
    response.once('close', cleanup);
    response.once('finish', cleanup);

    // Periodic mTLS re-authorization so revoked certificates immediately close the SSE stream.
    startViewHeartbeat(response, {
      authorize,
      current: () => active,
      seen: () => {},
      failed: (stage, error, durationMs) => {
        this.audit?.write({
          event: 'appbus.stream.failed',
          operation: 'appbus.events',
          stage,
          result: 'failure',
          durationMs,
          code: (error as { code?: string })?.code ?? 'APPBUS_STREAM_FAILED',
        });
        cleanup();
      },
    });

    await session.start();
  }

  endStreams(): void {
    for (const session of this.activeStreams) {
      session.close();
    }
    this.activeStreams.clear();
  }

  async close(): Promise<void> {
    this.endStreams();
    if (this.backendPromise) {
      const opened = await this.backendPromise.catch(() => undefined);
      await opened?.close();
    }
  }
}

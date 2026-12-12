import type { IncomingMessage, ServerResponse } from './message-types';
import {writeText} from './message-types';
import {
  afterCommit,
  AppBusServerRouter,
  EventStreamSession,
  InMemoryEventHub,
  InMemoryOperationStore,
  type AuthContext,
  type OperationStore,
  type SseWritableSink,
} from '@nestos/appbus/server';
import { BusError } from '@nestos/appbus/core';
import type { ApplicationRuntime } from '@nestos/app-core';
import { bindApplicationBackend, bindLocalApplicationServices, ViewScope } from '@nestos/app-core/host';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import { appRoutes, APPBUS_API_PREFIX, NESTOS_APPBUS_CONTRACT } from '@nestos/app-transport/http';
import { MAX_BODY_BYTES } from '@nestos/app-transport/rpc';
import type { AuditPort } from '../logging/audit-log';
import { compressedJson, readBytes } from './http-response';
import { responseOpen, startViewHeartbeat } from './view-heartbeat';
import {registerWorkbenchBus} from './appbus-workbench';
import {registerMailBus, type AppBusMailClient} from './appbus-mail';
import {projectFileBinaryResponse, projectRequestHash, registerProjectFileBus} from './appbus-project-files';
import {authorizeWorkflowResource, registerRoomWorkflowBus} from './appbus-room-workflows';
import {registerProjectDocumentBus} from './appbus-project-document';

export function isAppBusRoute(pathname: string): boolean {
  return (
    pathname.startsWith(`${APPBUS_API_PREFIX}/bus/`) ||
    pathname.startsWith(`${APPBUS_API_PREFIX}/operations/`) ||
    pathname.startsWith(`${APPBUS_API_PREFIX}/terminals/`)
  );
}

function roomFailure(error: unknown): never {
  const {code: roomCode} = (error ?? {}) as {code?: string};
  if (typeof roomCode !== 'string' || !/^ROOM_[A-Z0-9_]{1,64}$/.test(roomCode)) throw error;
  const code = ['ROOM_NOT_FOUND', 'ROOM_GROUP_MISSING', 'ROOM_GROUP_VERSION_MISSING', 'ROOM_CHAIN_NOT_FOUND', 'ROOM_CHAIN_ARTIFACT_NOT_FOUND'].includes(roomCode) ? 'NOT_FOUND'
    : ['ROOM_CONFLICT', 'ROOM_BUSY', 'ROOM_UNVERIFIED', 'ROOM_REFERENCE_CHANGED', 'ROOM_GROUP_CONFLICT',
      'ROOM_CHAIN_CONFIRMATION_CHANGED', 'ROOM_CHAIN_GROUP_CHANGED', 'ROOM_CHAIN_NOT_WAITING', 'ROOM_CHAIN_MANAGED'].includes(roomCode) ? 'CONFLICT'
    : ['ROOM_EXECUTION_UNAVAILABLE', 'ROOM_FAILED', 'ROOM_GROUP_UNAVAILABLE'].includes(roomCode) ? 'UNAVAILABLE' : 'INVALID_ARGUMENT';
  throw new BusError({code, message: roomCode, details: {roomCode, domainCode: roomCode}});
}

/**
 * Stateless mTLS-protected AppBus server adapter for NestOS.
 * Reuses ApplicationRuntime services directly without creating a second View or preloading snapshots.
 */
export class AppBusApi {
  private readonly eventHub = new InMemoryEventHub({ maxJournalSize: 2048 });
  private readonly router: AppBusServerRouter<typeof NESTOS_APPBUS_CONTRACT>;
  private readonly activeStreams = new Set<EventStreamSession>();
  private stopApplicationEvents?: () => void;
  private applicationHint?: ReturnType<typeof setImmediate>;
  private backendPromise?: Promise<ApplicationBackend>;
  private readonly backendScope = new ViewScope();
  private mailPromise?: Promise<AppBusMailClient>;

  constructor(
    private readonly runtime: Promise<ApplicationRuntime>,
    private readonly audit?: AuditPort,
    private readonly configurationReadonly = false,
    private readonly userId = 'admin',
    operationStore: OperationStore = new InMemoryOperationStore({durable: false}),
  ) {
    this.router = new AppBusServerRouter({
      contract: NESTOS_APPBUS_CONTRACT,
      apiPrefix: APPBUS_API_PREFIX,
      operationStore,
      authorizeResource: access => authorizeWorkflowResource(runtime, access),
      requestHash: projectRequestHash,
      eventSource: this.eventHub,
      maxBodyBytes: MAX_BODY_BYTES,
      maxConcurrentRequestsPerUser: 64,
      logger: {log: ({event, requestId, operationId, outcome, reason, durationMs}) => {
        if (!event.startsWith('bus.command.')) return;
        this.audit?.write({event: 'appbus.command', operation: 'command', stage: event.slice('bus.command.'.length),
          userId: this.userId, requestId, durationMs, result: outcome, code: reason,
          operationId: operationId && /^[a-zA-Z0-9_.:-]{1,128}$/.test(operationId) ? operationId : undefined});
      }},
    });
    this.registerHandlers();
    const mail = () => this.mailPromise ??= this.getBackend().then(backend => backend.mailView())
      .catch(error => {this.mailPromise = undefined; throw error;});
    registerWorkbenchBus(this.router, runtime, () => this.getBackend(), mail);
    registerMailBus(this.router, mail, operationId => this.publishMailRead(operationId));
    registerProjectFileBus(this.router, runtime, audit);
    registerProjectDocumentBus(this.router, runtime, audit);
    registerRoomWorkflowBus(this.router,runtime);
  }

  private publishMailRead(operationId: string): void {
    const started = performance.now();
    void afterCommit(async () => (await this.runtime).events.journal.append('mail-read:' + operationId, {type: 'mail.read.changed', operationId}),
      () => this.audit?.write({event: 'appbus.mail', operation: 'mail.markRead', stage: 'notification',
        operationId: /^[a-zA-Z0-9_.:-]{1,128}$/.test(operationId) ? operationId : undefined,
        result: 'failure', code: 'MAIL_NOTIFICATION_FAILED', durationMs: performance.now() - started}));
  }

  private getBackend(): Promise<ApplicationBackend> {
    this.backendPromise ??= this.runtime.then((rt) =>
      bindApplicationBackend(bindLocalApplicationServices(rt), {
        preload: false,
        configurationReadonly: this.configurationReadonly,
      }, this.backendScope),
    );
    return this.backendPromise;
  }

  private registerHandlers(): void {
    this.router.registerQuery('rooms.list', async ({ projectId }) => {
      const backend = await this.getBackend();
      if (!backend.listRooms) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.listRooms(projectId).catch(roomFailure);
    });
    this.router.registerQuery('tags.read', async ({ projectIds }) => {
      const backend = await this.getBackend();
      if (!backend.readProjectTags) throw new BusError({ code: 'UNAVAILABLE', message: 'Project tags service unavailable' });
      return backend.readProjectTags(projectIds);
    });
    this.router.registerQuery('rooms.targets', async ({ projectId }) => {
      const backend = await this.getBackend();
      if (!backend.roomTargets) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.roomTargets(projectId).catch(roomFailure);
    });
    this.router.registerQuery('rooms.mentions', async (req) => {
      const backend = await this.getBackend();
      if (!backend.roomMentions) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.roomMentions(req).catch(roomFailure);
    });
    this.router.registerQuery('rooms.previewReferences', async (req) => {
      const backend = await this.getBackend();
      if (!backend.previewRoomReferences) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.previewRoomReferences(req).catch(roomFailure);
    });
    this.router.registerQuery('rooms.read', async (req) => {
      const backend = await this.getBackend();
      if (!backend.readRoom) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.readRoom(req).catch(roomFailure);
    });
    this.router.registerQuery('roomChains.read', async req => {
      const backend = await this.getBackend();
      if (!backend.roomChains) throw new BusError({code: 'UNAVAILABLE', message: 'Room workflows unavailable'});
      return backend.roomChains(req).catch(roomFailure);
    });
    this.router.registerCommand('roomChains.change', async req => {
      const backend = await this.getBackend();
      if (!backend.changeRoomChain) throw new BusError({code: 'UNAVAILABLE', message: 'Room workflows unavailable'});
      return backend.changeRoomChain(req).catch(roomFailure);
    });
    this.router.registerCommand('rooms.change', async req => {
      const backend = await this.getBackend();
      if (!backend.changeRoom) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return {...await backend.changeRoom(req).catch(roomFailure),projectId:req.projectId};
    });
    this.router.registerCommand('tags.mutate', async ({ mutation }) => {
      const backend = await this.getBackend();
      if (!backend.mutateProjectTags) throw new BusError({ code: 'UNAVAILABLE', message: 'Project tags service unavailable' });
      return backend.mutateProjectTags(mutation);
    });
    this.router.registerQuery('discussionGroups.read', async req => {
      const backend = await this.getBackend();
      if (!backend.discussionGroups) throw new BusError({code: 'UNAVAILABLE', message: 'Discussion groups unavailable'});
      return backend.discussionGroups(req).catch(roomFailure);
    });
    this.router.registerCommand('discussionGroups.change', async req => {
      const backend = await this.getBackend();
      if (!backend.changeDiscussionGroup) throw new BusError({code: 'UNAVAILABLE', message: 'Discussion groups unavailable'});
      return backend.changeDiscussionGroup(req).catch(roomFailure);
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

    if (request.method === 'GET' && url.pathname === APPBUS_API_PREFIX + '/bus/event-batch') {
      const runtime = await this.runtime;
      if (!responseOpen(response)) return;
      this.stopApplicationEvents ??= runtime.events.onChange(() => this.scheduleApplicationHint());
    }
    const decoded = await this.decodeResource(request,response,url);
    if (!decoded) return;
    await this.dispatchResource(request,response,url,auth,decoded);
  }

  private async decodeResource(request: IncomingMessage, response: ServerResponse, url: URL) {
    let route: ReturnType<typeof appRoutes.match>;
    try {route = appRoutes.match(request.method,url);}
    catch {
      const error = new BusError({code: 'INVALID_ARGUMENT', message: 'Malformed resource URL'});
      await compressedJson(response, error.httpStatus, error.toWire());
      return undefined;
    }

    let rawBodyBytes = 0;
    if (route && request.method === 'GET') response.setHeader('Cache-Control', 'no-store');
    let body: unknown = route?.body;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const bytes = await readBytes(request);
      rawBodyBytes = bytes.byteLength;
      if (route?.binary && request.headers['content-type']?.split(';')[0] === 'application/octet-stream') {
        body = route.binary(bytes);
      } else if (rawBodyBytes > 0) {
        try {
          body = JSON.parse(bytes.toString('utf8'));
        } catch {
          const err = new BusError({ code: 'INVALID_ARGUMENT', message: 'Malformed JSON body' });
          await compressedJson(response, err.httpStatus, err.toWire());
          return undefined;
        }
      }
    }

    return {route, body, rawBodyBytes};
  }

  private requestHeaders(request: IncomingMessage, response: ServerResponse) {
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    }
    headers['x-request-id'] = String(response.getHeader('X-Request-ID') ?? '') || undefined;
    return headers;
  }

  private async dispatchResource(request: IncomingMessage, response: ServerResponse, url: URL, auth: AuthContext,
    {route, body, rawBodyBytes}: NonNullable<Awaited<ReturnType<AppBusApi['decodeResource']>>>) {
    const headers = this.requestHeaders(request,response);
    const query = Object.fromEntries(url.searchParams);
    const started = performance.now();
    const readAbort = route && request.method === 'GET' ? new AbortController() : undefined;
    if (readAbort) response.once('close', () => readAbort.abort());
    const res = await this.router.handle({
      method: route ? 'POST' : request.method ?? 'GET',
      path: route ? APPBUS_API_PREFIX + '/bus/' + route.key : url.pathname,
      query,
      headers,
      body,
      rawBodyBytes: request.method === 'GET' ? undefined : rawBodyBytes,
      auth,
      signal: readAbort?.signal,
    });
    this.auditDispatch(route, res, headers['idempotency-key'], started);
    for (const [k, v] of Object.entries(res.headers)) {
      if (k.toLowerCase() !== 'content-type') response.setHeader(k, v);
    }
    if (route?.binaryResponse && projectFileBinaryResponse(response, res.status, res.body)) return;
    await compressedJson(response, res.status, res.body);
  }

  private auditDispatch(route: ReturnType<typeof appRoutes.match>, res: Awaited<ReturnType<typeof this.router.handle>>,
    operationId: string | undefined, started: number) {
    if (route && !route.key.includes('/projectFiles.')) {
      const reply = (res.body ?? {}) as {status?: string; error?: {code?: string; outcome?: string}};
      this.audit?.write({event: 'appbus.workbench', operation: route.key.split('/').at(-1),
        stage: 'dispatch', result: reply.error?.outcome ?? reply.status ?? (res.status < 400 ? 'success' : 'failure'),
        code: reply.error?.code, requestId: res.headers['x-request-id'], durationMs: performance.now() - started,
        operationId: operationId && /^[a-zA-Z0-9_.:-]{1,128}$/.test(operationId) ? operationId : undefined});
    }

  }

  private async handleEventStream(
    response: ServerResponse,
    url: URL,
    auth: AuthContext,
    authorize?: () => Promise<boolean>,
  ): Promise<void> {
    const runtime = await this.runtime;
    if (!responseOpen(response)) return;
    this.stopApplicationEvents ??= runtime.events.onChange(() => this.scheduleApplicationHint());

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    if ('flushHeaders' in response) response.flushHeaders();

    let active = true;
    const sink: SseWritableSink = {
      write: (chunk) => (responseOpen(response) ? writeText(response, chunk) : false),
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
      streamEpoch: url.searchParams.get('epoch') ?? undefined,
      scopes,
      signalReady: url.searchParams.get('ready') === '1',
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
    this.stopApplicationEvents?.();
    this.stopApplicationEvents = undefined;
    clearImmediate(this.applicationHint);
    this.applicationHint = undefined;
  }

  private scheduleApplicationHint(): void {
    this.applicationHint ??= setImmediate(() => {
      this.applicationHint = undefined;
      this.eventHub.publish({type: 'application.changed', scope: 'application', reliability: 'invalidation', payload: {}});
    });
  }

  async close(): Promise<void> {
    this.endStreams();
    await this.backendPromise?.catch(() => {});
    await this.backendScope.close();
  }
}

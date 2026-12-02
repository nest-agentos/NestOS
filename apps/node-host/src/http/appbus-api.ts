import type { IncomingMessage, ServerResponse } from 'node:http';
import {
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
import { APPLICATION_WORKSPACES, projectRelativePath, resolveBrowserTarget } from '@nestos/app-contracts';
import type { ApplicationBackend } from '@nestos/app-contracts/services';
import { APPBUS_API_PREFIX, APPBUS_FILE_RESOURCE, NESTOS_APPBUS_CONTRACT, parentOfPath, type ResourceChangePayload } from '@nestos/app-transport/http';
import { MAX_BODY_BYTES } from '@nestos/app-transport/rpc';
import type { AuditPort } from '../logging/audit-log';
import { compressedJson, readBytes } from './http-response';
import { responseOpen, startViewHeartbeat } from './view-heartbeat';
import {registerWorkbenchBus, workbenchBusRoute} from './appbus-workbench';
import {mailBusRoute, registerMailBus, type AppBusMailClient} from './appbus-mail';

const ALLOWED_VFS_ROOTS = ['/etc', '/home/admin', ...APPLICATION_WORKSPACES.map((n) => `/home/admin/${n}`)];
const PROJECT_FILE_ROUTE = /^\/folder:[^/]+(?:\/folder:[^/]+)*\/@files(?:\/|$)/;

function projectFileTarget(path: string) {
  if (!PROJECT_FILE_ROUTE.test(path)) return undefined;
  try {
    const target = resolveBrowserTarget(path);
    if (target.kind !== 'project-files') throw new Error();
    const segments = target.folder.split('/').slice(1);
    if (segments.some(segment => segment === '.' || segment === '..' || /[\\\0]/.test(segment))) throw new Error();
    return { folder: target.folder, path: projectRelativePath(target.path) };
  } catch {
    throw new BusError({ code: 'INVALID_ARGUMENT', message: 'Invalid project file path' });
  }
}

export function isAppBusRoute(pathname: string): boolean {
  return (
    pathname.startsWith(`${APPBUS_API_PREFIX}/bus/`) ||
    pathname.startsWith(`${APPBUS_API_PREFIX}/operations/`) ||
    pathname.startsWith(`${APPBUS_API_PREFIX}/terminals/`)
  );
}

function normalizeSafePath(raw: string): string {
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg.includes('\0') || seg.includes('\\'))) {
    throw new BusError({ code: 'FORBIDDEN', message: 'Invalid file path traversal' });
  }
  return normalized;
}

function isAllowedVfsPath(p: string): boolean {
  return ALLOWED_VFS_ROOTS.some((root) => p === root || p.startsWith(`${root}/`));
}

function decodeFileText(bytes: ArrayBuffer): string {
  if (bytes.byteLength > MAX_BODY_BYTES)
    throw new BusError({ code: 'INVALID_ARGUMENT', httpStatus: 413, message: 'File is too large for text read' });
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.includes('\0')) return text;
  } catch { /* Binary content is served by the file preview. */ }
  throw new BusError({ code: 'INVALID_ARGUMENT', httpStatus: 415, message: 'File is not UTF-8 text' });
}

function fileFailure(error: unknown, requestId: string): BusError {
  if (error instanceof BusError) return new BusError({...error, message: error.message, requestId});
  const failure = (error ?? {}) as {code?: string; outcome?: string};
  const fsCode = failure.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code) ? failure.code : undefined;
  const code = fsCode === 'ENOENT' ? 'NOT_FOUND' : fsCode === 'ECONFLICT' || fsCode === 'EBUSY' ? 'CONFLICT'
    : fsCode === 'EACCES' || fsCode === 'EROFS' ? 'FORBIDDEN'
    : fsCode === 'ECAPABILITY' || fsCode === 'EINVAL' ? 'INVALID_ARGUMENT' : 'INTERNAL_ERROR';
  return new BusError({code, requestId, message: fsCode ? `File operation failed (${fsCode})` : 'File operation failed',
    outcome: failure.outcome === 'unknown' || failure.outcome === 'partial' ? 'unknown' : 'failed',
    details: fsCode ? {fsCode} : undefined});
}

function roomFailure(error: unknown): never {
  const {code: roomCode} = (error ?? {}) as {code?: string};
  if (typeof roomCode !== 'string' || !/^ROOM_[A-Z0-9_]{1,64}$/.test(roomCode)) throw error;
  const code = roomCode === 'ROOM_NOT_FOUND' ? 'NOT_FOUND'
    : ['ROOM_CONFLICT', 'ROOM_BUSY', 'ROOM_UNVERIFIED', 'ROOM_REFERENCE_CHANGED'].includes(roomCode) ? 'CONFLICT'
    : ['ROOM_EXECUTION_UNAVAILABLE', 'ROOM_FAILED'].includes(roomCode) ? 'UNAVAILABLE' : 'INVALID_ARGUMENT';
  throw new BusError({code, message: roomCode, details: {roomCode}});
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
      eventSource: this.eventHub,
      maxBodyBytes: MAX_BODY_BYTES,
      maxConcurrentRequestsPerUser: 64,
    });
    this.registerHandlers();
    const mail = () => this.mailPromise ??= this.getBackend().then(backend => backend.mailView())
      .catch(error => {this.mailPromise = undefined; throw error;});
    registerWorkbenchBus(this.router, runtime, () => this.getBackend(), mail);
    registerMailBus(this.router, mail, operationId => this.publishMailRead(operationId));
  }

  private publishMailRead(operationId: string): void {
    const started = performance.now();
    void this.runtime.then(runtime => runtime.events.journal.append('mail-read:' + operationId, {type: 'mail.read.changed'}))
      .catch(() => this.audit?.write({event: 'appbus.mail', operation: 'mail.markRead', stage: 'notification',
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

  private async withPathDriver<T>(
    rawPath: string,
    fn: (driver: Awaited<ReturnType<ApplicationRuntime['vfs']['openFileSystem']>>['driver'], relPath: string, safePath: string) => Promise<T>,
  ): Promise<T> {
    if (!rawPath || typeof rawPath !== 'string') {
      throw new BusError({ code: 'INVALID_ARGUMENT', message: 'path is required' });
    }
    const safePath = normalizeSafePath(rawPath);
    const rt = await this.runtime;

    const project = projectFileTarget(safePath);
    if (project) {
      const owner = await rt.projects.openFiles(project.folder);
      try {
        return await fn(owner.fs.driver, project.path, safePath);
      } finally {
        const started = performance.now();
        await owner.dispose().catch(() => {
          this.audit?.write({event: 'appbus.file', operation: 'project.file', stage: 'release', result: 'failure',
            code: 'FILE_VIEW_RELEASE_FAILED', durationMs: performance.now() - started});
        });
      }
    }

    if (!isAllowedVfsPath(safePath)) {
      throw new BusError({ code: 'FORBIDDEN', message: 'Access denied to file path' });
    }
    const fs = await rt.vfs.openFileSystem('/');
    return await fn(fs.driver, safePath, safePath);
  }

  private async readFileStateless(rawPath: string): Promise<{
    path: string;
    content: string;
    revision?: string;
    size: number;
    mtime?: number;
  }> {
    return this.withPathDriver(rawPath, async (driver, relPath, safePath) => {
      const node = await driver.getNode(relPath);
      if (!node || node.type !== 'file') {
        throw new BusError({ code: 'NOT_FOUND', message: 'File not found' });
      }
      if (node.size !== undefined && node.size > MAX_BODY_BYTES) {
        throw new BusError({ code: 'INVALID_ARGUMENT', httpStatus: 413, message: 'File is too large for text read' });
      }
      let revision: string | undefined;
      const bytes = await driver.readContent(relPath, {
        encoding: 'binary',
        onRevision: (rev: string | undefined) => {
          revision = rev;
        },
      });
      const text = decodeFileText(bytes);
      return {
        path: safePath,
        content: text,
        revision,
        size: Buffer.byteLength(text, 'utf8'),
        mtime: node.modifiedAt,
      };
    });
  }

  private async fileOperation<T>(operation: 'files.read' | 'files.write', requestId: string,
    run: () => Promise<T>, operationId?: string): Promise<T> {
    const started = performance.now();
    const context = {event: 'appbus.file', operation, stage: 'vfs', requestId,
      operationId: operationId && /^[a-zA-Z0-9_-]{1,128}$/.test(operationId) ? operationId : undefined};
    let failure: BusError | undefined;
    try { return await run(); }
    catch (error) { failure = fileFailure(error, requestId); throw failure; }
    finally {
      this.audit?.write({...context, result: failure?.outcome ?? 'success',
        code: failure ? String(failure.details?.fsCode ?? failure.code) : undefined, durationMs: performance.now() - started});
    }
  }

  private async writeProjectFile({path, content, ifRevision}: {path: string; content: string; ifRevision?: string}) {
    const project = projectFileTarget(normalizeSafePath(path));
    if (!project) throw new BusError({code: 'FORBIDDEN', message: 'File writes require a project workspace'});
    return this.withPathDriver(path, async (driver, relativePath, safePath) => {
      const node = await driver.getNode(relativePath);
      if (node?.type !== 'file') throw new BusError({code: 'NOT_FOUND', message: 'File not found'});
      let revision: string | undefined;
      await driver.writeContent(relativePath, content, {ifRevision, onRevision: value => {revision = value;}});
      this.notifyResourceChanged(project.folder, {
        action: 'updated', resourceId: safePath, parentPath: parentOfPath(safePath), kind: 'file',
      });
      return {revision};
    });
  }

  private async readSidebarStateless(rawPath: string): Promise<{
    path: string;
    entries: Array<{
      name: string;
      path: string;
      type: 'file' | 'directory';
      size?: number;
      mtime?: number;
    }>;
  }> {
    return this.withPathDriver(rawPath, async (driver, relPath, safePath) => {
      const children = await driver.getChildren(relPath);
      const base = safePath.endsWith('/') ? safePath.slice(0, -1) : safePath;
      const entries = children.map((child) => ({
        name: child.name,
        path: `${base}/${child.name}`,
        type: (child.type === 'directory' ? 'directory' : 'file') as 'file' | 'directory',
        size: child.type === 'file' ? child.size : undefined,
        mtime: child.modifiedAt,
      }));
      return { path: safePath, entries };
    });
  }

  notifyResourceChanged(scope: string, payload: ResourceChangePayload): void {
    this.eventHub.publish({
      type: 'resource.changed',
      scope,
      resourceId: payload.resourceId,
      reliability: 'invalidation',
      payload,
    });
  }

  private async openWorkbenchStateless(rawPath: string) {
    const safePath = normalizeSafePath(rawPath);
    const parentPath = parentOfPath(safePath);
    const [sidebar, file] = await Promise.all([
      this.readSidebarStateless(parentPath).catch(async () => this.readSidebarStateless(safePath)),
      this.readFileStateless(safePath).catch((err) => {
        if (err instanceof BusError && err.code === 'NOT_FOUND') return undefined;
        throw err;
      }),
    ]);
    return { path: safePath, parentPath: sidebar.path, sidebar, file };
  }

  private registerHandlers(): void {
    this.router.registerQuery('files.read', ({path}, ctx) =>
      this.fileOperation('files.read', ctx.requestId, () => this.readFileStateless(path)));
    this.router.registerCommand('files.write', (input, ctx) =>
      this.fileOperation('files.write', ctx.requestId, () => this.writeProjectFile(input), ctx.operationId));
    this.router.registerQuery('sidebar.read', async ({ path }) => this.readSidebarStateless(path));
    this.router.registerQuery('workbench.open', async ({ path }) => this.openWorkbenchStateless(path));
    this.router.registerCommand('files.delete', async ({ path }) => {
      return this.withPathDriver(path, async (driver, relPath, safePath) => {
        await driver.delete([relPath]);
        const scope = projectFileTarget(safePath)?.folder ?? 'vfs';
        this.notifyResourceChanged(scope, {
          action: 'deleted',
          resourceId: safePath,
          parentPath: parentOfPath(safePath),
          kind: 'file',
        });
        return { ok: true, path: safePath };
      });
    });
    this.router.registerCommand('files.rename', async ({ path, nextPath }) => {
      const safeNext = normalizeSafePath(nextPath);
      return this.withPathDriver(path, async (driver, relPath, safePath) => {
        const source = projectFileTarget(safePath), next = projectFileTarget(safeNext);
        if (source?.folder !== next?.folder || !next && !isAllowedVfsPath(safeNext))
          throw new BusError({ code: 'FORBIDDEN', message: 'Rename target is outside the source workspace' });
        const targetRel = next?.path ?? safeNext;
        await driver.move([relPath], targetRel);
        const scope = source?.folder ?? 'vfs';
        this.notifyResourceChanged(scope, {
          action: 'renamed',
          resourceId: safePath,
          parentPath: parentOfPath(safePath),
          nextPath: safeNext,
          kind: 'file',
        });
        return { ok: true, path: safePath, nextPath: safeNext };
      });
    });

    this.router.registerQuery('rooms.list', async ({ projectId }) => {
      const backend = await this.getBackend();
      if (!backend.listRooms) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.listRooms(projectId).catch(roomFailure);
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
    this.router.registerCommand('rooms.change', async (req, ctx) => {
      if (req.operationId !== ctx.operationId) throw new BusError({code: 'INVALID_ARGUMENT', message: 'Room operation ID does not match its receipt'});
      const backend = await this.getBackend();
      if (!backend.changeRoom) throw new BusError({ code: 'UNAVAILABLE', message: 'Rooms service unavailable' });
      return backend.changeRoom(req).catch(roomFailure);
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
    const fileRead = url.pathname === APPBUS_FILE_RESOURCE && request.method === 'GET';
    const fileWrite = url.pathname === APPBUS_FILE_RESOURCE && request.method === 'PUT';

    // Read the sidebar and workbench projections without preparing a View.
    if (
      request.method === 'GET' &&
      (url.pathname === `${APPBUS_API_PREFIX}/bus/sidebar` ||
        url.pathname === `${APPBUS_API_PREFIX}/bus/workbench-open`)
    ) {
      try {
        const targetPath = url.searchParams.get('path') ?? '';
        if (url.pathname === `${APPBUS_API_PREFIX}/bus/sidebar`) {
          const result = await this.readSidebarStateless(targetPath);
          await compressedJson(response, 200, result);
        } else {
          const result = await this.openWorkbenchStateless(targetPath);
          await compressedJson(response, 200, result);
        }
      } catch (rawErr) {
        const err =
          rawErr instanceof BusError
            ? rawErr
            : new BusError({
                code: (rawErr as { code?: string })?.code === 'ENOENT' ? 'NOT_FOUND' : 'INTERNAL_ERROR',
                message: rawErr instanceof Error ? rawErr.message : String(rawErr),
              });
        await compressedJson(response, err.httpStatus, err.toWire());
      }
      return;
    }

    if (request.method === 'GET' && url.pathname === `${APPBUS_API_PREFIX}/bus/events`) {
      await this.handleEventStream(response, url, auth, authorize);
      return;
    }

    let workbench: ReturnType<typeof workbenchBusRoute>;
    try {workbench = workbenchBusRoute(request.method, url) ?? mailBusRoute(request.method, url);}
    catch {
      const error = new BusError({code: 'INVALID_ARGUMENT', message: 'Malformed resource URL'});
      await compressedJson(response, error.httpStatus, error.toWire());
      return;
    }

    let rawBodyBytes = 0;
    if (workbench && request.method === 'GET') response.setHeader('Cache-Control', 'no-store');
    let body: unknown = fileRead ? {path: url.searchParams.get('path') ?? ''} : workbench?.body;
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
    headers['x-request-id'] = String(response.getHeader('X-Request-ID') ?? '') || undefined;
    const query: Record<string, string | undefined> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }

    const started = performance.now();
    const res = await this.router.handle({
      method: fileRead || fileWrite || workbench ? 'POST' : request.method ?? 'GET',
      path: fileRead ? `${APPBUS_API_PREFIX}/bus/query/files.read`
        : fileWrite ? `${APPBUS_API_PREFIX}/bus/command/files.write` : workbench?.path ?? url.pathname,
      query,
      headers,
      body,
      rawBodyBytes,
      auth,
    });
    if (workbench) {
      const reply = res.body as {status?: string; error?: {code?: string; outcome?: string}};
      const operationId = headers['idempotency-key'];
      this.audit?.write({event: 'appbus.workbench', operation: workbench.path.split('/').at(-1),
        stage: 'dispatch', result: reply.error?.outcome ?? reply.status ?? (res.status < 400 ? 'success' : 'failure'),
        code: reply.error?.code, requestId: res.headers['x-request-id'], durationMs: performance.now() - started,
        operationId: operationId && /^[a-zA-Z0-9_.:-]{1,128}$/.test(operationId) ? operationId : undefined});
    }

    for (const [k, v] of Object.entries(res.headers)) {
      if (k.toLowerCase() !== 'content-type') {
        response.setHeader(k, v);
      }
    }
    if (fileRead && res.status === 200) {
      const revision = (res.body as {revision?: string}).revision;
      if (revision) response.setHeader('X-File-Revision', encodeURIComponent(revision));
    }
    await compressedJson(response, res.status, res.body);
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
      Connection: 'keep-alive',
    });
    response.flushHeaders();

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
      streamEpoch: url.searchParams.get('epoch') ?? undefined,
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

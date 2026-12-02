import {
  createAppBusClient,
  type AppBusClientOptions,
} from '@nestos/appbus/client';
import { BusError, createUuidV4, type Operation } from '@nestos/appbus/core';
import type { ApplicationBackend, ApplicationEvents, ApplicationServices, ClientDiagnostic } from '@nestos/app-contracts/services';
import { APPBUS_API_PREFIX, APPBUS_EVENT_RESOURCE, APPBUS_FILE_RESOURCE, APPBUS_KANBAN_DECISION_QUERY, APPBUS_KANBAN_RESOURCE, APPBUS_MAIL_RESOURCE, APPBUS_NOTIFICATION_RESOURCE, NESTOS_APPBUS_CONTRACT, type NestosAppBusContract } from './appbus-contract';
import { MAX_BODY_BYTES } from '../rpc/protocol';
import {APPBUS_PAGES} from './page-startup';

export type NestosAppBusClient = ReturnType<typeof createAppBusClient<NestosAppBusContract>>;

export interface CreateNestosAppBusOptions {
  baseUrl?: string;
  fetcher: typeof fetch;
  isVisible?: () => boolean;
  logger?: AppBusClientOptions<NestosAppBusContract>['logger'];
  onEventStateChange?: AppBusClientOptions<NestosAppBusContract>['onEventStateChange'];
}

/**
 * Creates a stateless NestOS AppBus client backed by the mTLS-authenticated fetch wrapper.
 */
export function createNestosAppBusClient(options: CreateNestosAppBusOptions): NestosAppBusClient {
  const baseUrl = options.baseUrl ?? (typeof location !== 'undefined' ? location.origin : 'https://localhost');
  return createAppBusClient({
    contract: NESTOS_APPBUS_CONTRACT,
    baseUrl,
    apiPrefix: APPBUS_API_PREFIX,
    fetchImpl: resourceFetch(options.fetcher, baseUrl),
    durableIdempotencyReady: false,
    isVisible: options.isVisible,
    onEventStateChange: options.onEventStateChange,
    logger: options.logger,
  });
}

/** Bind file queries and commands to the resource while retaining AppBus request semantics. */
function resourceFetch(fetcher: typeof fetch, baseUrl: string): typeof fetch {
  const origin = baseUrl.replace(/\/+$/, '');
  const file = origin + APPBUS_FILE_RESOURCE;
  const read = origin + APPBUS_API_PREFIX + '/bus/query/files.read';
  const write = origin + APPBUS_API_PREFIX + '/bus/command/files.write';
  return (input, init) => {
    if (input === write) return fetcher(file, {...init, method: 'PUT'});
    if (typeof init?.body !== 'string' || typeof input !== 'string') return fetcher(input, init);
    const resource = appResource(input.slice(origin.length), init.body);
    if (resource) {
      const method = resource.method ?? 'GET';
      return method === 'GET' ? getResource(fetcher, origin + resource.path, init)
        : fetcher(origin + resource.path, {...init, method});
    }
    if (input !== read) return fetcher(input, init);
    const {path} = JSON.parse(init.body) as {path: string};
    const url = new URL(file);
    url.searchParams.set('path', path);
    return getResource(fetcher, url, init);
  };
}

function getResource(fetcher: typeof fetch, url: string | URL, init: RequestInit) {
  const headers = new Headers(init.headers);
  headers.delete('content-type');
  return fetcher(url, {...init, headers, method: 'GET', body: undefined, cache: 'no-store'});
}

function appResource(route: string, body: string): {path: string; method?: 'POST' | 'PUT'} | undefined {
  const operation = route.slice((APPBUS_API_PREFIX + '/bus/').length);
  if (operation === 'query/pages.open') {
    const {page, read} = JSON.parse(body);
    return {path: APPBUS_PAGES + '/' + encodeURIComponent(page) + '?' + new URLSearchParams({read: JSON.stringify(read)})};
  }
  if (operation === 'query/applicationEvents.baseline') return {path: APPBUS_EVENT_RESOURCE + '/baseline'};
  if (operation === 'query/notifications.summary') return {path: APPBUS_NOTIFICATION_RESOURCE + '/summary'};
  if (operation === 'query/notifications.list') {
    const {limit} = JSON.parse(body);
    return {path: APPBUS_NOTIFICATION_RESOURCE + (limit === undefined ? '' : '?limit=' + encodeURIComponent(limit))};
  }
  if (operation === 'command/notifications.setRead') return {path: APPBUS_NOTIFICATION_RESOURCE + '/read-status', method: 'PUT'};
  if (operation === 'query/assistant.overview') return {path: APPBUS_API_PREFIX + '/bus/assistant/overview'};
  if (operation === 'query/applicationEvents.read') {
    const {after, limit, includeNotifications} = JSON.parse(body);
    const q = new URLSearchParams();
    if (after) {q.set('streamId', after.streamId); q.set('sequence', String(after.sequence));}
    if (limit !== undefined) q.set('limit', String(limit));
    if (includeNotifications) q.set('notifications', 'true');
    return {path: APPBUS_EVENT_RESOURCE + '?' + q};
  }
  if (operation === 'query/kanban.taskSnapshot') {
    const {boardId, itemId, options} = JSON.parse(body);
    const q = options?.includeSidebar === undefined ? '' : '?includeSidebar=' + options.includeSidebar;
    return {path: APPBUS_KANBAN_RESOURCE + '/' + encodeURIComponent(boardId) + '/tasks/' + encodeURIComponent(itemId) + q};
  }
  if (operation === 'query/kanban.decisionSnapshot') return {path: APPBUS_KANBAN_DECISION_QUERY, method: 'POST'};
  if (operation === 'command/kanban.execute') return {path: APPBUS_KANBAN_RESOURCE + '/operations', method: 'POST'};
  if (operation === 'query/mail.list' || operation === 'query/mail.thread') {
    const path = operation === 'query/mail.list' ? APPBUS_MAIL_RESOURCE : APPBUS_MAIL_RESOURCE + '/threads';
    return {path: path + '?' + new URLSearchParams({read: body})};
  }
  if (operation === 'command/mail.markRead') return {path: APPBUS_MAIL_RESOURCE + '/read-status', method: 'PUT'};
  if (operation === 'command/mail.refresh') return {path: APPBUS_MAIL_RESOURCE + '/refresh', method: 'POST'};
}

export function appBusApplicationEvents(bus: NestosAppBusClient,
    onConnected: (listener: () => void) => () => void = () => () => {}): ApplicationEvents {
  return {
    ...appBusEventFeed(bus, onConnected),
    listNotifications: limit => bus.request('notifications.list', {limit}),
    notificationSummary: () => bus.request('notifications.summary', {}),
    async setNotificationRead(eventId, read) {
      const operationId = createUuidV4();
      try {unwrapCommandResult(await bus.command('notifications.setRead', {eventId, read}, {operationId}), 'notifications.setRead');}
      catch (error) {throw mapDomainError(error, operationId);}
    },
  };
}

export function appBusEventFeed(bus: NestosAppBusClient, onConnected: (listener: () => void) => () => void):
    Pick<ApplicationEvents, 'eventBaseline' | 'readEvents' | 'onChange'> {
  return {
    eventBaseline: () => bus.request('applicationEvents.baseline', {}),
    async readEvents(after, limit, includeNotifications) {
      try { return await bus.request('applicationEvents.read', {after, limit, includeNotifications}); }
      catch (error) {
        if (error instanceof BusError && error.code === 'CURSOR_EXPIRED')
          throw Object.assign(new Error(error.message), {code: 'ECONFLICT', requestId: error.requestId});
        throw error;
      }
    },
    onChange(listener) {
      const stop = onConnected(listener);
      const sub = bus.subscribe('application.changed', listener, {scopes: ['application'], onResync: listener});
      return () => {sub.close(); stop();};
    },
  };
}

export function overlayAppBusKanban(kanban: NonNullable<ApplicationServices['kanban']>, bus: NestosAppBusClient) {
  return new Proxy(kanban, {get(target, key) {
    if (key === 'taskSnapshot')
      return (boardId: string, itemId: string, options?: Parameters<NonNullable<typeof target.taskSnapshot>>[2]) =>
        bus.request('kanban.taskSnapshot', {boardId, itemId, options}).catch(error => {throw mapDomainError(error);});
    if (key === 'decisionSnapshot')
      return (boardId: string, query?: Parameters<NonNullable<typeof target.decisionSnapshot>>[1]) =>
        bus.request('kanban.decisionSnapshot', {boardId, query}).catch(error => {throw mapDomainError(error);});
    if (key === 'execute') return async (boardId: string, request: Parameters<typeof target.execute>[1]) => {
      try {
        return unwrapCommandResult(await bus.command('kanban.execute', {boardId, request}, {operationId: request.operationId}), 'kanban.execute');
      } catch (error) {
        throw mapDomainError(error, request.operationId);
      }
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}

function mapDomainError(error: unknown, operationId?: string): unknown {
  if (error instanceof BusError && typeof error.details?.domainCode === 'string')
    return Object.assign(new Error(error.message, {cause: error}), {code: error.details.domainCode,
      outcome: error.outcome, operationId, requestId: error.requestId});
  return error;
}

export function appBusMailClient(bus: NestosAppBusClient): Awaited<ReturnType<ApplicationBackend['mailView']>> {
  async function command(key: string, submit: (operationId: string) => Promise<Operation<{ok: true}>>) {
    const operationId = createUuidV4();
    try {unwrapCommandResult(await submit(operationId), key);}
    catch (error) {throw mapDomainError(error, operationId);}
  }
  return {
    queryMail: query => bus.request('mail.list', query ?? {}).catch(error => {throw mapDomainError(error);}),
    readThread: query => bus.request('mail.thread', query).catch(error => {throw mapDomainError(error);}),
    confirmThreadRead: input => command('mail.markRead', operationId => bus.command('mail.markRead', input, {operationId})),
    refreshMail: () => command('mail.refresh', operationId => bus.command('mail.refresh', {}, {operationId})),
    dispose: async () => {},
  };
}

export function appBusUiDocuments(bus: NestosAppBusClient): Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'> {
  return {
    readUiDocuments: names => bus.request('uiDocuments.read', {names}),
    async writeUiDocuments(documents) {
      const op = await bus.command('uiDocuments.write', {documents}, {operationId: createUuidV4()});
      unwrapCommandResult(op, 'uiDocuments.write');
    },
  };
}

function unwrapCommandResult<T>(op: Operation<T>, operationName: string): T {
  if (op.status === 'succeeded') {
    return op.result as T;
  }
  if (op.status === 'unknown' || op.status === 'accepted' || op.status === 'running') {
    throw Object.assign(
      new Error(op.error?.message ?? `${operationName} outcome is unknown`),
      { code: op.error?.code ?? 'CONNECTION_LOST', outcome: 'unknown', operationId: op.operationId },
    );
  }
  throw op.error ?? new BusError({ code: 'INTERNAL_ERROR', message: `${operationName} failed (${op.status})` });
}

async function writeFile(bus: NestosAppBusClient, path: string, content: string, ifRevision?: string) {
  const input = { path, content, ifRevision };
  const maxEncodedBytes = 64 + 6 * (path.length + content.length + (ifRevision?.length ?? 0));
  if (maxEncodedBytes > MAX_BODY_BYTES && new TextEncoder().encode(JSON.stringify(input)).length > MAX_BODY_BYTES) return;
  const operationId = createUuidV4();
  try {
    return unwrapCommandResult(await bus.command('files.write', input, { operationId }), 'files.write');
  } catch (error) {
    if (!(error instanceof BusError)) throw error;
    const code = error.details?.fsCode;
    throw Object.assign(new Error(error.message, {cause: error}), {
      code: typeof code === 'string' ? code : error.code, outcome: error.outcome,
      operationId: error.operationId ?? operationId, requestId: error.requestId,
    });
  }
}

function restoreRoomFailure(error: unknown): never {
  const failure = error as Partial<BusError> | undefined;
  const code = failure?.details?.roomCode;
  if (typeof code !== 'string' || !/^ROOM_[A-Z0-9_]{1,64}$/.test(code)) throw error;
  throw Object.assign(new Error(code, {cause: error}), {code, outcome: failure?.outcome,
    operationId: failure?.operationId, requestId: failure?.requestId});
}

/**
 * Overlays stateless ApplicationBackend endpoints (Rooms + idempotent commands) onto AppBus.
 * Deliberately avoids splitting small startup read queries that are already coalesced by QueryBatcher.
 */
export function overlayAppBusBackend(
  backend: ApplicationBackend,
  bus: NestosAppBusClient,
  events = appBusApplicationEvents(bus),
): ApplicationBackend {
  const overrides: Partial<ApplicationBackend> = {
    events,
    assistantOverview: () => bus.request('assistant.overview', {}),
    mailView: async () => appBusMailClient(bus),
    readStatelessFile: (path, signal) => bus.request('files.read', { path }, { signal, deadlineMs: 1500 }),
    writeStatelessFile: (path, content, ifRevision) => writeFile(bus, path, content, ifRevision),
    listRooms: projectId => bus.request('rooms.list', {projectId}).catch(restoreRoomFailure),
    roomTargets: projectId => bus.request('rooms.targets', {projectId}).catch(restoreRoomFailure),
    roomMentions: request => bus.request('rooms.mentions', request).catch(restoreRoomFailure),
    previewRoomReferences: request => bus.request('rooms.previewReferences', request).catch(restoreRoomFailure),
    readRoom: request => bus.request('rooms.read', request).catch(restoreRoomFailure),
    changeRoom: request => {
      const operationId = request.operationId ?? createUuidV4();
      return bus.command('rooms.change', {...request, operationId}, {operationId})
        .then(op => unwrapCommandResult(op, 'rooms.change')).catch(restoreRoomFailure);
    },
    writeUiDocuments: appBusUiDocuments(bus).writeUiDocuments,
    setPinnedWindow: backend.setPinnedWindow
      ? async (change) => {
          const op = await bus.command('pinnedWindows.set', change, { operationId: createUuidV4() });
          unwrapCommandResult(op, 'pinnedWindows.set');
        }
      : undefined,
    saveAgentProjectScope: async (id, scope) => {
      const op = await bus.command(
        'agentProjectScopes.save',
        { id, scope },
        { operationId: createUuidV4() },
      );
      unwrapCommandResult(op, 'agentProjectScopes.save');
    },
    writeGameSave: backend.writeGameSave
      ? async (request) => {
          const op = await bus.command('gameSaves.write', request, { operationId: createUuidV4() });
          unwrapCommandResult(op, 'gameSaves.write');
        }
      : undefined,
    reportClientDiagnostic: backend.reportClientDiagnostic
      ? async (diagnostic: ClientDiagnostic) => {
          await bus.request('diagnostics.report', diagnostic as ClientDiagnostic & Record<string, unknown>);
        }
      : undefined,
  };

  return new Proxy(backend, {
    get(target, key, receiver) {
      if (typeof key === 'string' && key in overrides) {
        const replacement = overrides[key as keyof ApplicationBackend];
        if (replacement !== undefined) return replacement;
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

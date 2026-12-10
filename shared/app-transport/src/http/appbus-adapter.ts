import {
  createAppBusClient,
  type AppBusClientOptions,
} from '@nestos/appbus/client';
import { BusError, createUuidV4, type Operation } from '@nestos/appbus/core';
import type { ApplicationBackend, ApplicationEvents, ApplicationServices, ClientDiagnostic, DocumentChatFile, DocumentChatFileChange, ProjectFileAccess } from '@nestos/app-contracts/services';
import { APPBUS_API_PREFIX, APPBUS_EVENT_RESOURCE, APPBUS_KANBAN_DECISION_QUERY, APPBUS_KANBAN_RESOURCE, APPBUS_MAIL_RESOURCE, APPBUS_NOTIFICATION_RESOURCE, NESTOS_APPBUS_CONTRACT, type NestosAppBusContract } from './appbus-contract';
import {APPBUS_PAGES} from './page-startup';
import {projectFileRequest} from './project-file-routes';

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
  return (input, init) => {
    if (typeof init?.body !== 'string' || typeof input !== 'string') return fetcher(input, init);
    const resource = appResource(input.slice(origin.length), init.body);
    if (resource) {
      const method = resource.method ?? 'GET';
      return method === 'GET' ? getResource(fetcher, origin + resource.path, init)
        : fetcher(origin + resource.path, {...init, method});
    }
    return fetcher(input, init);
  };
}

function getResource(fetcher: typeof fetch, url: string | URL, init: RequestInit) {
  const headers = new Headers(init.headers);
  headers.delete('content-type');
  return fetcher(url, {...init, headers, method: 'GET', body: undefined, cache: 'no-store'});
}

function appResource(route: string, body: string): {path: string; method?: 'POST' | 'PUT'} | undefined {
  const operation = route.slice((APPBUS_API_PREFIX + '/bus/').length);
  const projectFile = projectFileRequest(operation, body);
  if (projectFile) return projectFile;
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
  if (operation === 'query/mail.sourceConfigs') return {path: APPBUS_MAIL_RESOURCE + '/source-configs'};
  if (operation === 'command/mail.markRead') return {path: APPBUS_MAIL_RESOURCE + '/read-status', method: 'PUT'};
  if (operation === 'command/mail.setThreadsRead') return {path: APPBUS_MAIL_RESOURCE + '/read-status/batch', method: 'PUT'};
  if (operation === 'command/mail.setThreadsArchived') return {path: APPBUS_MAIL_RESOURCE + '/archive', method: 'PUT'};
  if (operation === 'command/mail.setThreadsPinned') return {path: APPBUS_MAIL_RESOURCE + '/pin', method: 'PUT'};
  if (operation === 'command/mail.moveThreads') return {path: APPBUS_MAIL_RESOURCE + '/folder-assignment', method: 'PUT'};
  if (operation === 'command/mail.createFolder') return {path: APPBUS_MAIL_RESOURCE + '/folders', method: 'POST'};
  if (operation === 'command/mail.deleteFolder') return {path: APPBUS_MAIL_RESOURCE + '/folders/delete', method: 'POST'};
  if (operation === 'command/mail.deleteThreads') return {path: APPBUS_MAIL_RESOURCE + '/delete', method: 'POST'};
  if (operation === 'command/mail.saveSourceConfig') return {path: APPBUS_MAIL_RESOURCE + '/source-configs', method: 'PUT'};
  if (operation === 'command/mail.deleteSourceConfig') return {path: APPBUS_MAIL_RESOURCE + '/source-configs/delete', method: 'POST'};
  if (operation === 'command/mail.requestMessageRefresh') return {path: APPBUS_MAIL_RESOURCE + '/message-refresh', method: 'POST'};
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
  async function run<T>(key: string, submit: (operationId: string) => Promise<Operation<T>>, explicitId?: string): Promise<T> {
    const operationId = explicitId || createUuidV4();
    try {return unwrapCommandResult(await submit(operationId), key);}
    catch (error) {throw mapDomainError(error, operationId);}
  }
  return {
    queryMail: query => bus.request('mail.list', query ?? {}).catch(error => {throw mapDomainError(error);}),
    readThread: query => bus.request('mail.thread', query).catch(error => {throw mapDomainError(error);}),
    confirmThreadRead: async input => {await run('mail.markRead', operationId => bus.command('mail.markRead', input, {operationId}));},
    setThreadsRead: ({operationId, ...input}) => run('mail.setThreadsRead', id => bus.command('mail.setThreadsRead', input, {operationId: id}), operationId),
    setThreadsArchived: ({operationId, ...input}) => run('mail.setThreadsArchived', id => bus.command('mail.setThreadsArchived', input, {operationId: id}), operationId),
    setThreadsPinned: ({operationId, ...input}) => run('mail.setThreadsPinned', id => bus.command('mail.setThreadsPinned', input, {operationId: id}), operationId),
    moveThreadsToFolder: ({operationId, ...input}) => run('mail.moveThreads', id => bus.command('mail.moveThreads', input, {operationId: id}), operationId),
    createFolder: ({operationId, ...input}) => run('mail.createFolder', id => bus.command('mail.createFolder', input, {operationId: id}), operationId),
    deleteFolder: async ({operationId, ...input}) => {await run('mail.deleteFolder', id => bus.command('mail.deleteFolder', input, {operationId: id}), operationId);},
    deleteThreads: ({operationId, ...input}) => run('mail.deleteThreads', id => bus.command('mail.deleteThreads', input, {operationId: id}), operationId),
    listSourceConfigs: () => bus.request('mail.sourceConfigs', {}).catch(error => {throw mapDomainError(error);}),
    saveSourceConfig: ({operationId, ...input}) => run('mail.saveSourceConfig', id => bus.command('mail.saveSourceConfig', input, {operationId: id}), operationId),
    deleteSourceConfig: async ({operationId, ...input}) => {await run('mail.deleteSourceConfig', id => bus.command('mail.deleteSourceConfig', input, {operationId: id}), operationId);},
    async requestMessageRefresh({operationId, ...input}) {
      await run('mail.requestMessageRefresh', id => bus.command('mail.requestMessageRefresh', input, {operationId: id}), operationId);
    },
    refreshMail: async () => {await run('mail.refresh', operationId => bus.command('mail.refresh', {}, {operationId}));},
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

function restoreRoomFailure(error: unknown): never {
  const failure = error as Partial<BusError> | undefined;
  const code = failure?.details?.roomCode;
  if (typeof code !== 'string' || !/^ROOM_[A-Z0-9_]{1,64}$/.test(code)) throw error;
  throw Object.assign(new Error(code, {cause: error}), {code, outcome: failure?.outcome,
    operationId: failure?.operationId, requestId: failure?.requestId});
}

async function reconcileRoomChange(bus: NestosAppBusClient, scope: Pick<Parameters<NonNullable<ApplicationBackend['changeRoom']>>[0],
    'projectId' | 'roomId' | 'operationId'>, error: unknown) {
  if ((error as Partial<BusError> | undefined)?.outcome === 'unknown') {
    const room = await bus.request('rooms.read', scope).catch(() => undefined);
    if (room?.operationAccepted) return room;
  }
  return restoreRoomFailure(error);
}

function encodeFileBytes(value: ArrayBuffer): string {
  const bytes = new Uint8Array(value);
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 24576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24576))));
  }
  return parts.join('');
}

function restoreFileError(error: unknown, operationId?: string): never {
  const failure = error as Partial<BusError> | undefined;
  const code = failure?.details?.fsCode;
  if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) throw error;
  throw Object.assign(new Error(failure?.message ?? `File operation failed (${code})`, {cause: error}), {code, details: failure?.details,
    outcome: failure?.outcome, operationId: failure?.operationId ?? operationId, requestId: failure?.requestId, httpStatus: failure?.httpStatus});
}

function projectDocumentChat(path: string, bus: NestosAppBusClient, events: ApplicationEvents): DocumentChatFile {
  const observers = new Set<() => void>();
  async function change(action: DocumentChatFileChange) {
    try {
      const operation = await bus.command('projectDocumentChat.change', {path, change: action}, {operationId: createUuidV4()});
      return unwrapCommandResult(operation, 'Document chat action')!;
    } catch (error) {restoreFileError(error);}
  }
  return {
    get: (anchorId, includeResponse) => bus.request('projectDocumentChat.read', {path, anchorId, includeResponse}).catch(restoreFileError),
    create: (anchorId, selection, prompt) => change({kind: 'create', anchorId, selection, prompt}),
    reserve: (anchorId, submissionId) => change({kind: 'reserve', anchorId, submissionId}),
    async prepare(anchorId, request) {await change({kind: 'prepare', anchorId, request});},
    bind: (anchorId, request) => change({kind: 'bind', anchorId, request}),
    async reconcile(anchorIds) {await change({kind: 'reconcile', anchorIds});},
    subscribe(listener) {
      const stop = events.onChange(listener);
      observers.add(stop);
      return () => {if (observers.delete(stop)) stop();};
    },
    async dispose() {for (const stop of observers) stop(); observers.clear();},
  };
}

export function appBusProjectFiles(bus: NestosAppBusClient): ProjectFileAccess {
  async function command<T>(submit: (operationId: string) => Promise<Operation<T>>, operationId = createUuidV4()) {
    try {return unwrapCommandResult(await submit(operationId), 'Project file operation');}
    catch (error) {restoreFileError(error, operationId);}
  }
  const deleteAssets: ProjectFileAccess['deleteAssets'] = async (path, names, id) => {
    await command(operationId => bus.command('projectFiles.deleteAssets', {path, names}, {operationId}), id);
  };
  return {
    read: (path, signal, options) => bus.request('projectFiles.read', {path, includeEntries: options?.includeEntries, includeReadingPosition: options?.includeReadingPosition}, {signal}).catch(restoreFileError),
    stat: (path, signal) => bus.request('projectFiles.stat', {path}, {signal}).catch(restoreFileError),
    readBytes: (path, {offset, length, signal} = {}) =>
      bus.request('projectFiles.readBytes', {path, offset, length}, {signal}).then(value => value.data).catch(restoreFileError),
    write: (path, content, ifRevision, id, encoding) =>
      command(operationId => bus.command('projectFiles.write', {path, content, ifRevision, encoding}, {operationId}), id),
    async saveReadingPosition(path, line, id) {
      await command(operationId => bus.command('projectFiles.saveReadingPosition', {path, line}, {operationId}), id);
    },
    rename: (path, title, id) =>
      command(operationId => bus.command('projectFiles.rename', {path, title}, {operationId}), id),
    async delete(path, id) {await command(operationId => bus.command('projectFiles.delete', {path}, {operationId}), id);},
    listAssets: (path, signal) => bus.request('projectFiles.listAssets', {path}, {signal}).catch(restoreFileError),
    readAsset: (path, name, signal) =>
      bus.request('projectFiles.readAsset', {path, name}, {signal}).then(value => value?.data ?? null).catch(restoreFileError),
    writeAsset: (path, name, content, id) =>
      command(operationId => bus.command('projectFiles.writeAsset', {path, name, data: encodeFileBytes(content)}, {operationId}), id),
    deleteAssets,
    deleteAsset: (path, name, id) => deleteAssets(path, [name], id),
    pruneUnusedAssets: (path, id) =>
      command(operationId => bus.command('projectFiles.pruneUnusedAssets', {path}, {operationId}), id).then(value => value.count),
    readImage: (path, reference, signal) => bus.request('projectFiles.readImage', {path, reference}, {signal})
      .catch(restoreFileError),
  };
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
    projectFiles: appBusProjectFiles(bus),
    projectDocumentChat: path => projectDocumentChat(path, bus, events),
    resolveProjectSystemPath: (projectId, path, operationId) => bus.request('projectFiles.resolveSystemPath', {projectId, path, operationId})
      .catch(error => {
        const pathCode = error instanceof BusError && error.details?.pathCode;
        if (typeof pathCode === 'string') throw Object.assign(new Error(error.message, {cause: error}), {code: pathCode});
        restoreFileError(error);
      }),
    assistantOverview: () => bus.request('assistant.overview', {}),
    mailView: async () => appBusMailClient(bus),
    readProjectTags: projectIds => bus.request('tags.read', projectIds ? {projectIds} : {}),
    mutateProjectTags: mutation => bus.command('tags.mutate', {mutation}, {operationId: createUuidV4()})
      .then(op => unwrapCommandResult(op, 'tags.mutate')),
    ...(backend.swarmsAvailable !== false && {
      listRooms: projectId => bus.request('rooms.list', {projectId}).catch(restoreRoomFailure),
      roomTargets: projectId => bus.request('rooms.targets', {projectId}).catch(restoreRoomFailure),
      roomMentions: request => bus.request('rooms.mentions', request).catch(restoreRoomFailure),
      previewRoomReferences: request => bus.request('rooms.previewReferences', request).catch(restoreRoomFailure),
      readRoom: request => bus.request('rooms.read', request).catch(restoreRoomFailure),
      roomWorkflows: {
        inspectSession: request => bus.request('roomWorkflows.inspectSession', request),
        previewRevision: request => bus.request('roomWorkflows.previewRevision', request),
        previewAppend: request => bus.request('roomWorkflows.previewAppend', request),
        readSnapshot: request => bus.request('roomWorkflows.readSnapshot', request),
        readSource: request => bus.request('roomWorkflows.readSource', request),
        listRuns: request => bus.request('roomWorkflows.listRuns', request),
        preview: request => bus.request('roomWorkflows.preview', request),
        readBranch: request => bus.request('roomWorkflows.readBranch', request),
        readEntries: request => bus.request('roomWorkflows.readEntries', request),
        fetchBlobLines: request => bus.request('roomWorkflows.fetchBlobLines', request),
        listAudit: request => bus.request('roomWorkflows.listAudit', request),
        readAudit: request => bus.request('roomWorkflows.readAudit', request),
        change: request => bus.command('roomWorkflows.change', request, {operationId: request.operationId})
          .then(op => unwrapCommandResult(op, 'roomWorkflows.change')),
      },
      roomChains: request => bus.request('roomChains.read', request).catch(restoreRoomFailure),
      changeRoomChain: request => bus.command('roomChains.change', request, {operationId: request.operationId})
        .then(op => unwrapCommandResult(op, 'roomChains.change')).catch(restoreRoomFailure),
      changeRoom: request => {
        const operationId = request.operationId ?? createUuidV4();
        return bus.command('rooms.change', {...request, operationId}, {operationId})
          .then(op => unwrapCommandResult(op, 'rooms.change'))
          .catch(error => reconcileRoomChange(bus, {projectId: request.projectId, roomId: request.roomId, operationId}, error));
      },
    }),
    discussionGroups: request => bus.request('discussionGroups.read', request).catch(restoreRoomFailure),
    changeDiscussionGroup: request => bus.command('discussionGroups.change', request, {operationId: request.operationId})
      .then(op => unwrapCommandResult(op, 'discussionGroups.change')).catch(restoreRoomFailure),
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

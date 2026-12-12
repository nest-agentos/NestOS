import {
  createAppBusClient,
  type AppBusClientOptions,
} from '@nestos/appbus/client';
import { BusError, createUuidV4 } from '@nestos/appbus/core';
import type { ApplicationClient, ApplicationBackend, ApplicationEvents, ApplicationServices, ClientDiagnostic, DocumentChatFile, DocumentChatFileChange, ProjectFileAccess } from '@nestos/app-contracts/services';
import {APPBUS_API_PREFIX, NESTOS_APPBUS_CONTRACT, type NestosAppBusContract} from './appbus-contract';
import {kanbanModule} from './contracts/kanban';
import {mailModule} from './contracts/mail';
import {projectFilesModule} from './contracts/projectFiles';
import {roomWorkflowsModule} from './contracts/roomWorkflows';
import {appRoutes} from './appbus-routes';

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
    fetchImpl: options.fetcher,
    routes: appRoutes,
    durableIdempotencyReady: false,
    isVisible: options.isVisible,
    onEventStateChange: options.onEventStateChange,
    logger: options.logger,
  });
}

export function appBusApplicationEvents(bus: NestosAppBusClient,
    onConnected: (listener: () => void) => () => void = () => () => {}): ApplicationEvents {
  const reads = bus.readScope();
  return {
    ...appBusEventFeed(bus, onConnected),
    listNotifications: limit => bus.request('notifications.list', {limit}),
    notificationSummary: () => reads.request('notifications.summary', {}, {share: 'inflight'}),
    async setNotificationRead(eventId, read) {
      const operationId = createUuidV4();
      try {await bus.execute('notifications.setRead', {eventId, read}, {operationId});}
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
      const sub = bus.subscribe('application.changed', listener, {scopes: ['application'], onResync: listener,
        onReady: listener, onReconnect: listener});
      return Object.assign(() => {sub.close(); stop();}, {ready: sub.ready});
    },
  };
}

export function overlayAppBusKanban(kanban: NonNullable<ApplicationServices['kanban']>, bus: NestosAppBusClient) {
  const api = bus.bind(kanbanModule);
  return new Proxy(kanban, {get(target, key) {
    if (key === 'taskSnapshot')
      return (boardId: string, itemId: string, options?: Parameters<NonNullable<typeof target.taskSnapshot>>[2]) =>
        api.taskSnapshot({boardId, itemId, options}).catch(error => {throw mapDomainError(error);});
    if (key === 'decisionSnapshot')
      return (boardId: string, query?: Parameters<NonNullable<typeof target.decisionSnapshot>>[1]) =>
        api.decisionSnapshot({boardId, query}).catch(error => {throw mapDomainError(error);});
    if (key === 'execute') return async (boardId: string, request: Parameters<typeof target.execute>[1]) => {
      try {
        return await api.execute({boardId, request});
      } catch (error) {
        throw mapDomainError(error, request.operationId);
      }
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}

function mapDomainError(error: unknown, operationId?: string): unknown {
  if (error instanceof BusError && error.domainCode)
    return Object.assign(new Error(error.message, {cause: error}), {code: error.domainCode,
      outcome: error.outcome, operationId: error.operationId ?? operationId, requestId: error.requestId});
  return error;
}

export function appBusMailClient(bus: NestosAppBusClient): Awaited<ReturnType<ApplicationBackend['mailView']>> {
  const scope = bus.scope();
  const mail = bus.bind(mailModule, scope);
  async function run<T>(pending: Promise<T>, operationId?: string) {
    try {return await pending;}
    catch (error) {throw mapDomainError(error, operationId);}
  }
  return {
    queryMail: query => mail.list(query ?? {}).catch(error => {throw mapDomainError(error);}),
    readThread: query => mail.thread(query).catch(error => {throw mapDomainError(error);}),
    confirmThreadRead: async input => {await run(mail.markRead(input));},
    setThreadsRead: ({operationId, ...input}) => run(mail.setThreadsRead(input, {operationId}), operationId),
    setThreadsArchived: ({operationId, ...input}) => run(mail.setThreadsArchived(input, {operationId}), operationId),
    setThreadsPinned: ({operationId, ...input}) => run(mail.setThreadsPinned(input, {operationId}), operationId),
    moveThreadsToFolder: ({operationId, ...input}) => run(mail.moveThreads(input, {operationId}), operationId),
    createFolder: ({operationId, ...input}) => run(mail.createFolder(input, {operationId}), operationId),
    deleteFolder: async ({operationId, ...input}) => {await run(mail.deleteFolder(input, {operationId}), operationId);},
    deleteThreads: ({operationId, ...input}) => run(mail.deleteThreads(input, {operationId}), operationId),
    listSourceConfigs: () => mail.sourceConfigs({}).catch(error => {throw mapDomainError(error);}),
    saveSourceConfig: ({operationId, ...input}) => run(mail.saveSourceConfig(input, {operationId}), operationId),
    deleteSourceConfig: async ({operationId, ...input}) => {await run(mail.deleteSourceConfig(input, {operationId}), operationId);},
    async requestMessageRefresh({operationId, ...input}) {
      await run(mail.requestMessageRefresh(input, {operationId}), operationId);
    },
    refreshMail: async () => {await run(mail.refresh({}));},
    dispose: async () => scope.close(),
  };
}

export function appBusUiDocuments(bus: NestosAppBusClient): Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'> {
  return {
    readUiDocuments: names => bus.request('uiDocuments.read', {names}),
    async writeUiDocuments(documents) {
      await bus.execute('uiDocuments.write', {documents}, {operationId: createUuidV4()});
    },
  };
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
      return (await bus.execute('projectDocumentChat.change', {path, change: action}))!;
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
  const files = bus.bind(projectFilesModule);
  async function command<T>(pending: Promise<T>, operationId?: string) {
    try {return await pending;}
    catch (error) {restoreFileError(error, operationId);}
  }
  const deleteAssets: ProjectFileAccess['deleteAssets'] = async (path, names, id) => {
    await command(files.deleteAssets({path, names}, {operationId: id}), id);
  };
  return {
    read: (path, signal, options) => files.read({path, includeEntries: options?.includeEntries, includeReadingPosition: options?.includeReadingPosition}, {signal}).catch(restoreFileError),
    stat: (path, signal) => files.stat({path}, {signal}).catch(restoreFileError),
    readBytes: (path, {offset, length, signal} = {}) =>
      files.readBytes({path, offset, length}, {signal}).then(value => value.data).catch(restoreFileError),
    write: (path, content, ifRevision, id, encoding) =>
      command(files.write({path, content, ifRevision, encoding}, {operationId: id}), id),
    async saveReadingPosition(path, line, id) {
      await command(files.saveReadingPosition({path, line}, {operationId: id}), id);
    },
    rename: (path, title, id) =>
      command(files.rename({path, title}, {operationId: id}), id),
    async delete(path, id) {await command(files.delete({path}, {operationId: id}), id);},
    listAssets: (path, signal) => files.listAssets({path}, {signal}).catch(restoreFileError),
    readAsset: (path, name, signal) =>
      files.readAsset({path, name}, {signal}).then(value => value?.data ?? null).catch(restoreFileError),
    writeAsset: (path, name, content, id) =>
      command(files.writeAsset({path, name, data: content}, {operationId: id}), id),
    deleteAssets,
    deleteAsset: (path, name, id) => deleteAssets(path, [name], id),
    pruneUnusedAssets: (path, id) =>
      command(files.pruneUnusedAssets({path}, {operationId: id}), id).then(value => value.count),
    readImage: (path, reference, signal) => files.readImage({path, reference}, {signal})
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
  const files = bus.bind(projectFilesModule);
  const overrides: Partial<ApplicationBackend> = {
    events,
    projectFiles: appBusProjectFiles(bus),
    projectDocumentChat: path => projectDocumentChat(path, bus, events),
    resolveProjectSystemPath: (projectId, path, operationId) => files.resolveSystemPath({projectId, path, operationId})
      .catch(error => {
        const pathCode = error instanceof BusError && error.details?.pathCode;
        if (typeof pathCode === 'string') throw Object.assign(new Error(error.message, {cause: error}), {code: pathCode});
        restoreFileError(error);
      }),
    assistantOverview: () => bus.request('assistant.overview', {}),
    mailView: async () => appBusMailClient(bus),
    readProjectTags: projectIds => bus.request('tags.read', projectIds ? {projectIds} : {}),
    mutateProjectTags: mutation => bus.execute('tags.mutate', {mutation}, {operationId: createUuidV4()}),
    ...(backend.swarmsAvailable !== false && {
      listRooms: projectId => bus.request('rooms.list', {projectId}).catch(restoreRoomFailure),
      roomTargets: projectId => bus.request('rooms.targets', {projectId}).catch(restoreRoomFailure),
      roomMentions: request => bus.request('rooms.mentions', request).catch(restoreRoomFailure),
      previewRoomReferences: request => bus.request('rooms.previewReferences', request).catch(restoreRoomFailure),
      readRoom: request => bus.request('rooms.read', request).catch(restoreRoomFailure),
      roomWorkflows: bus.bind(roomWorkflowsModule),
      roomChains: request => bus.request('roomChains.read', request).catch(restoreRoomFailure),
      changeRoomChain: request => bus.execute('roomChains.change', request, {operationId: request.operationId}).catch(restoreRoomFailure),
      changeRoom: request => {
        const operationId = request.operationId ?? createUuidV4();
        return bus.execute('rooms.change', {...request, operationId}, {operationId})
          .catch(error => reconcileRoomChange(bus, {projectId: request.projectId, roomId: request.roomId, operationId}, error));
      },
    }),
    discussionGroups: request => bus.request('discussionGroups.read', request).catch(restoreRoomFailure),
    changeDiscussionGroup: request => bus.execute('discussionGroups.change', request, {operationId: request.operationId}).catch(restoreRoomFailure),
    writeUiDocuments: appBusUiDocuments(bus).writeUiDocuments,
    setPinnedWindow: backend.setPinnedWindow
      ? async (change) => {
          await bus.execute('pinnedWindows.set', change, { operationId: createUuidV4() });
        }
      : undefined,
    saveAgentProjectScope: async (id, scope) => {
      await bus.execute(
        'agentProjectScopes.save',
        { id, scope },
        { operationId: createUuidV4() },
      );
    },
    writeGameSave: backend.writeGameSave
      ? async (request) => {
          await bus.execute('gameSaves.write', request, { operationId: createUuidV4() });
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

export function attachAppBus<T extends ApplicationClient>(root: T, bus: NestosAppBusClient, mode: 'workbench' | 'events') {
  const events = appBusApplicationEvents(bus);
  const kanban = root.services.kanban;
  const backend = mode === 'workbench' ? overlayAppBusBackend(root.backend,bus,events)
    : new Proxy(root.backend, {get: (target,key) => key === 'events' ? events : Reflect.get(target,key)});
  return {...root, backend, applicationEventSource: events,
    services: kanban ? {...root.services, kanban: overlayAppBusKanban(kanban,bus)} : root.services};
}

import {
  createAppBusClient,
  type AppBusClientOptions,
} from '@nestos/appbus/client';
import { BusError, createUuidV4, type Operation } from '@nestos/appbus/core';
import type { ApplicationBackend, ClientDiagnostic } from '@nestos/app-contracts/services';
import { APPBUS_API_PREFIX, NESTOS_APPBUS_CONTRACT, type NestosAppBusContract } from './appbus-contract';

export type NestosAppBusClient = ReturnType<typeof createAppBusClient<NestosAppBusContract>>;

export interface CreateNestosAppBusOptions {
  baseUrl?: string;
  fetcher: typeof fetch;
  isVisible?: () => boolean;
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
    isVisible: options.isVisible,
    onEventStateChange: options.onEventStateChange,
  });
}

function unwrapCommandResult<T>(op: Operation<T>, operationName: string): T {
  if (op.status === 'succeeded') {
    return op.result as T;
  }
  if (op.status === 'unknown') {
    throw Object.assign(
      new Error(op.error?.message ?? `${operationName} outcome is unknown`),
      { code: op.error?.code ?? 'CONNECTION_LOST', outcome: 'unknown', operationId: op.operationId },
    );
  }
  throw op.error ?? new BusError({ code: 'INTERNAL_ERROR', message: `${operationName} failed (${op.status})` });
}

/**
 * Overlays stateless ApplicationBackend endpoints (Rooms + idempotent commands) onto AppBus.
 * Deliberately avoids splitting small startup read queries that are already coalesced by QueryBatcher.
 */
export function overlayAppBusBackend(
  backend: ApplicationBackend,
  bus: NestosAppBusClient,
): ApplicationBackend {
  const overrides: Partial<ApplicationBackend> = {
    readStatelessFile: (path, signal) => bus.request('files.read', { path }, { signal }),
    listRooms: backend.listRooms
      ? (projectId) => bus.request('rooms.list', { projectId })
      : undefined,
    roomTargets: backend.roomTargets
      ? (projectId) => bus.request('rooms.targets', { projectId })
      : undefined,
    roomMentions: backend.roomMentions
      ? (request) => bus.request('rooms.mentions', request)
      : undefined,
    previewRoomReferences: backend.previewRoomReferences
      ? (request) => bus.request('rooms.previewReferences', request)
      : undefined,
    readRoom: backend.readRoom
      ? (request) => bus.request('rooms.read', request)
      : undefined,
    changeRoom: backend.changeRoom
      ? async (request) => {
          const opId = (request as { operationId?: string }).operationId ?? createUuidV4();
          const op = await bus.command('rooms.change', request, { operationId: opId });
          return unwrapCommandResult(op, 'rooms.change');
        }
      : undefined,
    writeUiDocuments: async (documents) => {
      const op = await bus.command('uiDocuments.write', { documents }, { operationId: createUuidV4() });
      unwrapCommandResult(op, 'uiDocuments.write');
    },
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

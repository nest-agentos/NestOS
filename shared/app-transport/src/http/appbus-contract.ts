import {
  APPBUS_PROTOCOL_VERSION,
  createSchema,
  type Contract,
} from '@nestos/appbus/core';
import type {
  ApplicationBackend,
  ApplicationEvents,
  ApplicationServices,
  ClientDiagnostic,
  StartupReadRequest,
  StartupReadResult,
} from '@nestos/app-contracts/services';
import type { ResourceChangePayload } from './resource-events';

function passThrough<T>() {
  return createSchema<T>((input) => input as T);
}

function objectSchema<T extends object>(label: string) {
  return createSchema<T>((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error(`Expected object for ${label}`);
    }
    return input as T;
  });
}

function emptyOrObjectSchema<T = Record<string, never>>() {
  return createSchema<T>((input) => {
    if (input === undefined || input === null) return {} as T;
    if (typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Expected object');
    }
    return input as T;
  });
}

export const APPBUS_API_PREFIX = '/api/v1';
export const APPBUS_FILE_RESOURCE = `${APPBUS_API_PREFIX}/bus/files`;
export const APPBUS_EVENT_RESOURCE = `${APPBUS_API_PREFIX}/bus/application-events`;
export const APPBUS_NOTIFICATION_RESOURCE = `${APPBUS_API_PREFIX}/bus/notifications`;
export const APPBUS_KANBAN_RESOURCE = `${APPBUS_API_PREFIX}/bus/kanban`;
export const APPBUS_KANBAN_DECISION_QUERY = `${APPBUS_KANBAN_RESOURCE}/decisions/query`;

type Kanban = NonNullable<ApplicationServices['kanban']>;
type TaskSnapshot = NonNullable<Kanban['taskSnapshot']>;
type DecisionSnapshot = NonNullable<Kanban['decisionSnapshot']>;
type Mail = Awaited<ReturnType<ApplicationBackend['mailView']>>;
export const APPBUS_MAIL_RESOURCE = `${APPBUS_API_PREFIX}/bus/mail`;

export const NESTOS_APPBUS_CONTRACT = {
  protocolVersion: APPBUS_PROTOCOL_VERSION,
  queries: {
    'pages.open': {
      input: objectSchema<{page: string; read: StartupReadRequest}>('pages.open'),
      output: passThrough<StartupReadResult>(),
      safeToRetry: true,
    },
    'mail.list': {
      input: emptyOrObjectSchema<NonNullable<Parameters<Mail['queryMail']>[0]>>(),
      output: passThrough<Awaited<ReturnType<Mail['queryMail']>>>(),
      safeToRetry: true,
    },
    'mail.thread': {
      input: objectSchema<Parameters<Mail['readThread']>[0]>('mail.thread'),
      output: passThrough<Awaited<ReturnType<Mail['readThread']>>>(),
      safeToRetry: true,
    },
    'applicationEvents.baseline': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['eventBaseline']>>>(),
      safeToRetry: true,
    },
    'applicationEvents.read': {
      input: objectSchema<{after: Parameters<ApplicationEvents['readEvents']>[0]; limit?: number; includeNotifications?: true}>('applicationEvents.read'),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['readEvents']>>>(),
      safeToRetry: true,
    },
    'notifications.summary': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationEvents['notificationSummary']>>>>(),
      safeToRetry: true,
    },
    'notifications.list': {
      input: objectSchema<{limit?: number}>('notifications.list'),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['listNotifications']>>>(),
      safeToRetry: true,
    },
    'kanban.taskSnapshot': {
      input: objectSchema<{boardId: string; itemId: string; options?: Parameters<TaskSnapshot>[2]}>('kanban.taskSnapshot'),
      output: passThrough<Awaited<ReturnType<TaskSnapshot>>>(),
      safeToRetry: true,
    },
    'kanban.decisionSnapshot': {
      input: objectSchema<{boardId: string; query?: Parameters<DecisionSnapshot>[1]}>('kanban.decisionSnapshot'),
      output: passThrough<Awaited<ReturnType<DecisionSnapshot>>>(),
      safeToRetry: true,
    },
    'files.read': {
      input: objectSchema<{ path: string }>('files.read'),
      output: passThrough<{
        path: string;
        content: string;
        revision?: string;
        size: number;
        mtime?: number;
      }>(),
      safeToRetry: true,
    },
    'sidebar.read': {
      input: objectSchema<{ path: string }>('sidebar.read'),
      output: passThrough<{
        path: string;
        entries: Array<{
          name: string;
          path: string;
          type: 'file' | 'directory';
          size?: number;
          mtime?: number;
        }>;
      }>(),
      safeToRetry: true,
    },
    'workbench.open': {
      input: objectSchema<{ path: string }>('workbench.open'),
      output: passThrough<{
        path: string;
        parentPath: string;
        sidebar: {
          path: string;
          entries: Array<{
            name: string;
            path: string;
            type: 'file' | 'directory';
            size?: number;
            mtime?: number;
          }>;
        };
        file?: {
          path: string;
          content: string;
          revision?: string;
          size: number;
          mtime?: number;
        };
      }>(),
      safeToRetry: true,
    },
    'rooms.list': {
      input: objectSchema<{ projectId: string }>('rooms.list'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['listRooms']>>>>(),
      safeToRetry: true,
    },
    'rooms.targets': {
      input: objectSchema<{ projectId: string }>('rooms.targets'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['roomTargets']>>>>(),
      safeToRetry: true,
    },
    'rooms.mentions': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['roomMentions']>>[0]>('rooms.mentions'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['roomMentions']>>>>(),
      safeToRetry: true,
    },
    'rooms.previewReferences': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['previewRoomReferences']>>[0]>('rooms.previewReferences'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['previewRoomReferences']>>>>(),
      safeToRetry: true,
    },
    'rooms.read': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['readRoom']>>[0]>('rooms.read'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['readRoom']>>>>(),
      safeToRetry: true,
    },
    'uiDocuments.read': {
      input: objectSchema<{ names: string[] }>('uiDocuments.read'),
      output: passThrough<Record<string, unknown>>(),
      safeToRetry: true,
    },
    'pinnedWindows.list': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['listPinnedWindows']>>>>(),
      safeToRetry: true,
    },
    'models.listText': {
      input: emptyOrObjectSchema<{ configuredConnectionsOnly?: true }>(),
      output: passThrough<Awaited<ReturnType<ApplicationBackend['listTextModels']>>>(),
      safeToRetry: true,
    },
    'studyPromptPresets.list': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<ApplicationBackend['studyPromptPresets']>>>(),
      safeToRetry: true,
    },
    'assistant.overview': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['assistantOverview']>>>>(),
      safeToRetry: true,
    },
    'agentProjectScopes.read': {
      input: objectSchema<{ ids: string[] }>('agentProjectScopes.read'),
      output: passThrough<Awaited<ReturnType<ApplicationBackend['readAgentProjectScopes']>>>(),
      safeToRetry: true,
    },
    'gameSaves.list': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['listGameSaves']>>[0]>('gameSaves.list'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['listGameSaves']>>>>(),
      safeToRetry: true,
    },
    'gameSaves.read': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['readGameSave']>>[0]>('gameSaves.read'),
      output: passThrough<unknown>(),
      safeToRetry: true,
    },
    'diagnostics.report': {
      input: objectSchema<ClientDiagnostic & Record<string, unknown>>('diagnostics.report'),
      output: passThrough<{ ok: boolean }>(),
      safeToRetry: false,
    },
  },
  commands: {
    'mail.markRead': {
      input: objectSchema<Parameters<Mail['confirmThreadRead']>[0]>('mail.markRead'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.refresh': {
      input: emptyOrObjectSchema(),
      output: passThrough<{ok: true}>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'kanban.execute': {
      input: objectSchema<{boardId: string; request: Parameters<Kanban['execute']>[1]}>('kanban.execute'),
      output: passThrough<Awaited<ReturnType<Kanban['execute']>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'files.write': {
      input: createSchema<{path: string; content: string; ifRevision?: string}>(input => {
        const value = input as {path?: unknown; content?: unknown; ifRevision?: unknown} | null;
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || typeof value.path !== 'string' || typeof value.content !== 'string'
          || (value.ifRevision !== undefined && typeof value.ifRevision !== 'string')) throw new Error('Invalid file write');
        return {path: value.path, content: value.content, ifRevision: value.ifRevision};
      }),
      output: passThrough<{revision?: string}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'files.delete': {
      input: objectSchema<{ path: string }>('files.delete'),
      output: passThrough<{ ok: boolean; path: string }>(),
      idempotency: 'L2_RECORD' as const,
    },
    'files.rename': {
      input: objectSchema<{ path: string; nextPath: string }>('files.rename'),
      output: passThrough<{ ok: boolean; path: string; nextPath: string }>(),
      idempotency: 'L2_RECORD' as const,
    },
    'rooms.change': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeRoom']>>[0]>('rooms.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeRoom']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'notifications.setRead': {
      input: objectSchema<{eventId: string; read: boolean}>('notifications.setRead'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'uiDocuments.write': {
      input: objectSchema<{ documents: Record<string, unknown> }>('uiDocuments.write'),
      output: passThrough<{ ok: boolean }>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'pinnedWindows.set': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['setPinnedWindow']>>[0]>('pinnedWindows.set'),
      output: passThrough<{ ok: boolean }>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'agentProjectScopes.save': {
      input: objectSchema<{
        id: string;
        scope: Parameters<ApplicationBackend['saveAgentProjectScope']>[1];
      }>('agentProjectScopes.save'),
      output: passThrough<{ ok: boolean }>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'gameSaves.write': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['writeGameSave']>>[0]>('gameSaves.write'),
      output: passThrough<{ ok: boolean }>(),
      idempotency: 'L1_CONFIG' as const,
    },
  },
  topics: {
    'resource.changed': {
      payload: passThrough<ResourceChangePayload>(),
      reliability: 'invalidation' as const,
    },
    'application.changed': {
      payload: passThrough<Record<string, unknown>>(),
      reliability: 'invalidation' as const,
    },
  },
  streams: {
    terminal: {
      input: objectSchema<{ data?: string; cols?: number; rows?: number }>('terminal.input'),
      output: passThrough<unknown>(),
      replayInputOnReconnect: false as const,
    },
  },
} satisfies Contract;

export type NestosAppBusContract = typeof NESTOS_APPBUS_CONTRACT;

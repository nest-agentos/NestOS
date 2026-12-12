import {HTTP_REQUEST_TIMEOUT_MS} from '../request-timeout';
import type {ApplicationBackend, ApplicationEvents, ClientDiagnostic, DocumentChatFile, DocumentChatFileChange, StartupReadRequest, StartupReadResult} from '@nestos/app-contracts/services';
import {passThrough, objectSchema, emptyOrObjectSchema} from './schema';

export const workbenchContract = {
  queries: {
    'projectDocumentChat.read': {
      input: objectSchema<{path: string; anchorId: string; includeResponse?: boolean}>('projectDocumentChat.read'),
      output: passThrough<Awaited<ReturnType<DocumentChatFile['get']>>>(),
      safeToRetry: false,
    },
    'pages.open': {
      deadlineMs: HTTP_REQUEST_TIMEOUT_MS,
      input: objectSchema<{page: string; read: StartupReadRequest}>('pages.open'),
      output: passThrough<StartupReadResult>(),
      safeToRetry: true,
    },
    'applicationEvents.baseline': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['eventBaseline']>>>(),
      safeToRetry: true, batchable: true, shareable: true,
    },
    'applicationEvents.read': {
      deadlineMs: HTTP_REQUEST_TIMEOUT_MS,
      input: objectSchema<{after: Parameters<ApplicationEvents['readEvents']>[0]; limit?: number; includeNotifications?: true}>('applicationEvents.read'),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['readEvents']>>>(),
      safeToRetry: true,
    },
    'notifications.summary': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationEvents['notificationSummary']>>>>(),
      safeToRetry: true, batchable: true, shareable: true,
    },
    'notifications.list': {
      input: objectSchema<{limit?: number}>('notifications.list'),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['listNotifications']>>>(),
      safeToRetry: true,
    },
    'tags.read': {
      input: objectSchema<{ projectIds?: string[] }>('tags.read'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['readProjectTags']>>>>(),
      safeToRetry: true, shareable: true,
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
      deadlineMs: HTTP_REQUEST_TIMEOUT_MS,
      input: objectSchema<ClientDiagnostic & Record<string, unknown>>('diagnostics.report'),
      output: passThrough<{ ok: boolean }>(),
      safeToRetry: false,
    },
  },
  commands: {
    'projectDocumentChat.change': {
      input: objectSchema<{path: string; change: DocumentChatFileChange}>('projectDocumentChat.change'),
      output: passThrough<Awaited<ReturnType<DocumentChatFile['create']>> | null>(),
      idempotency: 'L2_RECORD' as const,
    },
    'tags.mutate': {
      input: objectSchema<{ mutation: Parameters<NonNullable<ApplicationBackend['mutateProjectTags']>>[0] }>('tags.mutate'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['mutateProjectTags']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'notifications.setRead': {
      input: objectSchema<{eventId: string; read: boolean}>('notifications.setRead'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'uiDocuments.write': {
      deadlineMs: HTTP_REQUEST_TIMEOUT_MS,
      reconciliationTimeoutMs: HTTP_REQUEST_TIMEOUT_MS,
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
};

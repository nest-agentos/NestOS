import {HTTP_REQUEST_TIMEOUT_MS} from './request-timeout';
import {
  APPBUS_PROTOCOL_VERSION,
  createSchema,
  type Contract,
} from '@nestos/appbus/core';
import type {
  ApplicationBackend,
  ApplicationEvents,
  RoomWorkflowOperatorPort,
  ApplicationServices,
  ClientDiagnostic,
  DocumentChatFile,
  DocumentChatFileChange,
  ProjectFileAsset,
  ProjectFileRead,
  ProjectFileStat,
  ProjectFileTextEncoding,
  StartupReadRequest,
  StartupReadResult,
} from '@nestos/app-contracts/services';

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

function workflowMethod<K extends keyof RoomWorkflowOperatorPort>(name: K) {
  return {input: objectSchema<Parameters<RoomWorkflowOperatorPort[K]>[0]>('roomWorkflows.' + name),
    output: passThrough<Awaited<ReturnType<RoomWorkflowOperatorPort[K]>>>()};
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
export const APPBUS_EVENT_RESOURCE = `${APPBUS_API_PREFIX}/bus/application-events`;
export const APPBUS_NOTIFICATION_RESOURCE = `${APPBUS_API_PREFIX}/bus/notifications`;
export const APPBUS_KANBAN_RESOURCE = `${APPBUS_API_PREFIX}/bus/kanban`;
export const APPBUS_KANBAN_DECISION_QUERY = `${APPBUS_KANBAN_RESOURCE}/decisions/query`;

type Kanban = NonNullable<ApplicationServices['kanban']>;
type TaskSnapshot = NonNullable<Kanban['taskSnapshot']>;
type DecisionSnapshot = NonNullable<Kanban['decisionSnapshot']>;
type Mail = Awaited<ReturnType<ApplicationBackend['mailView']>>;
export const APPBUS_MAIL_RESOURCE = `${APPBUS_API_PREFIX}/bus/mail`;

type ProjectFilePath = {path: string};
type ProjectFileAssetPath = ProjectFilePath & {name: string};
type ProjectFileBytes = {data: ArrayBuffer};

export const NESTOS_APPBUS_CONTRACT = {
  protocolVersion: APPBUS_PROTOCOL_VERSION,
  queries: {
    'projectDocumentChat.read': {
      input: objectSchema<{path: string; anchorId: string; includeResponse?: boolean}>('projectDocumentChat.read'),
      output: passThrough<Awaited<ReturnType<DocumentChatFile['get']>>>(),
      safeToRetry: false,
    },
    'projectFiles.resolveSystemPath': {
      input: objectSchema<{projectId: string; path: string; operationId: string}>('projectFiles.resolveSystemPath'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['resolveProjectSystemPath']>>>>(),
      safeToRetry: true,
    },
    'pages.open': {
      deadlineMs: HTTP_REQUEST_TIMEOUT_MS,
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
    'mail.sourceConfigs': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['listSourceConfigs']>>>>(),
      safeToRetry: true,
    },
    'applicationEvents.baseline': {
      input: emptyOrObjectSchema(),
      output: passThrough<Awaited<ReturnType<ApplicationEvents['eventBaseline']>>>(),
      safeToRetry: true,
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
    'projectFiles.read': {
      input: objectSchema<ProjectFilePath & {includeEntries?: true; includeReadingPosition?: true}>('projectFiles.read'),
      output: passThrough<ProjectFileRead>(),
      safeToRetry: true,
    },
    'projectFiles.stat': {
      input: objectSchema<ProjectFilePath>('projectFiles.stat'),
      output: passThrough<ProjectFileStat>(),
      safeToRetry: true,
    },
    'projectFiles.readBytes': {
      input: objectSchema<ProjectFilePath & {offset?: number; length?: number}>('projectFiles.readBytes'),
      output: passThrough<ProjectFileBytes>(),
      safeToRetry: true,
    },
    'projectFiles.readAsset': {
      input: objectSchema<ProjectFileAssetPath>('projectFiles.readAsset'),
      output: passThrough<ProjectFileBytes | null>(),
      safeToRetry: true,
    },
    'projectFiles.listAssets': {
      input: objectSchema<ProjectFilePath>('projectFiles.listAssets'),
      output: passThrough<readonly ProjectFileAsset[]>(),
      safeToRetry: true,
    },
    'projectFiles.readImage': {
      input: objectSchema<ProjectFilePath & {reference: string}>('projectFiles.readImage'),
      output: passThrough<ProjectFileBytes & {mimeType: string}>(),
      safeToRetry: true,
    },
    'rooms.list': {
      input: objectSchema<{ projectId: string }>('rooms.list'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['listRooms']>>>>(),
      safeToRetry: true,
    },
    'tags.read': {
      input: objectSchema<{ projectIds?: string[] }>('tags.read'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['readProjectTags']>>>>(),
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
    'roomWorkflows.inspectSession': {...workflowMethod('inspectSession'),safeToRetry:true},
    'roomWorkflows.previewRevision': {...workflowMethod('previewRevision'), safeToRetry: true},
    'roomWorkflows.previewAppend': {...workflowMethod('previewAppend'), safeToRetry: true},
    'roomWorkflows.readSnapshot': {...workflowMethod('readSnapshot'), safeToRetry: true},
    'roomWorkflows.readSource': {...workflowMethod('readSource'), safeToRetry: true},
    'roomWorkflows.listRuns': {...workflowMethod('listRuns'), safeToRetry: true},
    'roomWorkflows.preview': {...workflowMethod('preview'), safeToRetry: true},
    'roomWorkflows.readBranch': {...workflowMethod('readBranch'), safeToRetry: true},
    'roomWorkflows.readEntries': {...workflowMethod('readEntries'), safeToRetry: true},
    'roomWorkflows.fetchBlobLines': {...workflowMethod('fetchBlobLines'), safeToRetry: true},
    'roomWorkflows.listAudit': {...workflowMethod('listAudit'), safeToRetry: true},
    'roomWorkflows.readAudit': {...workflowMethod('readAudit'), safeToRetry: true},
    'roomChains.read': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['roomChains']>>[0]>('roomChains.read'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['roomChains']>>>>(),
      safeToRetry: true,
    },
    'discussionGroups.read': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['discussionGroups']>>[0]>('discussionGroups.read'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['discussionGroups']>>>>(),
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
    'mail.markRead': {
      input: objectSchema<Parameters<Mail['confirmThreadRead']>[0]>('mail.markRead'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.setThreadsRead': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['setThreadsRead']>>[0], 'operationId'>>('mail.setThreadsRead'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['setThreadsRead']>>>>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.setThreadsArchived': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['setThreadsArchived']>>[0], 'operationId'>>('mail.setThreadsArchived'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['setThreadsArchived']>>>>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.setThreadsPinned': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['setThreadsPinned']>>[0], 'operationId'>>('mail.setThreadsPinned'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['setThreadsPinned']>>>>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.moveThreads': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['moveThreadsToFolder']>>[0], 'operationId'>>('mail.moveThreads'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['moveThreadsToFolder']>>>>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.createFolder': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['createFolder']>>[0], 'operationId'>>('mail.createFolder'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['createFolder']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'mail.deleteFolder': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['deleteFolder']>>[0], 'operationId'>>('mail.deleteFolder'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.deleteThreads': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['deleteThreads']>>[0], 'operationId'>>('mail.deleteThreads'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['deleteThreads']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'mail.saveSourceConfig': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['saveSourceConfig']>>[0], 'operationId'>>('mail.saveSourceConfig'),
      output: passThrough<Awaited<ReturnType<NonNullable<Mail['saveSourceConfig']>>>>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.deleteSourceConfig': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['deleteSourceConfig']>>[0], 'operationId'>>('mail.deleteSourceConfig'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L1_CONFIG' as const,
    },
    'mail.requestMessageRefresh': {
      input: objectSchema<Omit<Parameters<NonNullable<Mail['requestMessageRefresh']>>[0], 'operationId'>>('mail.requestMessageRefresh'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L2_RECORD' as const,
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
    'projectFiles.write': {
      input: objectSchema<ProjectFilePath & {content: string; ifRevision?: string; encoding?: ProjectFileTextEncoding}>('projectFiles.write'),
      output: passThrough<{revision?: string}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'projectFiles.saveReadingPosition': {
      input: objectSchema<ProjectFilePath & {line: number}>('projectFiles.saveReadingPosition'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'projectFiles.rename': {
      input: objectSchema<ProjectFilePath & {title: string}>('projectFiles.rename'),
      output: passThrough<{path: string; title: string}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'projectFiles.delete': {
      input: objectSchema<ProjectFilePath>('projectFiles.delete'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'projectFiles.writeAsset': {
      input: objectSchema<ProjectFileAssetPath & {data: string}>('projectFiles.writeAsset'),
      output: passThrough<{name: string}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'projectFiles.deleteAssets': {
      input: objectSchema<ProjectFilePath & {names: readonly string[]}>('projectFiles.deleteAssets'),
      output: passThrough<{ok: true}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'projectFiles.pruneUnusedAssets': {
      input: objectSchema<ProjectFilePath>('projectFiles.pruneUnusedAssets'),
      output: passThrough<{count: number}>(),
      idempotency: 'L2_RECORD' as const,
    },
    'rooms.change': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeRoom']>>[0]>('rooms.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeRoom']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'roomWorkflows.change': {...workflowMethod('change'), idempotency: 'L2_RECORD' as const},
    'roomChains.change': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeRoomChain']>>[0]>('roomChains.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeRoomChain']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'tags.mutate': {
      input: objectSchema<{ mutation: Parameters<NonNullable<ApplicationBackend['mutateProjectTags']>>[0] }>('tags.mutate'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['mutateProjectTags']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'discussionGroups.change': {
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeDiscussionGroup']>>[0]>('discussionGroups.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeDiscussionGroup']>>>>(),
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
  topics: {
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

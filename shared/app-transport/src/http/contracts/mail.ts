import {defineModule} from '@nestos/appbus/core';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {passThrough, objectSchema, emptyOrObjectSchema} from './schema';

type Mail = Awaited<ReturnType<ApplicationBackend['mailView']>>;

export const mailContract = {
  queries: {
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
      safeToRetry: true, shareable: true,
    },
  },
  commands: {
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
  },
};

export const mailModule = defineModule({name: 'mail',
  queries: {
    list: 'mail.list',
    thread: 'mail.thread',
    sourceConfigs: 'mail.sourceConfigs',
  },
  commands: {
    markRead: 'mail.markRead',
    setThreadsRead: 'mail.setThreadsRead',
    setThreadsArchived: 'mail.setThreadsArchived',
    setThreadsPinned: 'mail.setThreadsPinned',
    moveThreads: 'mail.moveThreads',
    createFolder: 'mail.createFolder',
    deleteFolder: 'mail.deleteFolder',
    deleteThreads: 'mail.deleteThreads',
    saveSourceConfig: 'mail.saveSourceConfig',
    deleteSourceConfig: 'mail.deleteSourceConfig',
    requestMessageRefresh: 'mail.requestMessageRefresh',
    refresh: 'mail.refresh',
  },
});

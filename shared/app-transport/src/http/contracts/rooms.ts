import type {ApplicationBackend} from '@nestos/app-contracts/services';
import {passThrough, objectSchema} from './schema';

export const roomsContract = {
  queries: {
    'rooms.list': {
      input: objectSchema<{ projectId: string }>('rooms.list'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['listRooms']>>>>(),
      safeToRetry: true, shareable: true,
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
  },
  commands: {
    'rooms.change': {
      operationId: (input: {operationId?: string}) => input.operationId,
      resource: (input: {projectId: string}) => ({kind: 'project', id: input.projectId}),
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeRoom']>>[0]>('rooms.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeRoom']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'roomChains.change': {
      operationId: (input: {operationId?: string}) => input.operationId,
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeRoomChain']>>[0]>('roomChains.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeRoomChain']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
    'discussionGroups.change': {
      operationId: (input: {operationId?: string}) => input.operationId,
      input: objectSchema<Parameters<NonNullable<ApplicationBackend['changeDiscussionGroup']>>[0]>('discussionGroups.change'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['changeDiscussionGroup']>>>>(),
      idempotency: 'L2_RECORD' as const,
    },
  },
};

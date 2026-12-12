import {defineModule} from '@nestos/appbus/core';
import type {ApplicationServices} from '@nestos/app-contracts/services';
import {passThrough, objectSchema} from './schema';

type Kanban = NonNullable<ApplicationServices['kanban']>;
type TaskSnapshot = NonNullable<Kanban['taskSnapshot']>;
type DecisionSnapshot = NonNullable<Kanban['decisionSnapshot']>;

export const kanbanContract = {
  queries: {
    'kanban.taskSnapshot': {
      input: objectSchema<{boardId: string; itemId: string; options?: Parameters<TaskSnapshot>[2]}>('kanban.taskSnapshot'),
      output: passThrough<Awaited<ReturnType<TaskSnapshot>>>(),
      safeToRetry: true, shareable: true,
    },
    'kanban.decisionSnapshot': {
      input: objectSchema<{boardId: string; query?: Parameters<DecisionSnapshot>[1]}>('kanban.decisionSnapshot'),
      output: passThrough<Awaited<ReturnType<DecisionSnapshot>>>(),
      safeToRetry: true,
    },
  },
  commands: {
    'kanban.execute': {
      operationId: (input: {request: {operationId: string}}) => input.request?.operationId,
      input: objectSchema<{boardId: string; request: Parameters<Kanban['execute']>[1]}>('kanban.execute'),
      output: passThrough<Awaited<ReturnType<Kanban['execute']>>>(),
      idempotency: 'L2_RECORD' as const,
    },
  },
};

export const kanbanModule = defineModule({name: 'kanban',
  queries: {
    taskSnapshot: 'kanban.taskSnapshot',
    decisionSnapshot: 'kanban.decisionSnapshot',
  },
  commands: {
    execute: 'kanban.execute',
  },
});

import {APPBUS_PROTOCOL_VERSION, type Contract} from '@nestos/appbus/core';
import {passThrough, objectSchema} from './contracts/schema';
import {workbenchContract} from './contracts/workbench';
import {projectFilesContract} from './contracts/projectFiles';
import {mailContract} from './contracts/mail';
import {kanbanContract} from './contracts/kanban';
import {roomsContract} from './contracts/rooms';
import {roomWorkflowsContract} from './contracts/roomWorkflows';

export const APPBUS_API_PREFIX = '/api/v1';
export const APPBUS_EVENT_RESOURCE = `${APPBUS_API_PREFIX}/bus/application-events`;
export const APPBUS_NOTIFICATION_RESOURCE = `${APPBUS_API_PREFIX}/bus/notifications`;
export const APPBUS_KANBAN_RESOURCE = `${APPBUS_API_PREFIX}/bus/kanban`;
export const APPBUS_KANBAN_DECISION_QUERY = `${APPBUS_KANBAN_RESOURCE}/decisions/query`;

export const APPBUS_MAIL_RESOURCE = `${APPBUS_API_PREFIX}/bus/mail`;

export const NESTOS_APPBUS_CONTRACT = {
  protocolVersion: APPBUS_PROTOCOL_VERSION,
  queries: {
    ...workbenchContract.queries,
    ...projectFilesContract.queries,
    ...mailContract.queries,
    ...kanbanContract.queries,
    ...roomsContract.queries,
    ...roomWorkflowsContract.queries,
  },
  commands: {
    ...workbenchContract.commands,
    ...projectFilesContract.commands,
    ...mailContract.commands,
    ...kanbanContract.commands,
    ...roomsContract.commands,
    ...roomWorkflowsContract.commands,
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

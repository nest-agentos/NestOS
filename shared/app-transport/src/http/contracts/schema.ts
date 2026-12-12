import {createSchema} from '@nestos/appbus/core';
import type {RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';

export function passThrough<T>() {
  return createSchema<T>((input) => input as T);
}

export function objectSchema<T extends object>(label: string) {
  return createSchema<T>((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error(`Expected object for ${label}`);
    }
    return input as T;
  });
}

export function workflowMethod<K extends keyof RoomWorkflowOperatorPort>(name: K) {
  return {input: objectSchema<Parameters<RoomWorkflowOperatorPort[K]>[0]>('roomWorkflows.' + name),
    output: passThrough<Awaited<ReturnType<RoomWorkflowOperatorPort[K]>>>()};
}

export function emptyOrObjectSchema<T = Record<string, never>>() {
  return createSchema<T>((input) => {
    if (input === undefined || input === null) return {} as T;
    if (typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Expected object');
    }
    return input as T;
  });
}

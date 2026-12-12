import {defineModule} from '@nestos/appbus/core';
import type {ApplicationBackend, ProjectFileAsset, ProjectFileRead, ProjectFileStat, ProjectFileTextEncoding} from '@nestos/app-contracts/services';
import {passThrough, objectSchema} from './schema';

type ProjectFilePath = {path: string};
type ProjectFileAssetPath = ProjectFilePath & {name: string};
type ProjectFileBytes = {data: ArrayBuffer};

export const projectFilesContract = {
  queries: {
    'projectFiles.resolveSystemPath': {
      input: objectSchema<{projectId: string; path: string; operationId: string}>('projectFiles.resolveSystemPath'),
      output: passThrough<Awaited<ReturnType<NonNullable<ApplicationBackend['resolveProjectSystemPath']>>>>(),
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
      safeToRetry: true, shareable: true,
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
  },
  commands: {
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
      input: objectSchema<ProjectFileAssetPath & {data: string | ArrayBuffer | Uint8Array}>('projectFiles.writeAsset'),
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
  },
};

export const projectFilesModule = defineModule({name: 'projectFiles',
  queries: {
    resolveSystemPath: 'projectFiles.resolveSystemPath',
    read: 'projectFiles.read',
    stat: 'projectFiles.stat',
    readBytes: 'projectFiles.readBytes',
    readAsset: 'projectFiles.readAsset',
    listAssets: 'projectFiles.listAssets',
    readImage: 'projectFiles.readImage',
  },
  commands: {
    write: 'projectFiles.write',
    saveReadingPosition: 'projectFiles.saveReadingPosition',
    rename: 'projectFiles.rename',
    delete: 'projectFiles.delete',
    writeAsset: 'projectFiles.writeAsset',
    deleteAssets: 'projectFiles.deleteAssets',
    pruneUnusedAssets: 'projectFiles.pruneUnusedAssets',
  },
});

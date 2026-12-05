import type { FileTextEncoding } from '@nestos/common';
import type { DirEntry, FSDirectoryNode, FSFileNode } from '@nestos/vfs-core';

export type ProjectFileTextEncoding = FileTextEncoding;

export interface ProjectFileStat {
    path: string;
    node: FSFileNode | FSDirectoryNode;
    readonly: boolean;
    assetSupport: boolean;
    storedAnchors?: boolean;
    revision?: string;
}

export type ProjectFileRead =
    | ProjectFileStat & {kind: 'text'; node: FSFileNode; content: string; encoding?: ProjectFileTextEncoding; readingLine?: number | null}
    | ProjectFileStat & {kind: 'binary' | 'large'; node: FSFileNode}
    | ProjectFileStat & {kind: 'directory'; node: FSDirectoryNode; entries?: readonly DirEntry[]};

/** Used by hosts that already own and have authorized the opened project file. */
export interface ProjectFileReadingPositions {
    read(projectId: string, path: string): Promise<number | null>;
    save(projectId: string, path: string, line: number): Promise<void>;
}

export interface ProjectFileRange {
    offset?: number;
    length?: number;
    signal?: AbortSignal;
}

export interface ProjectFileAsset {
    name: string;
    createdAt: number;
    size?: number;
}

/** A path is a canonical project browser path. This port does not own any remote handle. */
export interface ProjectFileAccess {
    read(path: string, signal?: AbortSignal, options?: {includeEntries?: true; includeReadingPosition?: true}): Promise<ProjectFileRead>;
    stat(path: string, signal?: AbortSignal): Promise<ProjectFileStat>;
    readBytes(path: string, options?: ProjectFileRange): Promise<ArrayBuffer>;
    write(path: string, content: string, revision?: string, operationId?: string, encoding?: ProjectFileTextEncoding): Promise<{revision?: string}>;
    saveReadingPosition?(path: string, line: number, operationId: string): Promise<void>;
    rename(path: string, title: string, operationId?: string): Promise<{path: string; title: string}>;
    delete(path: string, operationId?: string): Promise<void>;
    readAsset(path: string, name: string, signal?: AbortSignal): Promise<ArrayBuffer | null>;
    listAssets(path: string, signal?: AbortSignal): Promise<readonly ProjectFileAsset[]>;
    writeAsset(path: string, name: string, content: ArrayBuffer, operationId?: string): Promise<{name: string}>;
    deleteAsset(path: string, name: string, operationId?: string): Promise<void>;
    deleteAssets(path: string, names: readonly string[], operationId?: string): Promise<void>;
    pruneUnusedAssets(path: string, operationId?: string): Promise<number>;
    readImage(path: string, reference: string, signal?: AbortSignal): Promise<{data: ArrayBuffer; mimeType: string}>;
}

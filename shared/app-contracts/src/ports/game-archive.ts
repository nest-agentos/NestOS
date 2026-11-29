export interface GameArchiveFolderRequest {
    gameId: string;
    folder: string[];
    rootSegments?: readonly string[];
    operationId: string;
}

export interface GameArchiveListRequest extends GameArchiveFolderRequest { page: number }
export interface GameArchiveReadRequest extends GameArchiveFolderRequest { name: string }
export type GameArchiveWriteRequest = GameArchiveReadRequest & (
    {kind: 'directory'} | {kind: 'file'; value: unknown}
);

export interface GameArchiveEntry {
    name: string;
    kind: 'directory' | 'file';
    modifiedAt: number;
}

export interface GameArchivePage {
    entries: GameArchiveEntry[];
    page: number;
    pages: number;
}

import {createModuleLogger} from '@nestos/common';
import {FSError, type IVFSManager} from '@nestos/vfs-core';
import type {
    GameArchiveEntry, GameArchiveFolderRequest, GameArchiveListRequest, GameArchivePage, GameArchiveReadRequest, GameArchiveWriteRequest,
} from '@nestos/app-contracts/services';

const log = createModuleLogger('game-archive');
const pageSize = 12;
const maxBytes = 512 * 1024;
type Files = Awaited<ReturnType<IVFSManager['openFileSystem']>>['driver'];

function validName(name: unknown): name is string {
    return typeof name === 'string' && name.length <= 96 && !!name.trim() && name.trim() === name
        && !/^[._]|[\\/\u0000-\u001f\u007f]/u.test(name);
}

function invalid(): never {throw new FSError('EINVAL', 'GAME_ARCHIVE_INVALID_NAME');}

function path(request: GameArchiveFolderRequest): {root: string; folder: string} {
    const {gameId, folder, operationId} = request ?? {};
    if (typeof gameId !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(gameId) || gameId.length > 64
        || typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(operationId)
        || !Array.isArray(folder) || folder.length > 12 || !folder.every(validName)) invalid();
    const root = '/ui/game-saves/' + gameId;
    return {root, folder: [root, ...folder].join('/')};
}

export function listGameSaves(vfs: IVFSManager, request: GameArchiveListRequest): Promise<GameArchivePage> {
    return trace(request, 'list', async stats => {
        const directory = path(request);
        if (!Number.isSafeInteger(request.page) || request.page < 1) invalid();
        const {driver} = await vfs.openFileSystem('/etc');
        const rows = await readChildren(driver, directory.folder, directory.root);
        stats.scanned = rows.length;
        const entries = rows.flatMap(({name, type, modifiedAt}): GameArchiveEntry[] =>
            validName(name) && (type === 'directory' || type === 'file' && name.endsWith('.json'))
                ? [{name, kind: type, modifiedAt}] : []);
        entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const pages = Math.max(1, Math.ceil(entries.length / pageSize)), page = Math.min(request.page, pages);
        return {entries: entries.slice((page - 1) * pageSize, page * pageSize), page, pages};
    });
}

async function readChildren(driver: Files, folder: string, root: string) {
    try {return await driver.getChildren(folder, {fields: 'entry'});}
    catch (error) {
        if ((error as {code?: string})?.code === 'ENOENT' && folder === root) return [];
        throw error;
    }
}

export function readGameSave(vfs: IVFSManager, request: GameArchiveReadRequest): Promise<unknown> {
    return trace(request, 'read', async stats => {
        const directory = path(request);
        if (!validName(request.name) || !request.name.endsWith('.json')) invalid();
        const {driver} = await vfs.openFileSystem('/etc');
        const file = await driver.readContent(directory.folder + '/' + request.name, {encoding: 'binary', length: maxBytes + 1});
        stats.bytes = file.byteLength;
        if (file.byteLength > maxBytes) throw new FSError('EINVAL', 'GAME_ARCHIVE_SIZE');
        return JSON.parse(new TextDecoder().decode(file)) as unknown;
    });
}

export function writeGameSave(vfs: IVFSManager, request: GameArchiveWriteRequest): Promise<void> {
    return trace(request, request?.kind === 'directory' ? 'mkdir' : 'save', async stats => {
        const directory = path(request);
        if (!validName(request.name) || !['file', 'directory'].includes(request.kind)) invalid();
        if (request.kind === 'directory' && request.folder.length >= 12) invalid();
        const name = request.kind === 'file' ? request.name.replace(/\.json$/i, '') + '.json' : request.name;
        if (!validName(name) || name === '.json') invalid();
        const content = request.kind === 'file' ? serialize(request.value) : undefined;
        if (content) stats.bytes = content.byteLength;
        const {driver} = await vfs.openFileSystem('/etc');
        await driver.createFile({name, parentPath: directory.folder, type: request.kind,
            recursive: directory.folder === directory.root, overwrite: false, content});
    });
}

function serialize(value: unknown): ArrayBuffer {
    const text = JSON.stringify(value);
    if (!text) invalid();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) throw new FSError('EINVAL', 'GAME_ARCHIVE_SIZE');
    return bytes.buffer;
}

async function trace<T>(request: GameArchiveFolderRequest, stage: string, run: (stats: {scanned?: number; bytes?: number}) => Promise<T>): Promise<T> {
    const started = performance.now(), stats = {};
    const record = () => ({operationId: typeof request?.operationId === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(request.operationId)
        ? request.operationId : undefined, stage, durationMs: Math.round(performance.now() - started), ...stats});
    try {
        const result = await run(stats);
        log.debug('game.archive', {...record(), result: 'success'});
        return result;
    } catch (error) {
        const raw = error as {code?: string; message?: string};
        const code = raw?.message === 'GAME_ARCHIVE_SIZE' ? 'GAME_ARCHIVE_SIZE'
            : raw?.code && /^[A-Z_]{1,60}$/.test(raw.code) ? raw.code : 'GAME_ARCHIVE_FAILED';
        log.warn('game.archive', {...record(), result: 'failure', code});
        throw Object.assign(new Error(code), {code});
    }
}

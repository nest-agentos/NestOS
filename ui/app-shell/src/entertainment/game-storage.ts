import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {GameJson, GameSaveArchive, GameSavePort} from '@nestos/entertainment-ui';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {getFileRecoveryOwner} from '../persistence/file-recovery-store';
import {gameDocument, type GameSaveSeed} from './startup';

interface Saved {time: number; state: GameJson}
const log = createModuleLogger('game-storage');

export async function openGameStorage(backend: ApplicationBackend, id: string, signal: AbortSignal,
    rootSegments?: readonly string[], seed?: GameSaveSeed): Promise<GameSavePort> {
    const name = gameDocument(id), owner = getFileRecoveryOwner(), key = owner ? `nestos.${name}:${owner}` : undefined;
    const local = () => readBackup(key);
    let pending = local(), tail = Promise.resolve();
    const remote = await readSave(backend, name, pending, seed);
    signal.throwIfAborted();
    if (remote && (!pending || remote.time >= pending.time)) {pending = undefined; saveBackup(key, remote);}
    const initial = (pending ?? remote)?.state;
    let lastTime = Math.max(pending?.time ?? 0, remote?.time ?? 0);
    const enqueue = () => {
        const attempt = tail.then(async () => {
            const next = pending, latest = local();
            if (!next) return;
            if (latest && latest.time > next.time) {pending = undefined; return;}
            await write(backend, name, next);
            if (pending === next) pending = undefined;
        });
        tail = attempt.catch(() => {});
        return attempt;
    };
    window.addEventListener('online', () => {void enqueue().catch(() => {});}, {signal});
    return {initial, archive: gameArchive(backend, id, rootSegments), write: state => {
        lastTime = Math.max(Date.now(), (local()?.time ?? 0) + 1, lastTime + 1);
        pending = {time: lastTime, state};
        saveBackup(key, pending);
        return enqueue();
    }};
}

async function readSave(backend: ApplicationBackend, name: string, backup?: Saved, seed?: GameSaveSeed): Promise<Saved | undefined> {
    const operationId = randomUUID(), started = performance.now();
    try {
        const prepared = seed?.name === name;
        const value = prepared ? seed.value : (await backend.readUiDocuments([name]))[name];
        log.debug('game.storage', {operationId, stage: 'load', result: 'success', prepared, durationMs: Math.round(performance.now() - started)});
        return saved(value);
    } catch {
        log.warn('game.storage', {operationId, stage: 'load', result: 'failure', code: 'GAME_SAVE_READ_FAILED',
            durationMs: Math.round(performance.now() - started)});
        if (!backup) throw Object.assign(new Error('GAME_SAVE_READ_FAILED'), {code: 'GAME_SAVE_READ_FAILED'});
    }
}

function saved(value: unknown): Saved | undefined {
    const data = value as Saved | undefined;
    return data && Number.isSafeInteger(data.time) && data.state != null ? data : undefined;
}

function readBackup(key?: string): Saved | undefined {
    if (!key) return;
    try {return saved(JSON.parse(localStorage.getItem(key) ?? 'null'));} catch {return undefined;}
}

function saveBackup(key: string | undefined, value: Saved): void {
    if (!key) return;
    try {localStorage.setItem(key, JSON.stringify(value));} catch { /* The backend remains the durable store. */ }
}

async function write(backend: ApplicationBackend, name: string, value: Saved): Promise<void> {
    const operationId = randomUUID(), started = performance.now();
    try {
        await backend.writeUiDocuments({[name]: value});
        log.debug('game.storage', {operationId, stage: 'save', result: 'success', durationMs: Math.round(performance.now() - started)});
    } catch (error) {
        log.warn('game.storage', {operationId, stage: 'save', result: 'failure', code: 'GAME_SAVE_WRITE_FAILED',
            durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}

function gameArchive(backend: ApplicationBackend, gameId: string, rootSegments?: readonly string[]): GameSaveArchive | undefined {
    const {listGameSaves, readGameSave, writeGameSave} = backend;
    if (!listGameSaves || !readGameSave || !writeGameSave) return;
    const request = (folder: readonly string[]) => ({
        gameId, folder: [...folder], ...(rootSegments?.length ? {rootSegments: [...rootSegments]} : {}), operationId: randomUUID(),
    });
    return {
        list: (folder, page) => backend.listGameSaves!({...request(folder), page}),
        load: (folder, name) => backend.readGameSave!({...request(folder), name}),
        save: (folder, name, value) => backend.writeGameSave!({...request(folder), name, kind: 'file', value}),
        createDirectory: (folder, name) => backend.writeGameSave!({...request(folder), name, kind: 'directory'}),
    };
}

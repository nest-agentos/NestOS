import {FSError, normalizeVirtualPath} from '@nestos/vfs-core';
import type {ConversationManifest, ISessionRepository} from '@nestos/llm-session/contracts';
import type {SuperadminPort} from '@nestos/app-contracts/superadmin';
import {isSuperadminSessionFolder} from './session-context';

export function isManagementFolder(folder?: string | null): boolean {
    if (typeof folder !== 'string') return false;
    const path = normalizeVirtualPath(folder);
    return path === '/@superadmin' || path.startsWith('/@superadmin/') || isSuperadminSessionFolder(path);
}

export function assertProjectSessionFolder(folder?: string | null): void {
    if (isManagementFolder(folder)) throw new FSError('EACCES', 'Use the management session controls');
}

const sessionReads = new Set(['getLoadState', 'loadView', 'readHistoryChain', 'getUIState', 'getSessionSettings',
    'readDocument', 'listHistory', 'openAttachments', 'readSessionAsset', 'updateUIState', 'compareAndSetUIState']);
const sessionWrites = new Set(['updateManifest', 'saveSessionSettings', 'writeAttachment']);
const folderWrites = new Set(['createFolder', 'deleteFolder', 'renameFolder', 'promoteProjectFolder']);
const directoryReads = new Set(['list', 'listSummaries', 'listSummariesInFolder', 'listFolders']);

export function protectManagementRepository(repository: ISessionRepository, management?: SuperadminPort): ISessionRepository {
    if (!management) return repository;
    return new Proxy(repository, {get(target, key) {
        const value = Reflect.get(target, key, target), method = String(key);
        if (typeof value !== 'function') return value;
        if (directoryReads.has(method)) return async (...args: unknown[]) => (await value.apply(target, args) as Array<{folder?: string; path?: string}>)
            .filter(row => !isManagementFolder(row.folder ?? (method === 'listFolders' ? row.path : undefined)));
        if (key === 'listSummaryPage') return (folder: string | null, options: Parameters<ISessionRepository['listSummaryPage']>[1]) =>
            isManagementFolder(folder) ? Promise.resolve({items: []}) : target.listSummaryPage(folder, options);
        if (key === 'getManifest') return async (id: string) => {
            const manifest = await target.getManifest(id);
            await authorizeManagementManifestRead(management, manifest);
            return manifest;
        };
        if (sessionReads.has(method) || sessionWrites.has(method)) return async (...args: unknown[]) => {
            await guardSession(target, management, method, args);
            return value.apply(target, args);
        };
        if (folderWrites.has(method) || key === 'createSession') return (...args: unknown[]) => {
            guardFolder(method, args);
            return value.apply(target, args);
        };
        return value.bind(target);
    }});
}

export async function authorizeManagementSessionRead(repository: ISessionRepository, management: SuperadminPort | undefined, id: string) {
    if (!management) return;
    await authorizeManagementManifestRead(management, await findSession(repository, id));
}

export async function authorizeManagementManifestRead(management: SuperadminPort | undefined, manifest?: ConversationManifest) {
    if (manifest && isManagementFolder(manifest.folder)) await management?.openSession(manifest.id);
}

async function guardSession(repository: ISessionRepository, management: SuperadminPort, method: string, args: unknown[]) {
    if (method === 'updateManifest') assertProjectSessionFolder((args[1] as {folder?: string} | undefined)?.folder);
    if (typeof args[0] !== 'string') return;
    const manifest = await findSession(repository, args[0]);
    if (!isManagementFolder(manifest?.folder)) return;
    if (method === 'updateManifest') assertProjectSessionFolder(manifest?.folder);
    await management.openSession(args[0]);
    if (sessionWrites.has(method) && !(await management.capabilities()).canOperate)
        throw new FSError('EACCES', 'Missing superadmin.operate permission');
}

function findSession(repository: ISessionRepository, id: string) {
    return repository.getManifest(id).catch(error => {
        if (error instanceof FSError && error.code === 'ENOENT') return undefined;
        throw error;
    });
}

function guardFolder(method: string, args: unknown[]) {
    if (method === 'createSession') assertProjectSessionFolder(args[1] as string | undefined);
    else {
        assertProjectSessionFolder(args[0] as string | undefined);
        if (method === 'renameFolder') assertProjectSessionFolder(args[1] as string | undefined);
    }
}

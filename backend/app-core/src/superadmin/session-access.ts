import {FSError, normalizeVirtualPath} from '@nestos/vfs-core';
import {randomUUID} from '@nestos/common';
import type {ConversationManifest, ISessionRepository} from '@nestos/llm-session/contracts';
import type {SuperadminPort} from '@nestos/app-contracts/superadmin';
import type {SessionLifecycleService} from '@nestos/app-contracts/services';
import {isSuperadminSessionFolder} from './session-context';
import {deletionBatchIds, rejectedDeletion, reportDeletionFailure, requestSessionDeletions, type DeletionDiagnosticSink} from '@nestos/llm-session';

/** Only the local host can supply a manifest it just read. This hook is not part of the RPC port. */
export const localSessionBindings = Symbol('superadmin.session.bindings');
export const localSessionAccess = Symbol('superadmin.session.access');
type ManagementAccess = SuperadminPort & {
    [localSessionBindings]?(ids:string[]): Promise<Set<string>>;
    [localSessionAccess]?(sessionId: string, manifest?: ConversationManifest): Promise<void>;
};

export async function authorizeManagementSessionAccess(management: ManagementAccess, sessionId: string, manifest?: ConversationManifest) {
    if (management[localSessionAccess]) return management[localSessionAccess](sessionId, manifest);
    await management.openSession(sessionId);
}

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

export function protectManagementLifecycle(lifecycle: SessionLifecycleService, repository: ISessionRepository, management?: SuperadminPort,
    record?: DeletionDiagnosticSink): SessionLifecycleService {
    if (!management) return lifecycle;
    const request = lifecycle.requestSessionDeletion ? async (id: string) => {
        assertProjectSessionFolder((await findSession(repository, id))?.folder);
        return lifecycle.requestSessionDeletion!(id);
    } : undefined;
    return {
        ...(request ? {requestSessionDeletion: request, requestSessionDeletions: (ids: readonly string[]) =>
            lifecycle.requestSessionDeletions ? requestProjectDeletions(ids, repository, lifecycle.requestSessionDeletions.bind(lifecycle), record)
                : requestSessionDeletions(ids, request, randomUUID, record)} : {}),
        closeSession: async id => {
            if (isManagementFolder((await findSession(repository, id))?.folder)) {
                await management.openSession(id);
                if (!(await management.capabilities()).canOperate) throw new FSError('EACCES', 'Missing superadmin.operate permission');
            }
            await lifecycle.closeSession(id);
        },
        deleteSession: async id => {
            if (isManagementFolder((await findSession(repository, id))?.folder)) await management.deleteSession(id);
            else await lifecycle.deleteSession(id);
        },
        deleteFolder: async (path, recursive) => {
            assertProjectSessionFolder(path);
            await lifecycle.deleteFolder(path, recursive);
        },
    };
}

async function requestProjectDeletions(ids: readonly string[], repository: ISessionRepository,
    request: NonNullable<SessionLifecycleService['requestSessionDeletions']>, record?: DeletionDiagnosticSink) {
    const unique = deletionBatchIds(ids);
    const operationId = randomUUID(), started = performance.now();
    const checks = await Promise.allSettled(unique.map(async id => assertProjectSessionFolder((await findSession(repository, id))?.folder)));
    const denied = new Map(unique.flatMap((sessionId, index) => {
        const check = checks[index]!;
        if (check.status === 'fulfilled') return [];
        reportDeletionFailure(record, started, {operationId, stage: 'project-scope', sessionId}, check.reason);
        return [[sessionId, rejectedDeletion(sessionId, check.reason)] as const];
    }));
    const allowed = unique.filter(id => !denied.has(id));
    const rows = new Map((allowed.length ? await request(allowed) : []).map(row => [row.sessionId, row]));
    return unique.map(id => denied.get(id) ?? rows.get(id)!);
}

export function protectManagementRepository(repository: ISessionRepository, management?: SuperadminPort, managementProject: false | true | 'all' = false): ISessionRepository {
    if (!management) return repository;
    return new Proxy(repository, {get(target, key) {
        // Private execution readers are not part of the authorized public repository.
        if (typeof key === 'symbol' && typeof Reflect.get(target, key, target) === 'function') return undefined;
        const value = Reflect.get(target, key, target), method = String(key);
        if (typeof value !== 'function') return value;
        if (directoryReads.has(method)) return async (...args: unknown[]) => {
            const rows = await value.apply(target, args) as Array<{id?: string; folder?: string; path?: string}>;
            if (!managementProject) return rows.filter(row => !isManagementFolder(row.folder ?? row.path));
            if (method === 'listFolders') {
                const canView = (await management.capabilities()).canView;
                return rows.filter(row => isManagementFolder(row.path) ? canView : managementProject === 'all');
            }
            const authorized = await managementRows(management, rows, method==='listSummariesInFolder');
            return managementProject === 'all' ? [...rows.filter(row => !isManagementFolder(row.folder ?? row.path)), ...authorized] : authorized;
        };
        if (key === 'listActiveRootWindow') return async (folders: string[], limit: number, before?: number) => {
            if (managementProject === true || folders.some(folder => isManagementFolder(folder))) return;
            return target.listActiveRootWindow!(folders, limit, before);
        };
        if (key === 'listSummaryPage') return async (folder: string | null, options: Parameters<ISessionRepository['listSummaryPage']>[1]) => {
            const managed = isManagementFolder(folder);
            if (managementProject !== 'all' && managed !== managementProject) return {items: []};
            if (!managed) return target.listSummaryPage(folder, options);
            const page = await target.listSummaryPage(folder, options);
            return {...page, items: await managementRows(management, page.items)};
        };
        if (key === 'listChildSummaries') return async (id: string) => {
            const manifest = await target.getManifest(id);
            const managed = isManagementFolder(manifest.folder);
            if (managementProject !== 'all' && managed !== managementProject) return [];
            if (managed) await authorizeManagementManifestRead(management, manifest);
            const children = (await target.listChildSummaries!(id)).filter(row => row.folder === manifest.folder);
            return managed ? (await managementRows(management, children)).map(({hasChildren, ...row}) => row) : children;
        };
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

async function managementRows<T extends {id?: string; folder?: string | null}>(port: SuperadminPort, rows: T[], indexed=false): Promise<T[]> {
    const candidates = rows.filter(row => row.id && isManagementFolder(row.folder));
    if (!candidates.length) return [];
    const local = indexed && candidates.every(row=>isSuperadminSessionFolder(row.folder)) && (port as ManagementAccess)[localSessionBindings];
    const owned = local ? await local.call(port,candidates.map(row=>row.id!)) : new Set((await port.listSessions()).filter(item => item.archivedAt === undefined).map(item => item.sessionId));
    return candidates.filter(row => owned.has(row.id!));
}

export async function authorizeManagementSessionRead(repository: ISessionRepository, management: SuperadminPort | undefined, id: string) {
    if (!management) return;
    await authorizeManagementManifestRead(management, await findSession(repository, id));
}

export async function authorizeManagementManifestRead(management: SuperadminPort | undefined, manifest?: ConversationManifest) {
    if (management && manifest && isManagementFolder(manifest.folder))
        await authorizeManagementSessionAccess(management, manifest.id, manifest);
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

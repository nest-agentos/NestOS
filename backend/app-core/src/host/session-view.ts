import {KernelError, KernelErrorCode} from '@nestos/durable-kernel';
import {authorizeManagementSessionAccess} from '../superadmin/session-access';
import {randomUUID} from '@nestos/common';
import {isSuperadminSessionFolder} from '../superadmin/session-context';
import {sessionOpenMetrics} from './session-open-metrics';
import {createFileSystemView, FSError, type FileSystemContextOwner} from '@nestos/vfs-core';
import { SessionCommand, type SessionSnapshot } from '@nestos/llm-session/contracts';
import type { LocalApplicationServices, SessionEditorInitialData, SessionOpenView } from '@nestos/app-contracts/services';

/** Preparation may fail without replacing the editor's current binding. */
export async function openSessionView(services: LocalApplicationServices, sessionId: string, scope?: 'superadmin'): Promise<SessionOpenView> {
    const measure = sessionOpenMetrics(sessionId, randomUUID());
    const manifest = await measure('manifest.read', () => services.sessionRepository.getManifest(sessionId));
    const managed = isSuperadminSessionFolder(manifest.folder), management = managed ? services.superadmin : undefined;
    if (scope === 'superadmin' && !managed) throw new FSError('ENOENT', 'Management session is unavailable');
    if (managed && !management) throw new FSError('EACCES', 'Superadmin session is unavailable');
    const [, capabilities] = management ? await measure('management.authorize',
        () => Promise.all([authorizeManagementSessionAccess(management, sessionId, manifest), management.capabilities()])) : [];
    const authorize = management ? () => authorizeManagementSessionAccess(management, sessionId)
        : () => checkDeletion(services, sessionId);
    if (!managed) await measure('session.available', authorize);
    const [project, fixed, files] = await Promise.allSettled([
        measure('project.resolve', async () => services.projects?.forFolder(manifest.folder)),
        managed ? undefined : measure('workspace.fixed', async () => services.directoryMounts?.fixedWorkspace(sessionId)),
        measure('files.acquire', () => services.sessionFiles.acquireFiles(sessionId)),
    ] as const);
    if (files.status === 'rejected') throw files.reason;
    try {
        if (project.status === 'rejected') throw project.reason;
        if (fixed.status === 'rejected') throw fixed.reason;
        const readOnly = capabilities?.canOperate === false;
        const owned = sessionOwner(sessionId, files.value, readOnly);
        return {manifest, project: project.value, workspaceReadOnly: readOnly || fixed.value !== undefined,
            ...(capabilities ? {managementCapabilities: capabilities} : {}), context: owned.context,
            ...activationLease(services, sessionId, owned, authorize)};
    } catch (error) {await files.value.release(); throw error;}
}

async function checkDeletion(services: LocalApplicationServices, id: string) {
    if (await services.sessionRepository.isSessionDeletionPending?.(id))
        throw new FSError('ENOENT', 'Session deletion is pending');
}

function sessionOwner(sessionId: string, owner: FileSystemContextOwner, readOnly: boolean): FileSystemContextOwner {
    if (!readOnly) return owner;
    const fs = createFileSystemView({viewId: 'management-session-readonly:' + sessionId,
        mounts: [{mountId: 'session', at: '/', root: '/', fs: owner.context.fs, access: 'ro'}]});
    return {context: {...owner.context, fs}, release: async () => {
        try {await fs.dispose();} finally {await owner.release();}
    }};
}

function activationLease(services: LocalApplicationServices, sessionId: string, owner: FileSystemContextOwner, authorize: () => Promise<void>): Pick<SessionOpenView, 'activate' | 'dispose'> {
    let closed = false;
    const activations = new Set<Promise<SessionEditorInitialData>>();
    return {
        activate: async branch => {
            if (closed) throw new FSError('EIO', 'Session view is closed');
            const measure = sessionOpenMetrics(sessionId, randomUUID());
            const pending = (async () => {
                await measure('editor.authorize', authorize);
                if (closed) throw new FSError('EIO', 'Session view is closed');
                return measure('editor.activate', () => activateSession(services, sessionId, branch, authorize));
            })();
            activations.add(pending);
            try {
                const initial = await pending;
                if (closed) throw new FSError('EIO', 'Session view is closed');
                return initial;
            } finally { activations.delete(pending); }
        },
        dispose: async () => { closed = true; await Promise.allSettled(activations); await owner.release(); },
    };
}

/** Readers attach to the durable session. Only a legacy session missing its kernel state needs initialization. */
async function bindReader(services: LocalApplicationServices, sessionId: string, authorize: () => Promise<void>) {
    const bind = () => services.commandBus.execute<SessionSnapshot>(SessionCommand.Bind, {sessionId, createMissing: false});
    if (!services.prepareSession) return services.commandBus.execute<SessionSnapshot>(SessionCommand.Bind, {sessionId});
    try {return await bind();}
    catch (error) {
        if (!(error instanceof KernelError) || error.code !== KernelErrorCode.SESSION_NOT_FOUND) throw error;
        const measure = sessionOpenMetrics(sessionId, randomUUID());
        return measure('execution.initialize', async () => {
            await authorize();
            await services.sessionRepository.getManifest(sessionId);
            if (!await services.prepareSession!(sessionId)) throw new FSError('EBUSY', 'Session initialization unavailable');
            return bind();
        });
    }
}

/** Binding is deferred until the previous editor has saved and released its binding. */
async function activateSession(services: LocalApplicationServices, sessionId: string, branch: string | undefined, authorize: () => Promise<void>): Promise<SessionEditorInitialData> {
    let snapshot = await bindReader(services, sessionId, authorize);
    if (branch !== undefined && (snapshot.view?.manifest.currentBranch ?? snapshot.boundBranch) !== branch) {
        await services.commandBus.execute('vcs.branch.switch', { branchName: branch });
        snapshot = await services.commandBus.execute<SessionSnapshot>(SessionCommand.GetSnapshot);
    }
    const loaded = snapshot.view ?? (services.sessionRepository.getLoadState
        ? await services.sessionRepository.getLoadState(sessionId)
        : { manifest: await services.sessionRepository.getManifest(sessionId),
            settings: await services.commandBus.execute<SessionEditorInitialData['settings']>(SessionCommand.GetSettings) });
    const live = snapshot.isRunning && services.sessionManager.getSnapshot();
    if (live && live.sessionId === sessionId && live.isRunning && live.boundBranch === loaded.manifest.currentBranch)
        snapshot = {...snapshot, ...live};
    return { sessionId, snapshot, ...loaded, title: loaded.manifest.title };
}

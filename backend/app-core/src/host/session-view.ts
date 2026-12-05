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
    const [, capabilities] = await Promise.all([management?.openSession(sessionId), management?.capabilities()]);
    await measure('execution.prepare', async () => services.prepareSession?.(sessionId));
    const conversation = await measure('conversation.acquire', async () => services.acquireConversation?.(sessionId));
    const authorize = management ? () => management.openSession(sessionId) : undefined;
    try { return await prepareSessionView(services, manifest, measure, conversation, authorize, capabilities?.canOperate === false); }
    catch (error) { await conversation?.dispose(); throw error; }
}

async function prepareSessionView(services: LocalApplicationServices, manifest: SessionOpenView['manifest'], measure: ReturnType<typeof sessionOpenMetrics>, conversation?: { dispose(): Promise<void> }, authorize?: () => Promise<unknown>, readOnly = false): Promise<SessionOpenView> {
    const sessionId = manifest.id;
    const [project, fixed] = await Promise.all([
        measure('project.resolve', async () => services.projects?.forFolder(manifest.folder)), measure('workspace.fixed', async () => services.directoryMounts?.fixedWorkspace(sessionId)),
    ]);
    const owner = await measure('files.acquire', () => services.sessionFiles.acquireFiles(sessionId));
    const scoped = readOnly ? createFileSystemView({viewId: 'management-session-readonly:' + sessionId,
        mounts: [{mountId: 'session', at: '/', root: '/', fs: owner.context.fs, access: 'ro'}]}) : undefined;
    const context = scoped ? {...owner.context, fs: scoped} : owner.context;
    const owned = {context, release: async () => {
        try {try {await scoped?.dispose();} finally {await owner.release();}} finally {await conversation?.dispose();}
    }};
    return {manifest, project, workspaceReadOnly: readOnly || fixed !== undefined, context, ...activationLease(services, sessionId, owned, authorize)};
}

function activationLease(services: LocalApplicationServices, sessionId: string, owner: FileSystemContextOwner, authorize?: () => Promise<unknown>): Pick<SessionOpenView, 'activate' | 'dispose'> {
    let closed = false;
    const activations = new Set<Promise<SessionEditorInitialData>>();
    return {
        activate: async branch => {
            if (closed) throw new FSError('EIO', 'Session view is closed');
            await authorize?.();
            const pending = sessionOpenMetrics(sessionId, randomUUID())('editor.activate', () => activateSession(services, sessionId, branch)); activations.add(pending);
            try {
                const initial = await pending;
                if (closed) throw new FSError('EIO', 'Session view is closed');
                return initial;
            } finally { activations.delete(pending); }
        },
        dispose: async () => { closed = true; await Promise.allSettled(activations); await owner.release(); },
    };
}

/** Binding is deferred until the previous editor has saved and released its binding. */
async function activateSession(services: LocalApplicationServices, sessionId: string, branch?: string): Promise<SessionEditorInitialData> {
    let snapshot = await services.commandBus.execute<SessionSnapshot>(SessionCommand.Bind, { sessionId });
    if (branch !== undefined && snapshot.view?.manifest.currentBranch !== branch) {
        await services.commandBus.execute('vcs.branch.switch', { branchName: branch });
        snapshot = await services.commandBus.execute<SessionSnapshot>(SessionCommand.GetSnapshot);
    }
    const loaded = snapshot.view ?? (services.sessionRepository.getLoadState
        ? await services.sessionRepository.getLoadState(sessionId)
        : { manifest: await services.sessionRepository.getManifest(sessionId),
            settings: await services.commandBus.execute<SessionEditorInitialData['settings']>(SessionCommand.GetSettings) });
    return { sessionId, snapshot, ...loaded, title: loaded.manifest.title };
}

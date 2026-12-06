import { FSError } from '@nestos/vfs-core';
import { browserTargetFolder, folderBrowserPath, projectConversationsPath, resolveBrowserTarget } from '@nestos/app-contracts';
import type { ISessionRepository } from '@nestos/llm-session/contracts';
import type { ProjectNavigationRequest, ProjectNavigationView, ProjectService } from '@nestos/app-contracts/services';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {isManagementFolder} from '../superadmin/session-access';
import {RETIRED_PROJECT_PREFIX} from './navigation-folders';

/** Resolve organization beside storage; the frontend only consumes prepared navigation. */
export async function readProjectNavigation(projects: ProjectService,
    repository: Pick<ISessionRepository, 'getManifest' | 'listFolders' | 'pendingSessionDeletions'>, request: ProjectNavigationRequest, defaultId?: string): Promise<ProjectNavigationView> {
    const target = resolveBrowserTarget(request.path);
    const [folders, pending, found] = await Promise.all([
        repository.listFolders(), repository.pendingSessionDeletions(),
        'sessionId' in target ? readManifest(repository, target.sessionId) : undefined,
    ]);
    const catalog = projects.listNavigation(folders);
    const choices = catalog.filter(item => !item.path.startsWith(RETIRED_PROJECT_PREFIX))
        .sort((a, b) => Number(b.project.id === defaultId) - Number(a.project.id === defaultId));
    const manifest = isManagementFolder(found?.folder) && !choices.some(item => item.project.id === SUPERADMIN_PROJECT_ID) ? undefined : found;
    const defaultProjectId = choices.find(item => item.project.id === defaultId && projects.fileSource(item).kind === 'local')?.project.id;
    const folder = browserTargetFolder(target, request.path, manifest?.folder);
    const project = request.projectId !== undefined ? catalog.find(item => item.project.id === request.projectId)
        : catalog.filter(item => folder === item.path || folder.startsWith(item.path + '/'))
            .sort((a, b) => b.path.length - a.path.length)[0];
    const path = 'sessionId' in target ? manifest ? `${folderBrowserPath(manifest.folder)}/${manifest.id}`
        : folderBrowserPath(project?.path) || '/' : request.path;
    return { path, project, projects: choices, defaultProjectId, sessionId: manifest?.id, pendingDeletions: pending.length,
        failedDeletions: pending.filter(item => item.failureCode).length,
        offlineProjectIds: choices.filter(item => projects.remoteMounts?.projectOffline(item.project.id)).map(item => item.project.id),
        loadPaths: project ? [projectConversationsPath(project.path, {recent: true})] : [] };
}

async function readManifest(repository: Pick<ISessionRepository, 'getManifest'>, sessionId: string) {
    try { return await repository.getManifest(sessionId); }
    catch (error) { if (error instanceof FSError && error.code === 'ENOENT') return undefined; throw error; }
}

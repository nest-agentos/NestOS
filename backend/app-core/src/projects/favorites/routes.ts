import { FSError } from '@nestos/vfs-core';
import { folderBrowserPath, remoteSessionPath } from '../../session/browser-routes';
import { projectRelativePath } from '../../vfs/workspace-namespace';
import type { ISessionRepository } from '@nestos/llm-session';
import type { ProjectFavorite, ProjectService } from '@nestos/app-contracts/services';
import {reconcileSessions} from './policy';

export interface ResolvedProjectFavorite { path: string; kind: 'file' | 'directory' | 'session' }

export async function readFavoriteSessionTitles(items: ProjectFavorite[], folder: string,
    repository: Pick<ISessionRepository, 'getManifest'>): Promise<ProjectFavorite[]> {
    const ids = new Set(items.flatMap(({target}) => target.kind === 'session' ? [target.sessionId] : []));
    if (!ids.size) return items;
    const titles = new Map<string, string>();
    await Promise.all(Array.from(ids, async id => {
        try {
            const session = await repository.getManifest(id);
            if (session.folder === folder || session.folder?.startsWith(folder + '/')) titles.set(id, session.title);
        } catch (error) {
            if (!(error instanceof FSError && error.code === 'ENOENT')) throw error;
        }
    }));
    return reconcileSessions(items, titles);
}

export async function resolveProjectFavorite(projects: Pick<ProjectService, 'forFolder' | 'favorites' | 'remoteMounts'>, repository: Pick<ISessionRepository, 'getManifest'>,
    folder: string, id: string): Promise<ResolvedProjectFavorite> {
    const project = await projects.forFolder(folder);
    if (!project || project.path !== folder) throw new FSError('ENOENT', 'Favorite project not found');
    const favorite = (await projects.favorites.list(project.project.id)).find(item => item.id === id);
    if (!favorite) throw new FSError('ENOENT', 'Favorite not found');
    if (favorite.target.kind === 'remote-session') {
        const target = favorite.target, mount = projects.remoteMounts?.list(project.project.id).find(m => m.at === '/');
        if (mount?.connectionId !== target.connectionId || mount.serverId !== target.serverId || mount.serverProjectId !== target.serverProjectId)
            throw new FSError('ECONFLICT', 'Remote favorite binding is no longer available');
        return {kind: 'session', path: remoteSessionPath(project.path, target.profileId, target.sessionId, target.archived)};
    }
    if (favorite.target.kind === 'file') return { kind: favorite.target.nodeType, path: folderBrowserPath(project.path) + '/@files'
        + (favorite.target.path === '/workspace' ? '' : projectRelativePath(favorite.target.path)) };
    const session = await repository.getManifest(favorite.target.sessionId);
    if ((await projects.forFolder(session.folder))?.project.id !== project.project.id) throw new FSError('ENOENT', 'Favorite session left this project');
    return { kind: 'session', path: `${folderBrowserPath(session.folder)}/${session.id}` };
}

import type {ResourceRef} from '@nestos/app-contracts/superadmin';
import {sha256HexSync} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {ProjectFolder, ProjectService} from '../projects/project-service';

export function identifyProject(projects: ProjectService, project: ProjectFolder, actorId: string) {
    const mounts = projects.remoteMounts?.list(project.project.id) ?? [];
    const root = mounts.find(mount => mount.at === '/');
    const remote = projects.fileSource(project).kind === 'remote';
    const scope = remote ? `cells:${root?.serverId ?? root?.connectionId ?? 'remote'}` : `local:${actorId}`;
    const ref: ResourceRef = {
        kind: 'project', id: project.project.id, scope,
        ...(root ? {mountId: root.mountId} : {}),
        revision: String(root?.serverProjectRevision ?? project.updatedAt),
    };
    const identities = mounts.map(mount => [
        mount.at, mount.mountId, mount.connectionId, mount.serverId, mount.serverProjectId,
        mount.serverProjectRevision, mount.managed, mount.managedIdentity, mount.access, mount.root,
    ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const binding = sha256HexSync(JSON.stringify([scope, project.project.directory, identities]));
    return {ref, binding, project, remote, root};
}

export async function resolveProjectTarget(projects: ProjectService, ref: ResourceRef, actorId: string) {
    if (ref.kind !== 'project') throw new FSError('EINVAL', 'A project resource is required');
    const row = (await projects.list()).find(project => project.project.id === ref.id);
    if (!row) throw new FSError('ENOENT', 'Project not found or unauthorized');
    const result = identifyProject(projects, row, actorId);
    if (ref.scope !== result.ref.scope || (ref.mountId !== undefined && ref.mountId !== result.ref.mountId)) {
        throw new FSError('ECONFLICT', 'Project binding changed; refresh the resource');
    }
    return result;
}

export function requireDispatchEnvironment(target: {remote: boolean}, scheduled: boolean, gitCommit?: string): void {
    if (scheduled && target.remote) {
        throw Object.assign(new FSError('ECAPABILITY', 'Cells has not verified an isolated read-only execution workspace'), {
            remoteCode: 'DSH_READONLY_ISOLATION_REQUIRED',
        });
    }
    if (gitCommit) {
        throw Object.assign(new FSError('ECAPABILITY', 'This execution route cannot bind a Git commit snapshot'), {
            remoteCode: 'PROJECT_SNAPSHOT_UNAVAILABLE',
        });
    }
}

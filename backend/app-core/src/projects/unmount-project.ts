import { FSError } from '@nestos/vfs-core';
import type { ProjectService, SessionLifecycleService } from '@nestos/app-contracts/services';

/** Unmount local records without traversing or modifying the remote file tree. */
export async function unmountRemoteProject(projects: ProjectService, lifecycle: SessionLifecycleService, id: string): Promise<void> {
    const project = await projects.get(id);
    if (project.project.source?.kind !== 'remote') throw new FSError('EACCES', 'Only remote projects can be unmounted');
    const remote = projects.remoteMounts;
    await remote?.assertUnmountable(id);
    if (remote && 'forgetLocalProject' in remote && typeof remote.forgetLocalProject === 'function')
        await remote.forgetLocalProject(id);
    else await remote?.forgetProject(id);
    await lifecycle.deleteFolder(project.path, true);
    await projects.removeProjectSource(project);
}

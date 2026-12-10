import type { ProjectService } from '@nestos/app-contracts/services';
import { t } from '@nestos/common';

/** The same project policy drives page, sidebar and menu creation commands. */
export function sessionCreationReason(projects: ProjectService, projectId: string): string | undefined {
    const remote = projects.remoteMounts;
    if (remote?.projectOffline(projectId)) return t('remote.projectOffline');
    const root = remote?.list(projectId).find(mount => mount.at === '/');
    if (root?.managed && !root.capabilities?.sessionControl) return t('project.creationManagedFilesOnly');
    if (root?.access === 'ro') return t('project.creationReadOnly');
    return;
}

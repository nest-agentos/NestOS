import { resolveBrowserTarget, projectRelativePath, type BrowserTarget, type TwinSelectionTarget } from '@nestos/app-contracts';
import type { DigitalTwinService, ProjectService } from '@nestos/app-contracts/services';
import type { VFSNodeUI } from '@nestos/vfs-ui';
import type { MenuItem } from '@nestos/ui-common-adapter';
import { t } from '@nestos/common';

export function twinSourceMenu(service: DigitalTwinService, target: () => Promise<TwinSelectionTarget | undefined>, settings: () => Promise<void>, signal?: AbortSignal): MenuItem<VFSNodeUI>[] {
    return [{ id: 'twin-analysis', label: t('twin.documentAnalysis'), onClick: async () => {
        const source = await target();
        if (!source || signal?.aborted) return;
        const {showTwinSource} = await import('@nestos/digital-twin-ui/source-dialog');
        showTwinSource(service, source, settings, signal);
    } }];
}
export async function projectTwinTarget(projects: ProjectService, node: VFSNodeUI): Promise<TwinSelectionTarget | undefined> {
    const route = resolveBrowserTarget(node.id), label = node.metadata.title || node.id;
    if (route.kind === 'session') return { kind: 'session', target: route.sessionId, label };
    if (route.kind !== 'project-files' && route.kind !== 'remote' && route.kind !== 'folder') return;
    const project = route.kind === 'folder'
        ? (await projects.list()).find(item => item.project.id === node.metadata.custom.projectId)
        : await projects.forFolder(route.folder);
    if (!project) return;
    if (route.kind === 'remote') return remoteSource(project.project.id, label, route);
    return fileSource(project.project.id, label, route, node.type === 'directory');
}

function remoteSource(id: string, label: string, route: Extract<BrowserTarget, {kind: 'remote'}>): TwinSelectionTarget | undefined {
    if (!route.profileId || !route.nativeSessionId) return;
    return {kind: 'harness-session', label, target: JSON.stringify([id, route.profileId, route.nativeSessionId])};
}

function fileSource(id: string, label: string, route: Extract<BrowserTarget, {kind: 'folder' | 'project-files'}>, directory: boolean): TwinSelectionTarget {
    const path = route.kind === 'folder' ? '/' : projectRelativePath(route.path);
    return { kind: 'file', target: `project://${encodeURIComponent(id)}/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`,
        directory: route.kind === 'folder' || directory, label };
}

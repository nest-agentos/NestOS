import { filesBrowserPrefix, folderBrowserPath, folderPathFromBrowserPath, parentBrowserPath, remoteSessionPath, resolveBrowserTarget } from '@nestos/app-contracts';
import { SUPERADMIN_PROJECT_PATH } from '@nestos/app-contracts/superadmin';
import { t } from '@nestos/common';
import type { FSNode } from '@nestos/vfs-core';
import { fileDirectoryBreadcrumbs, type DirectoryBreadcrumb } from '../workbench/directory-breadcrumbs';

function folderSegmentLabel(id: string, label: string): string {
    if (id === SUPERADMIN_PROJECT_PATH) return t('superadmin.title');
    return label === '@sessions' ? t('project.sessions') : label;
}

/** Project route policy stays outside the generic breadcrumb renderer. */
export function directoryBreadcrumbs(path: string, title?: string): DirectoryBreadcrumb[] {
    const target = resolveBrowserTarget(path), folder = folderPathFromBrowserPath(path) ?? '/';
    const result = fileDirectoryBreadcrumbs(folder, t('workbench.allProjects'))
        .map(item => ({id: folderBrowserPath(item.id) || '/', label: folderSegmentLabel(item.id, item.label)}));
    if (target.kind === 'project-files' || target.kind === 'files') {
        const root = filesBrowserPrefix(path);
        if (target.kind === 'files') result.push({ id: parentBrowserPath(root), label: target.sessionId });
        const children = fileDirectoryBreadcrumbs(path.slice(root.length), t('project.files'));
        for (const item of children) result.push({ id: root + (item.id === '/' ? '' : item.id), label: item.label });
        if (title && children.length > 1) result[result.length - 1].label = title;
    } else if (target.kind === 'favorites') result.push({ id: path, label: t('project.favorites') });
    else if (target.kind === 'project-conversations') result.push({id: path, label: t(target.archived ? 'harness.archivedSessions' : 'project.conversations')});
    else if (target.kind === 'remote') {
        result.push({ id: remoteSessionPath(target.folder), label: t('harness.remoteSessions') });
        if (target.profileId) result.push({ id: remoteSessionPath(target.folder, target.profileId), label: target.profileId });
        if (target.archived) result.push({ id: remoteSessionPath(target.folder, target.profileId, undefined, true), label: t('harness.archived') });
        if (target.cursor) result.push({ id: path, label: t('harness.more') });
    }
    return result;
}

/** Synthetic project/folder names are route segments; file names remain literal. */
export function directoryEntryName(node: FSNode): string {
    const target = resolveBrowserTarget(node.path);
    if (target.kind === 'folder') {
        const folder = folderPathFromBrowserPath(node.path);
        const fallback = folder === SUPERADMIN_PROJECT_PATH ? t('superadmin.title') : folder?.split('/').pop() || node.name;
        return String(node.metadata.title || fallback);
    }
    if (target.kind === 'session' || target.kind === 'remote' || node.metadata._fixedEntry)
        return String(node.metadata.title || node.name);
    return node.name;
}

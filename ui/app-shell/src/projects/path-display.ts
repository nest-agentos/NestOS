import {WORKSPACE_PATH} from '@nestos/app-contracts';

/** Normalize a project-relative file path for display without internal workspace prefix. */
export function displayRelativePath(rawPath: string): string {
    const trimmed = rawPath.replace(/^\/+/, '');
    const wsPrefix = WORKSPACE_PATH.replace(/^\/+/, '') + '/';
    if (trimmed.startsWith(wsPrefix)) return trimmed.slice(wsPrefix.length);
    return trimmed === WORKSPACE_PATH.replace(/^\/+/, '') ? '' : trimmed;
}

/** Return the compact parent directory path, keeping the first segment and trailing 2 segments. */
export function compactParentPath(rawPath: string): string {
    const rel = displayRelativePath(rawPath);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length <= 1) return '';
    const parent = parts.slice(0, -1);
    if (parent.length <= 3) return parent.join('/');
    return `${parent[0]}/…/${parent.slice(-2).join('/')}`;
}

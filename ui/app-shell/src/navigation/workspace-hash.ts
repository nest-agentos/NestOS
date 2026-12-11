import {SUPERADMIN_PROJECT_PATH} from '@nestos/app-contracts/superadmin';
import {folderBrowserPath} from '@nestos/app-contracts';
import {workbenchUrlResource, workspaceUrlResource} from '@nestos/app-contracts/routing';

/** Decode the shell envelope once; folder segments keep their own URI encoding. */
export function parseWorkspaceHash(hash: string, fallback: string): { slug: string; resource?: string } {
    const [slug, ...segments] = hash.replace(/^#\/?/, '').split('/');
    const raw = segments.join('/');
    const resourceAddress = slug === 'workbench' ? workbenchUrlResource(raw) : workspaceUrlResource(slug, raw);
    if (resourceAddress) return {slug: slug === 'minds' ? 'notes' : slug, resource: resourceAddress};
    let resource = raw;
    try { resource = decodeURIComponent(raw); } catch { /* Let the workbench report a malformed address. */ }
    if (slug === 'workbench' && (!resource || resource === '/')) return {slug, resource: '/'};
    if (slug === 'superadmin') {
        if (!resource || resource === '/' || resource === 'sessions') resource = folderBrowserPath(SUPERADMIN_PROJECT_PATH);
        else if (['resources', 'schedules', 'archive'].includes(resource)) resource = '@root/' + resource;
        else if (!resource.startsWith('/')) resource = '/' + resource;
        return {slug: 'workbench', resource};
    }
    return { slug: (slug === 'minds' ? 'notes' : slug) || fallback, resource: resource && resource !== 'new' ? resource : undefined };
}


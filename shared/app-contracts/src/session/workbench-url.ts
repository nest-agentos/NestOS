import {SUPERADMIN_PROJECT_ID, SUPERADMIN_PROJECT_PATH} from '../superadmin';
import {projectRelativePath} from '../vfs/workspace-namespace';
import {folderBrowserPath, resolveBrowserTarget} from './browser-routes';
import {roomChainPath, roomPath, roomRoute} from './room-route';
import {parseSessionRoute, sessionRoute} from './session-route';

const projectIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const sessionIdPattern = /^[a-zA-Z0-9_-]+$/;
const harnessPrefix = '@workbench-harness/';
const dreamPrefix = '@dream/';
const agentPrefix = '@agent/';
const roomIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export const projectDreamResource = (projectId: string): string => dreamPrefix + encodeURIComponent(projectId);
export const isProjectDreamResource = (id: string): boolean => id.startsWith(dreamPrefix);
export const projectIdFromDreamResource = (id: string): string => decodeURIComponent(id.slice(dreamPrefix.length));

export function workbenchHash(resource?: string | null, projectId?: string): string {
    const prefix = '#/workbench';
    if (!resource || resource === '/') return prefix;
    const agent = resource.startsWith(agentPrefix) && resource.slice(agentPrefix.length);
    if (agent && agentSegment(agent)) return `${prefix}/agent/settings/${agent}`;
    if (resource === folderBrowserPath(SUPERADMIN_PROJECT_PATH)) return prefix + '/root';
    const rootPage = /^@root\/(resources|schedules|archive)$/.exec(resource);
    if (rootPage) return prefix + '/root/' + rootPage[1];
    const dreamProject = isProjectDreamResource(resource) && resource.slice(dreamPrefix.length);
    if (dreamProject && nativeIdentity(dreamProject)) return `${prefix}/${dreamProject}/dream`;
    const swarm = swarmAddress(resource);
    if (swarm) return `${prefix}/${swarm}`;
    const harness = workbenchHarnessTarget(resource);
    const target = harness ? harnessAddress(harness.projectId, harness.profileId, harness.sessionId, harness.archived)
        : publicBrowserAddress(resource, projectId);
    return prefix + '/' + (target ?? encodeURIComponent(resource));
}

function swarmAddress(resource: string): string | undefined {
    const room = roomRoute(resource);
    if (!room || !projectIdPattern.test(room.projectId)) return;
    const base = `${room.projectId}/swarm`;
    if (room.source) return `${base}/chains/from/${encodeURIComponent(room.source.sessionId)}/${encodeURIComponent(room.source.branch)}`;
    if (room.chainId && room.branchId)
        return `${base}/${room.chainId}${swarmBranchQuery(room.chainId, room.branchId, room.invocationId)}`;
    if (room.chain) return `${base}/chains${room.chainId ? '/' + room.chainId : ''}`;
    return [base, room.roomId, room.branchId].filter(Boolean).join('/');
}

function swarmBranchQuery(runId: string, branchId: string, stageId?: string): string {
    const query = new URLSearchParams();
    if (branchId !== runId || stageId) query.set('branch', branchId);
    if (stageId) query.set('stage', stageId);
    return query.size ? '?' + query : '';
}

function publicBrowserAddress(resource: string, projectId?: string): string | undefined {
    try {
        const route = parseSessionRoute(resource);
        const target = resolveBrowserTarget(route.path);
        if (target.kind === 'project-files') return projectVfsAddress(target.folder, target.path);
        if (target.kind === 'project-draft') return `${encodeURIComponent(target.folder.slice(1))}/draft`;
        const project = projectId && projectIdPattern.test(projectId) ? projectId + '/' : '';
        if (target.kind === 'session')
            return `${project || '~/'}session/${target.sessionId}${route.branch ? '?branch=' + encodeURIComponent(route.branch) : ''}`;
        if (project && target.kind === 'remote' && target.profileId && target.nativeSessionId)
            return harnessAddress(projectId!, target.profileId, target.nativeSessionId, target.archived);
    } catch { /* Other workbench resources keep their opaque route. */ }
}

function projectVfsAddress(folder: string, path: string): string {
    const relative = projectRelativePath(path);
    const suffix = relative === '/' ? '' : relative.split('/').map(encodeURIComponent).join('/');
    return `${encodeURIComponent(folder.slice(1))}/vfs${suffix}`;
}

function validPathSegment(segment: string): boolean {
    return Boolean(segment) && segment !== '.' && segment !== '..' && !/[/\\\0]/.test(segment);
}

function projectVfsResource(project: string, parts: string[]): string | undefined {
    try {
        const folder = projectFolderResource(project);
        const segments = (parts.at(-1) === '' ? parts.slice(0, -1) : parts).map(decodeURIComponent);
        if (!folder || !segments.every(validPathSegment)) return;
        return folder + '/@files' + (segments.length ? '/' + segments.join('/') : '');
    } catch { /* The resource loader reports malformed addresses. */ }
}

function projectFolderResource(project: string): string | undefined {
    try {
        const folder = decodeURIComponent(project);
        if (folder.split('/').every(validPathSegment)) return folderBrowserPath('/' + folder);
    } catch { /* The resource loader reports malformed addresses. */ }
}

function agentSegment(segment: string): boolean {
    try {return !!segment && encodeURIComponent(decodeURIComponent(segment)) === segment;}
    catch {return false;}
}

function harnessAddress(project: string, profile: string, id: string, archived = false): string {
    return `${project}/session/harness/${encodeURIComponent(profile)}/${archived ? 'archive/' : ''}${encodeURIComponent(id)}`;
}

export function workbenchUrlResource(path: string): string | undefined {
    const [address, query] = path.split(/\?(.*)/s);
    const parts = address.split('/');
    const [projectId, kind, id] = parts;
    if (kind === 'vfs' && query === undefined) return projectVfsResource(projectId, parts.slice(2));
    if (kind === 'draft' && query === undefined && parts.length === 2) {
        const folder = projectFolderResource(projectId);
        if (folder) return folder + '/@new';
    }
    if (projectId === 'agent' && kind === 'settings' && query === undefined && parts.length === 3 && agentSegment(id))
        return agentPrefix + id;
    if (kind === 'dream' && query === undefined && parts.length === 2) {
        const project = projectId !== '~' && nativeIdentity(projectId);
        return project ? projectDreamResource(project) : undefined;
    }
    return projectResource(parts, query);
}

function projectResource(parts: string[], query?: string): string | undefined {
    const [projectId, kind, first] = parts;
    const session = /^sessions?$/.test(kind);
    if (projectId === '~') return parts.length === 3 && session ? localSession(first, query) : undefined;
    if (!projectIdPattern.test(projectId)) return;
    if (session && parts.length === 3) return localSession(first, query);
    if (kind === 'swarm' || kind === 'rooms') return swarmResource(projectId, parts.slice(2), query);
    if (query === undefined) return rootResource(parts) ?? harnessResource(parts);
}

function rootResource(parts: string[]): string | undefined {
    const [projectId, kind] = parts;
    if (projectId !== SUPERADMIN_PROJECT_ID) return;
    if (parts.length === 1) return folderBrowserPath(SUPERADMIN_PROJECT_PATH);
    if (parts.length === 2 && ['resources', 'schedules', 'archive'].includes(kind)) return '@root/' + kind;
}

function swarmResource(project: string, parts: string[], query?: string): string | undefined {
    const [id] = parts;
    if (query === undefined) {
        if (parts.includes('')) return;
        const resource = roomPath(project) + (parts.length ? '/' + parts.join('/') : '');
        return roomRoute(resource) ? resource : undefined;
    }
    if (parts.length !== 1 || !roomIdPattern.test(id)) return;
    const params = new URLSearchParams(query), branch = params.get('branch'), stage = params.get('stage');
    if (branch && roomIdPattern.test(branch) && (!stage || roomIdPattern.test(stage)))
        return roomChainPath(project, id, branch, stage ?? undefined);
}

function harnessResource(parts: string[]): string | undefined {
    const [project, kind, first, second, third, fourth] = parts;
    let resource: string | undefined;
    if (kind === 'session' && first === 'harness') {
        if (parts.length === 5) resource = `${harnessPrefix}${project}/${second}/sessions/${third}`;
        if (parts.length === 6 && third === 'archive') resource = `${harnessPrefix}${project}/${second}/archived-sessions/${fourth}`;
    } else if (kind === 'harness' && parts.length === 5) {
        resource = `${harnessPrefix}${project}/${first}/${second}/${third}`;
    }
    if (workbenchHarnessTarget(resource)) return resource;
}

function localSession(id: string, query?: string): string | undefined {
    if (!sessionIdPattern.test(id)) return;
    const path = '/' + id;
    if (query === undefined) return path;
    try { return sessionRoute(path, parseSessionRoute(path + '?' + query).branch!); }
    catch { return; }
}

export function workbenchHarnessTarget(resource?: string) {
    if (!resource?.startsWith(harnessPrefix)) return;
    const [projectId, profile, area, id, extra] = resource.slice(harnessPrefix.length).split('/');
    if (extra !== undefined || !projectIdPattern.test(projectId) || !['sessions', 'archived-sessions'].includes(area)) return;
    const profileId = nativeIdentity(profile), sessionId = nativeIdentity(id);
    if (profileId && sessionId) return {projectId, profileId, sessionId, archived: area === 'archived-sessions'};
}

function nativeIdentity(segment?: string): string | undefined {
    if (!segment) return;
    try {
        const id = decodeURIComponent(segment);
        if (id && id.length <= 2048 && !/[\\/\u0000-\u001f]/.test(id)) return id;
    } catch { /* The normal resource loader reports invalid addresses. */ }
}

/** Retain the supplied project label when the opened Session has no project projection. */
export function workbenchSessionProject(hash: string, resource: string): string | undefined {
    const match = /^#\/workbench\/([^/]+)\/sessions?\/([^/?]+)(?:\?.*)?$/.exec(hash);
    if (!match || !projectIdPattern.test(match[1]) || !sessionIdPattern.test(match[2])) return;
    const address = publicBrowserAddress(resource, match[1]);
    if (address?.split('?')[0] === `${match[1]}/session/${match[2]}`) return match[1];
}

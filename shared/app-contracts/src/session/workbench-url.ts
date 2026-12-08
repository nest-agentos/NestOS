import {SUPERADMIN_PROJECT_ID, SUPERADMIN_PROJECT_PATH} from '../superadmin';
import {folderBrowserPath, resolveBrowserTarget} from './browser-routes';
import {roomChainPath, roomPath, roomRoute} from './room-route';
import {parseSessionRoute, sessionRoute} from './session-route';

const projectIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const sessionIdPattern = /^[a-zA-Z0-9_-]+$/;
const harnessPrefix = '@workbench-harness/';
const roomIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function workbenchHash(resource?: string | null, projectId?: string): string {
    const prefix = '#/workbench';
    if (!resource) return prefix;
    if (resource === folderBrowserPath(SUPERADMIN_PROJECT_PATH)) return prefix + '/root';
    const rootPage = /^@root\/(resources|schedules|archive)$/.exec(resource);
    if (rootPage) return prefix + '/root/' + rootPage[1];
    const room = roomRoute(resource);
    if (room?.source) return prefix+'/root/rooms/chains/from/'+encodeURIComponent(room.source.sessionId)+'/'+encodeURIComponent(room.source.branch);
    if (room?.chainId && room.branchId && projectIdPattern.test(room.projectId)) {
        const query=new URLSearchParams();
        if (room.branchId!==room.chainId || room.invocationId) query.set('branch',room.branchId);
        if (room.invocationId) query.set('stage',room.invocationId);
        return `${prefix}/${room.projectId}/rooms/${room.chainId}${query.size?'?'+query:''}`;
    }
    if (room?.chain && projectIdPattern.test(room.projectId))
        return `${prefix}/${room.projectId}/rooms/chains${room.chainId ? '/' + room.chainId + (room.branchId ? '/'+room.branchId+(room.invocationId?'/'+room.invocationId:'') : '') : ''}`;
    if (room && projectIdPattern.test(room.projectId))
        return `${prefix}/${room.projectId}/rooms${room.roomId ? '/' + room.roomId : ''}`;
    const harness = workbenchHarnessTarget(resource);
    const target = harness ? harnessAddress(harness.projectId, harness.profileId, harness.sessionId, harness.archived)
        : publicSession(resource, projectId);
    return prefix + '/' + (target ?? encodeURIComponent(resource));
}

function publicSession(resource: string, projectId?: string): string | undefined {
    try {
        const route = parseSessionRoute(resource);
        const target = resolveBrowserTarget(route.path);
        const project = projectId && projectIdPattern.test(projectId) ? projectId + '/' : '';
        if (target.kind === 'session')
            return `${project || '~/'}sessions/${target.sessionId}${route.branch ? '?branch=' + encodeURIComponent(route.branch) : ''}`;
        if (project && target.kind === 'remote' && target.profileId && target.nativeSessionId)
            return harnessAddress(projectId!, target.profileId, target.nativeSessionId, target.archived);
    } catch { /* Other workbench resources keep their opaque route. */ }
}

function harnessAddress(project: string, profile: string, id: string, archived = false): string {
    return `${project}/harness/${encodeURIComponent(profile)}/${archived ? 'archived-' : ''}sessions/${encodeURIComponent(id)}`;
}

export function workbenchUrlResource(path: string): string | undefined {
    const [address, query] = path.split(/\?(.*)/s);
    const parts = address.split('/');
    if (parts[0] === '~') return parts.length === 3 && parts[1] === 'sessions' ? localSession(parts[2], query) : undefined;
    const [projectId, kind, first, second, third] = parts;
    if (projectId === SUPERADMIN_PROJECT_ID && query === undefined) {
        if (parts.length === 1) return folderBrowserPath(SUPERADMIN_PROJECT_PATH);
        if (parts.length === 2 && ['resources', 'schedules', 'archive'].includes(kind)) return '@root/' + kind;
    }
    if (!projectIdPattern.test(projectId)) return;
    if (kind==='rooms' && first==='chains' && second==='from' && query===undefined && parts.length===6) {
        const path='@room/'+projectId+'/chains/from/'+parts[4]+'/'+parts[5];
        return roomRoute(path)?.source?path:undefined;
    }
    if(kind==='rooms' && first==='chains' && query===undefined && parts.length===6 && [second,third,parts[5]].every(id=>roomIdPattern.test(id)))
        return roomChainPath(projectId,second,third,parts[5]);
    if (kind === 'sessions' && parts.length === 3) return localSession(first, query);
    if (kind === 'rooms' && first === 'chains' && query === undefined
        && (parts.length === 3 || (parts.length === 4 && roomIdPattern.test(second))
            || parts.length===5 && roomIdPattern.test(second) && roomIdPattern.test(third))) return roomChainPath(projectId, second, third);
    if (kind === 'rooms' && query === undefined && (parts.length === 2 || parts.length === 3 && roomIdPattern.test(first)))
        return roomPath(projectId, first);
    if (kind==='rooms' && parts.length===3 && roomIdPattern.test(first) && query!==undefined) {
        const params=new URLSearchParams(query),branch=params.get('branch'),stage=params.get('stage');
        if (branch && roomIdPattern.test(branch) && (!stage || roomIdPattern.test(stage))) return roomChainPath(projectId,first,branch,stage ?? undefined);
    }
    if (kind === 'harness' && query === undefined && parts.length === 5 && ['sessions', 'archived-sessions'].includes(second)) {
        const resource = harnessPrefix + [projectId, first, second, third].join('/');
        if (workbenchHarnessTarget(resource)) return resource;
    }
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
    const match = /^#\/workbench\/([^/]+)\/sessions\/([^/?]+)(?:\?.*)?$/.exec(hash);
    if (!match || !projectIdPattern.test(match[1]) || !sessionIdPattern.test(match[2])) return;
    const address = publicSession(resource, match[1]);
    if (address?.split('?')[0] === `${match[1]}/sessions/${match[2]}`) return match[1];
}

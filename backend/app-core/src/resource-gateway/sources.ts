import type {ResourceContext, ResourceRead} from './contracts';
import {deny, requireScope} from './contracts';
import {calendarSource, fileSource, readSourceFile, sourceFilesRevision} from './sources-files';
import {archiveSessions} from '../superadmin/resource-archive';
import {readSessionExecution} from '../host/session-execution-view';

export {readSourceFile, sourceFilesRevision};

type Row = {archived?: boolean; archivedAt?: number; archiveExpiresAt?: number; id: string; title: string; updatedAt?: number; status?: string; revision?: string};
const visibleId = /^[a-zA-Z0-9_-]{1,128}$/;
const grants = new Map([
    ['sessions', 'session.read'], ['swarms', 'swarm.read'], ['calendar', 'calendar.read'],
    ['kanban', 'kanban.read'], ['files', 'files.read'],
]);

function inspectInput(context: ResourceContext, input: ResourceRead) {
    const {path, method, offset, limit} = input;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
        deny('RESOURCE_PAGE_INVALID');
    if (!['fs_list', 'fs_query', 'fs_stat', 'fs_read'].includes(method)) deny();
    if (!path.startsWith('/') || path.length > 1024) deny();
    const domain = path.split('/')[1];
    if (domain !== 'sessions' || !context.scopes.includes('session.catalog.read'))
        requireScope(context, grants.get(domain) ?? deny());
    return domain;
}

function metadata(path: string, kind: 'directory' | 'file') {
    return {path, name: path.split('/').at(-1)!, kind};
}

function directory(input: ResourceRead, items: unknown[]) {
    if (input.method === 'fs_stat') return metadata(input.path, 'directory');
    if (input.method === 'fs_read') deny('RESOURCE_DIRECTORY');
    const end = input.offset + input.limit;
    return {path: input.path, items: items.slice(input.offset, end), nextOffset: end < items.length ? end : undefined};
}

async function sessionStatus(context: ResourceContext, path: string) {
    const {sessionId, branch, runtime} = context;
    const {kernel} = runtime.kernel;
    const [{phase, acknowledged}, tasks] = await Promise.all([
        kernel.sessionStat(sessionId), readSessionExecution(kernel, sessionId),
    ]);
    const interrupted = tasks.filter(task => task.interruption !== undefined).length;
    const pending = tasks.reduce((count, task) => count + Object.keys(task.interactions).length, 0);
    return {path, sessionId, branch, phase, acknowledged, activeTasks: tasks.length, interrupted, pending};
}

function matches(archived: boolean, view: ResourceRead['view']) {
    return view === 'all' || (view === 'archived') === archived;
}

async function sessionCatalog(context: ResourceContext, input: ResourceRead) {
    const {path, method} = input;
    const rows = await archiveSessions(context.runtime.superadmin!,context.sessionId);
    if (path === '/sessions') {
        const list = rows.filter(row => visibleId.test(row.id) && matches(row.archived,input.view));
        return directory(input,list.map(row => ({...metadata('/sessions/'+row.id,'directory'),...row})));
    }
    const row = rows.find(row => path === '/sessions/'+row.id || path === '/sessions/'+row.id+'/metadata.json');
    if (!row || !visibleId.test(row.id)) deny();
    const file = metadata('/sessions/'+row.id+'/metadata.json','file');
    if (path !== file.path) return directory(input,[file]);
    if (method === 'fs_stat') return file;
    if (method !== 'fs_read') deny('RESOURCE_NOT_DIRECTORY');
    return {...row,sessionId:row.id,path};
}

async function sessionSource(context: ResourceContext, input: ResourceRead) {
    const {sessionId, branch, runtime} = context;
    const root = '/sessions/' + sessionId;
    const {path, method} = input;
    const catalog=context.scopes.includes('session.catalog.read');
    if (catalog && (!context.scopes.includes('session.read') || path === '/sessions' ||
        (path !== root && !path.startsWith(root+'/')))) return sessionCatalog(context,input);
    if (path === '/sessions') return directory(input, matches(false,input.view) ? [metadata(root, 'directory')] : []);
    const files = ['metadata.json', 'status.json'].map(name => metadata(root + '/' + name, 'file'));
    if (path === root) return directory(input, files);
    const file = files.find(item => item.path === path);
    if (!file) deny();
    if (method === 'fs_stat') return file;
    if (method !== 'fs_read') deny('RESOURCE_NOT_DIRECTORY');
    if (file.name === 'status.json') return sessionStatus(context, path);
    const manifest = await runtime.sessionRepository.getManifest(sessionId);
    if (manifest.id !== sessionId || manifest.currentBranch !== branch || manifest.archivedAt !== undefined) deny();
    const {createdAt, updatedAt, title, revision} = manifest;
    return {path, sessionId, branch, createdAt, updatedAt, title: title.slice(0, 240), revision};
}

async function swarmRows(context: ResourceContext): Promise<Row[]> {
    const {runtime, sessionId} = context;
    const backend = runtime.roomBackend;
    if (!backend?.listRooms) deny('RESOURCE_UNAVAILABLE');
    const {folder} = await runtime.sessionRepository.getManifest(sessionId);
    const project = await runtime.projects.forFolder(folder);
    if (!project) deny();
    const rooms = await backend.listRooms(project.project.id);
    const current = await runtime.sessionRepository.getManifest(sessionId);
    if (folder !== current.folder || (await runtime.projects.forFolder(folder))?.project.id !== project.project.id) deny();
    return rooms.map(({id, title, updatedAt, archivedAt, archiveExpiresAt}) =>
        ({id, title, updatedAt, archivedAt, archiveExpiresAt, archived:archivedAt !== undefined}));
}

async function boardRows(context: ResourceContext): Promise<Row[]> {
    const {runtime, sessionId, userId} = context;
    const catalog = runtime.superadmin;
    if (!catalog) deny('RESOURCE_UNAVAILABLE');
    const boards: Row[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
        await context.verify();
        const result = await catalog.listResources({kind: 'kanban-board', limit: 100, cursor}, sessionId);
        for (const {ref, title, status} of result.items) {
            if (ref.kind !== 'kanban-board' || ref.scope !== 'user:' + userId) deny();
            boards.push({id: ref.id, revision: ref.revision, title, status});
        }
        if (!result.nextCursor && result.complete) return boards;
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
    }
    deny('RESOURCE_CATALOG_INCOMPLETE');
}

async function summarySource(context: ResourceContext, input: ResourceRead, domain: string) {
    const root = '/' + domain;
    const listing = input.path === root;
    if (listing && input.method === 'fs_stat') return metadata(root, 'directory');
    const name = input.path.slice(root.length + 1);
    if (!listing && !/^[a-zA-Z0-9_-]{1,128}\.json$/.test(name)) deny();
    const rows = domain === 'swarms' ? await swarmRows(context) : await boardRows(context);
    const visible = rows.filter(row => visibleId.test(row.id) &&
        (!listing || domain !== 'swarms' || matches(!!row.archived,input.view)));
    const project = (row: Row) => ({...metadata(root + '/' + row.id + '.json', 'file'),
        ...row, title: row.title.slice(0, 240)});
    if (listing) return directory(input, visible.map(project));
    if (input.method !== 'fs_read' && input.method !== 'fs_stat') deny('RESOURCE_NOT_DIRECTORY');
    const row = visible.find(item => item.id + '.json' === name);
    return project(row ?? deny());
}

async function authorize(context: ResourceContext, domain: string) {
    context.signal.throwIfAborted();
    await context.verify();
    context.require('superadmin.view');
    if (domain === 'swarms') context.require('swarms.use');
    if (domain === 'kanban') context.require('tools.use', 'superadmin_list_resources');
    context.signal.throwIfAborted();
}

export async function readSource(context: ResourceContext, input: ResourceRead): Promise<unknown> {
    const domain = inspectInput(context, input);
    await authorize(context, domain);
    const result = await dispatch(context, input, domain);
    await authorize(context, domain);
    return result;
}

function dispatch(context: ResourceContext, input: ResourceRead, domain: string) {
    switch (domain) {
        case 'files': return fileSource(context, input);
        case 'calendar': return calendarSource(context, input);
        case 'sessions': return sessionSource(context, input);
        case 'kanban':
        case 'swarms': return summarySource(context, input, domain);
        default: deny();
    }
}

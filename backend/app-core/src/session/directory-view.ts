import {FSError, type FSNode, type IFileSystem} from '@nestos/vfs-core';
import {browserTargetFolder, folderBrowserPath, resolveBrowserTarget} from '@nestos/app-contracts';
import type {ProjectFolder, ProjectService, RoomSummary, SessionDirectoryView, NavigationDirectory, ProjectNavigationView} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID} from '@nestos/common';
import {recentConversationPreview} from '../projects/conversation-directory';

const log = createModuleLogger('directory-view');
export type ListProjectRooms = (project: ProjectFolder) => Promise<RoomSummary[]>;
/** Flatten virtual containers locally; no browser round trip is needed for each group. */
export async function readDirectoryView(fs: IFileSystem, projects: ProjectService | undefined, path: string,
    options: {projectId?: string | null;includeAncestors?:boolean; includePaths?: readonly string[]} = {}, navigationRead?: () => Promise<ProjectNavigationView | undefined>,
    operationId = randomUUID(), listRooms?: ListProjectRooms): Promise<SessionDirectoryView> {
    const started = performance.now(), revision = fs.revision;
    const directories = new Map<string, NavigationDirectory & {path: string}>();
    try {
        const [directory, prepared] = await Promise.allSettled([flatten(fs, path, directories),
            prepareDirectoryProject(path, navigationRead ? navigationRead() : projects?.navigation({path, projectId: options.projectId}), operationId, listRooms)]);
        if (directory.status === 'rejected') throw directory.reason;
        if (prepared.status === 'rejected') throw prepared.reason;
        if(options.includeAncestors)for(const parent of ancestorPaths(path))if(!directories.has(parent))await flatten(fs,parent,directories);
        const directoryFailures = await readIncluded(fs, options.includePaths ?? [], directories, operationId, started);
        const nodes = directory.value, {project, navigation, rooms} = prepared.value;
        const stale = fs.revision !== revision;
        const result = {...(directoryFailures.length ? {directoryFailures} : {}), node: directories.get(path)!.node!, nodes, project, navigation, rooms,
            directories: directorySeeds(directories, nodes, fs.revision, stale)};
        log.info('directory.read', {operation: 'browser.directory', operationId, stage: 'aggregate', result: 'success', count: nodes.length, directoryCount: directories.size,
            durationMs: Math.round(performance.now() - started)});
        return result;
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        log.warn('directory.read', {operation: 'browser.directory', operationId, stage: 'aggregate', result: 'failure',
            code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'DIRECTORY_READ_FAILED', durationMs: Math.round(performance.now() - started)});
        throw error;
    }
}
async function prepareDirectoryProject(path: string, source: Promise<ProjectNavigationView | undefined> | undefined,
    operationId: string, listRooms?: ListProjectRooms) {
    const navigation = await source, target = resolveBrowserTarget(path), folder = browserTargetFolder(target, path);
    const project = navigation?.projects.filter(item => folder === item.path || folder.startsWith(item.path + '/'))
        .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
    const showRooms = project && (path === folderBrowserPath(project.path)
        || target.kind === 'project-conversations' && target.folder === project.path && !target.recent && !target.cursor && !target.archived);
    const rooms = showRooms && listRooms ? await readRoomSummaries(listRooms, project, operationId) : undefined;
    return {project, navigation, rooms};
}

async function readRoomSummaries(list: ListProjectRooms, project: ProjectFolder, operationId: string): Promise<NonNullable<SessionDirectoryView['rooms']>> {
    const started = performance.now();
    const fields = {operationId, stage: 'room-summaries'};
    try {
        const items = await list(project);
        log.debug('directory.read', {...fields, result: 'success', count: items.length, durationMs: Math.round(performance.now() - started)});
        return {items};
    } catch (error) {
        const raw = (error as {code?: unknown})?.code;
        const errorCode = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'ROOM_LIST_FAILED';
        log.warn('directory.read', {...fields, result: 'failure', code: errorCode, durationMs: Math.round(performance.now() - started)});
        return {items: [], errorCode};
    }
}
async function readIncluded(fs: IFileSystem, paths: readonly string[], directories: Map<string, NavigationDirectory & {path: string}>, operationId: string, started: number): Promise<NonNullable<SessionDirectoryView['directoryFailures']>> {
    if (paths.length > 64 || paths.some(path => typeof path !== 'string' || path.length > 4096)) throw new FSError('EINVAL', 'Invalid directory interests');
    const failures: NonNullable<SessionDirectoryView['directoryFailures']> = [];
    for (const path of new Set(paths)) if (!directories.has(path)) {
        try {await flatten(fs, path, directories);}
        catch (error) {
            const raw = (error as {code?: unknown})?.code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'DIRECTORY_READ_FAILED';
            failures.push({path, code});
            log.warn('directory.read', {operation: 'browser.directory', operationId, stage: 'included', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        }
    }
    return failures;
}
function ancestorPaths(path:string):string[] {
    const parts=path.split('/').filter(Boolean);
    if(parts.length>16)throw new FSError('ELOOP','Directory ancestry exceeds snapshot bound');
    return Array.from({length:parts.length},(_,index)=>'/'+parts.slice(0,index).join('/'));
}
function directorySeeds(directories: Map<string, NavigationDirectory & {path: string}>, entries: FSNode[], revision: number, stale: boolean): SessionDirectoryView['directories'] {
    const indices = new Map(entries.map((entry, index) => [entry, index]));
    return [...directories.values()].map(({nodes, ...directory}) => {
        const positions = nodes.map(node => indices.get(node));
        return positions.every(index => index !== undefined) ? {...directory, revision, stale, entryIndices: positions as number[]}
            : {...directory, revision, stale, nodes};
    });
}
async function flatten(fs: IFileSystem, path: string, directories: Map<string, NavigationDirectory & {path: string}>, ancestors = new Set<string>()): Promise<FSNode[]> {
    if (ancestors.has(path) || ancestors.size >= 16) throw new FSError('ELOOP', 'Cyclic directory projection');
    const [node, nodes] = await Promise.all([fs.driver.getNode(path), fs.driver.getChildren(path)]);
    if (!node) throw new FSError('ENOENT', 'Directory not found');
    if (node.type !== 'directory') throw new FSError('ENOTDIR', 'Not a directory');
    directories.set(path, {path, node, nodes, revision: fs.revision});
    const parents = new Set([...ancestors, path]);
    const rows = await Promise.all(nodes.filter(child => child.metadata.navigationHidden !== true).map(async child => {
        if (child.metadata.navigationTransparent !== true) return [child];
        const rows = await flatten(fs, String(child.metadata.directoryPath ?? child.path), directories, parents);
        const target = resolveBrowserTarget(child.path);
        if (target.kind === 'project-conversations' && target.recent) {
            directories.set(child.path, {path: child.path, node: child,
                nodes: recentConversationPreview(target.folder, rows), revision: fs.revision});
            return rows.filter(row => row.metadata.sessionFolder !== true);
        }
        return rows;
    }));
    return rows.flat();
}

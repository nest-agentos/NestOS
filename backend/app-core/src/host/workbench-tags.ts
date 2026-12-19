import {workflowChildren,workflowRoot, type WorkflowFamilyItem,folderBrowserPath, folderPathFromBrowserPath, parentBrowserPath, RESOURCE_TAGS_DOCUMENT, resolveBrowserTarget, roomPath, roomRoute, tagAttention, WORKBENCH_TAG_PAGE_SIZE, WORKSPACE_PATH} from '@nestos/app-contracts';
import type {LocalApplicationServices, ProjectFolder, ProjectTaggedEntry, RoomSummary, SessionMonitorPhase, WorkbenchTagPage, WorkbenchTagQuery, WorkbenchTagRow} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {ISessionRepository, SessionSummary} from '@nestos/llm-session/contracts';
import {FSError, type FSNode} from '@nestos/vfs-core';
import {readOrderedPage, type OrderedSource} from '../projects/conversation-page';
import {projectSessionGroups} from '../projects/project-session-groups';
import {folderSessionSummaries, sessionFamilies} from '../projects/session-family';
import {isManagementFolder} from '../superadmin/session-access';
import {SeqProjectTagStore, taggedFileOrderKey} from '../projects/tags/store';
import {RemoteSessionProjection} from '../session/remote-session-projection';
import {mapConcurrent} from '../utils/map-concurrent';
import {phaseFromLocalActivity, phaseFromNativeSession} from './session-monitor';
import {readUiDocuments} from './ui-documents';

const log = createModuleLogger('workbench-tags');
const batchSize = WORKBENCH_TAG_PAGE_SIZE;

type Candidate = Omit<WorkbenchTagRow, 'children'> & {orderKey: string; sessionId?: string; after?: string; children?: Candidate[]};
type Failure = WorkbenchTagPage['failures'][number];
type ReadRooms = (project: ProjectFolder,selection?:'unmanaged') => Promise<RoomSummary[]>;
type LegacyTags = {items: Record<string, string[]>; pinned: string[]};
type Page = Awaited<ReturnType<OrderedSource<Candidate>['read']>>;
type TagReader = Awaited<ReturnType<SeqProjectTagStore['reader']>>;
type Source = OrderedSource<Candidate>;
type ProjectSources = {project: ProjectFolder; sources: Source[]; failures: Failure[];
    catalog?: Awaited<ReturnType<TagReader['catalog']>>; close?(): Promise<void>};

const projectName = (project: ProjectFolder) => project.displayName ?? project.name;
type OrderKey = Pick<Candidate, 'activityAt' | 'orderKey'>;
const compare = (a: OrderKey, b: OrderKey) => b.activityAt - a.activityAt || (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0);
const sourceId = (project: ProjectFolder, source: string) => JSON.stringify([project.project.id, source]);
const phaseLabels = ['waiting-approval', 'waiting-input', 'blocked', 'waiting', 'failed', 'running'] as const;

export async function readWorkbenchTags(services: LocalApplicationServices, repository: ISessionRepository, query: WorkbenchTagQuery,
    readRooms: ReadRooms): Promise<WorkbenchTagPage> {
    const projects=services.projects as {withNavigationSnapshot?:<T>(read:()=>Promise<T>)=>Promise<T>};
    const read=()=>readTags(services,repository,query,readRooms);
    return projects.withNavigationSnapshot?.(read)??read();
}

async function readTags(services:LocalApplicationServices,repository:ISessionRepository,query:WorkbenchTagQuery,readRooms:ReadRooms){
    const started = performance.now(), operationId = randomUUID();
    const projects: ProjectSources[] = [];
    try {
        const {signature, cursor, tokens, boundary, selection} = parseQuery(query);
        if (query.familyParent) return await readFamilyChildren(services, repository, query.familyParent, readRooms);
        const {allowed, legacy, projectCount} = await prepareSources({services, repository, query, tokens, boundary, selection, readRooms}, projects, operationId);
        const page = await readOrderedPage(projects.flatMap(item => item.sources), cursor, batchSize, compare);
        const failures = [...projects.flatMap(project => project.failures), ...page.errors.map(({source, error}) => failure(JSON.parse(source)[0], error))];
        const rows = await presentRows(page.nodes, services, failures, query.expandedSessionKey);
        log.debug('workbench.tags.page', {operationId, stage: 'merge', result: failures.length ? 'partial' : 'success',
            code: failures[0]?.code, projectCount, count: page.nodes.length,
            expandedCount: rows.find(row => row.key === query.expandedSessionKey)?.children?.length ?? 0, durationMs: Math.round(performance.now() - started)});
        const last = page.nodes.at(-1);
        return {rows, failures,
            ...(page.cursor && last && {cursor: JSON.stringify([signature, page.cursor, last.activityAt, last.orderKey])}),
            ...(!query.cursor && {facets: facets(allowed, projects, legacy)})};
    } catch (error) {
        log.warn('workbench.tags.page', {operationId, stage: 'read', result: 'failure',
            code: failure('', error).code, durationMs: Math.round(performance.now() - started)});
        throw error;
    } finally {await Promise.allSettled(projects.map(item => item.close?.()));}
}

async function prepareSources(input: Omit<Context, 'legacy'>, projects: ProjectSources[], operationId: string) {
    const {services, repository, query} = input;
    const [folders, fs, documents] = await Promise.all([repository.listFolders(), services.vfs.openFileSystem('/'),
        readUiDocuments(services.vfs, [RESOURCE_TAGS_DOCUMENT])]);
    const allowed = await services.projects.list(folders);
    const scoped = input.selection.projectIds.size
        ? allowed.filter(project => input.selection.projectIds.has(project.project.id)) : allowed;
    const groups = projectSessionGroups(folders, allowed.map(project => project.path));
    const store = new SeqProjectTagStore(fs), legacy = readLegacy(documents[RESOURCE_TAGS_DOCUMENT]);
    const targets = query.cursor ? scoped : allowed;
    const [roots,readers] = await Promise.all([
        rootWindow(input, scoped.flatMap(project => groups.get(project.path) ?? []), operationId),
        store.navigationReaders(targets.map(project => project.project.id)).catch(error => {
            log.warn('workbench.tags.page', {operationId, stage: 'tag-index', result: 'fallback', code: failure('', error).code});
            return undefined;
        }),
    ]);
    const selected = new Set(scoped.map(project => project.project.id));
    await mapConcurrent(targets, 4, async project => {
        projects.push(await loadProject(project, groups.get(project.path) ?? [], store, {...input, legacy, roots, readers}, selected.has(project.project.id)));
    });
    return {allowed, legacy, projectCount: scoped.length};
}

async function presentRows(nodes: Candidate[], services: LocalApplicationServices, failures: Failure[], expandedSessionKey?: string): Promise<WorkbenchTagRow[]> {
    const ids = nodes.flatMap(node => node.sessionId && !node.phase ? [node.sessionId] : []);
    const activities = ids.length ? await services.kernel.kernel.sessionActivityPage?.(ids).catch(() => undefined) : undefined;
    return mapConcurrent(nodes, 8, async node => {
        const {sessionId} = node, row = publicRow(node);
        // Only project an already authorized page row. A hint never causes a lookup or a deeper traversal.
        if (sessionId && row.key === expandedSessionKey && node.children?.length) row.children = node.children.map(publicRow);
        if (!row.phase && sessionId) {
            const activity = activities?.get(sessionId);
            try {row.phase = activity ? phaseFromLocalActivity(activity) : await localPhase(services, sessionId);}
            catch (error) {
                const detail = failure(row.projectId, error);
                if (!failures.some(item => item.projectId === detail.projectId && item.code === detail.code)) failures.push(detail);
            }
        }
        return row;
    });
}
function publicRow({orderKey, sessionId, after, children, ...row}: Candidate): WorkbenchTagRow {
    return {...row, ...(children?.length && {hasChildren: true}),
        ...(children?.length && row.key.startsWith('remote:') && {children: children.map(publicRow)})};
}

async function readFamilyChildren(services: LocalApplicationServices, repository: ISessionRepository,
    parent: NonNullable<WorkbenchTagQuery['familyParent']>, readRooms: ReadRooms): Promise<WorkbenchTagPage> {
    if (typeof parent.projectId !== 'string' || typeof parent.path !== 'string' || parent.path.length > 1024)
        throw new FSError('EINVAL', 'Invalid session family');
    const folderRows = await repository.listFolders();
    const allowed = await services.projects.list(folderRows);
    const project = allowed.find(row => row.project.id === parent.projectId);
    if (!project) throw new FSError('ENOENT', 'Project unavailable');
    const route = roomRoute(parent.path);
    if (route?.chainId && route.branchId && route.projectId===project.project.id && services.roomWorkflows) {
        const view=await services.roomWorkflows.readBranch({operationId:randomUUID(),projectId:route.projectId,runId:route.chainId,branchId:route.branchId});
        return {rows:workflowChildren(route.projectId,view,route.invocationId).map(item=>publicRow(workflowRow(project,item))),failures:[]};
    }
    if (route?.roomId && !route.branchId && route.projectId === project.project.id) {
        const room = (await readRooms(project)).find(row => row.id === route.roomId);
        return {rows: room ? (swarm(project, room).children ?? []).map(publicRow) : [], failures: []};
    }
    const target = resolveBrowserTarget(parent.path);
    if (target.kind !== 'session') throw new FSError('EINVAL', 'Invalid session family');
    const manifest = await repository.getManifest(target.sessionId);
    const folders = projectSessionGroups(folderRows, allowed.map(row => row.path)).get(project.path);
    if (!manifest.folder || !folders?.includes(manifest.folder)) throw new FSError('ENOENT', 'Session family unavailable');
    const children = await localChildren(repository, project, manifest.folder, target.sessionId);
    const fs = await services.vfs.openFileSystem('/');
    const reader = await new SeqProjectTagStore(fs).reader(project.project.id);
    const tags = await reader.tags(children.map(child => child.key));
    return {rows: taggedChildren(children, tags).map(publicRow), failures: []};
}

function taggedChildren(children: Candidate[], tags: ReadonlyMap<string, string[]>) {
    return children.map(child => ({...child, tags: tags.get(child.key) ?? child.tags}));
}

async function localChildren(repository: ISessionRepository, project: ProjectFolder, folder: string, id: string): Promise<Candidate[]> {
    if (repository.listChildSummaries && !isManagementFolder(folder)) {
        const rows = await repository.listChildSummaries(id);
        return rows.filter(row => row.folder === folder).map(row => localRow(project, row));
    }
    const nodes = (await localFamilies(repository, project, folder)).flatMap(familyRows);
    return nodes.find(row => row.sessionId === id)?.children ?? [];
}

interface TagSelection {
    ids: string[];
    projectIds: Set<string>;
    userTags: string[];
    untagged: boolean;
}

const TAG_ID_PATTERN = /^(?:@all|@untagged|@project:[\w-]{1,128}|tag:.{1,32})$/u;

function parseTagSelection(query: WorkbenchTagQuery): TagSelection {
    const raw = query.selectedTagIds !== undefined ? query.selectedTagIds : [query.selectedTagId];
    if (!Array.isArray(raw) || raw.length > 32) throw new FSError('EINVAL', 'Invalid workbench tag query');
    const seen = new Set<string>(), projectIds = new Set<string>(), userTags: string[] = [];
    let untagged = false;
    for (const id of raw) {
        if (typeof id !== 'string' || !TAG_ID_PATTERN.test(id)) throw new FSError('EINVAL', 'Invalid workbench tag query');
        if (id === '@all' || seen.has(id)) continue;
        seen.add(id);
        if (id === '@untagged') untagged = true;
        else if (id.startsWith('@project:')) projectIds.add(id.slice(9));
        else if (id.startsWith('tag:')) userTags.push(id.slice(4).toLowerCase());
    }
    return {ids: [...seen].sort(), projectIds, userTags, untagged};
}

function parseQuery(query: WorkbenchTagQuery): {signature: string; tokens: string[]; selection: TagSelection; cursor?: string; boundary?: OrderKey} {
    if (!query || typeof query.query !== 'string' || query.query.length > 512 || typeof query.selectedTagId !== 'string'
        || !TAG_ID_PATTERN.test(query.selectedTagId)
        || query.expandedSessionKey !== undefined && (typeof query.expandedSessionKey !== 'string' || !/^session:.{1,1024}$/u.test(query.expandedSessionKey))
        || !['all', 'session', 'swarm', 'dream', 'file'].includes(query.kind) || !['all', 'attention', 'running'].includes(query.attentionOnly))
        throw new FSError('EINVAL', 'Invalid workbench tag query');
    const selection = parseTagSelection(query);
    const tokens = query.query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    const archived = query.archived === true;
    const signature = JSON.stringify([tokens, query.kind, query.attentionOnly, selection.ids, archived]);
    if (query.cursor === undefined) return {signature, tokens, selection};
    let decoded: unknown;
    try { if (typeof query.cursor === 'string' && query.cursor.length <= 1_048_576) decoded = JSON.parse(query.cursor); } catch { /* Reject below. */ }
    if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== signature || typeof decoded[1] !== 'string'
        || !Number.isFinite(decoded[2]) || typeof decoded[3] !== 'string')
        throw new FSError('EINVAL', 'Invalid workbench tag cursor');
    return {signature, tokens, selection, cursor: decoded[1], boundary: {activityAt: decoded[2], orderKey: decoded[3]}};
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string' && !!tag.trim()) : [];
function readLegacy(raw: unknown): LegacyTags {
    const data = raw && typeof raw === 'object' ? raw as Partial<LegacyTags> : {};
    return {items: Object.fromEntries(Object.entries(data.items ?? {}).map(([key, value]) => [key, strings(value)])), pinned: strings(data.pinned)};
}

function failure(projectId: string, error: unknown): Failure {
    const code = (error as {code?: unknown} | undefined)?.code;
    return {projectId, code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'TAG_SOURCE_UNAVAILABLE'};
}

function facets(allowed: ProjectFolder[], projects: ProjectSources[], legacy: LegacyTags): NonNullable<WorkbenchTagPage['facets']> {
    const labels = new Map<string, string>();
    for (const tag of [...Object.values(legacy.items).flat(), ...projects.flatMap(project => project.catalog?.tags ?? []), ...legacy.pinned])
        labels.set(tag.toLowerCase(), tag);
    return {projects: allowed.map(project => ({id: project.project.id, name: projectName(project)})),
        tags: [...labels.values()].sort((a, b) => a.localeCompare(b)), pinned: legacy.pinned,
        hasFiles: projects.some(item => item.catalog?.hasFiles)};
}

interface Context {
    services: LocalApplicationServices;
    repository: ISessionRepository;
    query: WorkbenchTagQuery;
    tokens: string[];
    selection: TagSelection;
    boundary?: OrderKey;
    readRooms: ReadRooms;
    roots?: Map<string, SessionSummary[]>;
    readers?: Map<string, TagReader>;
    legacy: LegacyTags;
}

async function rootWindow(context: Omit<Context, 'legacy'>, folders: string[], operationId: string) {
    const started = performance.now();
    const {query, repository, selection, tokens} = context;
    if (query.archived || query.attentionOnly !== 'all' || tokens.length || selection.userTags.length
        || selection.untagged || !['session', 'all'].includes(query.kind) || !repository.listChildSummaries) return;
    const allowed = folders.filter(folder => !isManagementFolder(folder));
    // Leave a candidate beyond the merged page so continuation is observable even with only local roots.
    const rows = await repository.listActiveRootWindow?.(allowed, batchSize + 2, context.boundary?.activityAt).catch(error => {
        log.warn('workbench.tags.page', {operationId, stage: 'root-window', result: 'fallback',
            code: failure('', error).code, durationMs: Math.round(performance.now() - started)});
        return undefined;
    });
    if (!rows) return;
    const groups = new Map(allowed.map(folder => [folder, [] as SessionSummary[]]));
    for (const row of rows) {
        const key = {activityAt:row.updatedAt, orderKey:folderBrowserPath(row.folder) + '/' + row.id};
        if (!context.boundary || compare(key,context.boundary)>0) groups.get(row.folder!)!.push(row);
    }
    return groups;
}

async function loadProject(project: ProjectFolder, groups: string[], store: SeqProjectTagStore, context: Context, selected: boolean): Promise<ProjectSources> {
    const result: ProjectSources = {project, sources: [], failures: []};
    try {
        const reader = context.readers?.get(project.project.id) ?? await store.reader(project.project.id);
        if (!context.query.cursor) result.catalog = await reader.catalog().catch(error => {
            result.failures.push(failure(project.project.id, error));
            return undefined;
        });
        if (selected) await projectSources(result, groups, reader, context);
    } catch (error) {result.failures.push(failure(project.project.id, error));}
    return result;
}

async function projectSources(result: ProjectSources, groups: string[], reader: TagReader, context: Context): Promise<void> {
    const {project} = result, {services, repository, query, readRooms, selection} = context;
    const includes = (kind: WorkbenchTagQuery['kind']) => query.kind === 'all' || query.kind === kind;
    const idle = query.attentionOnly === 'all';
    const wantArchived = query.archived === true;
    if (selection.userTags.length > 0 && !selection.untagged && !hasLegacyTagMatch(context.legacy, selection.userTags)) {
        result.sources.push(matchingSource(indexedTagSource(project, reader, context), reader, context));
        return;
    }
    if (!wantArchived && includes('file') && idle) result.sources.push(fileSource(project, reader));
    if (!wantArchived && includes('dream') && idle && services.dream) result.sources.push(singlePage(project, 'dream', async () => [dream(project)]));
    if (includes('swarm') && idle) result.sources.push(singlePage(project, 'swarm', async () => (await readRooms(project,services.roomWorkflows?'unmanaged':undefined))
        .filter(room=>!room.managed || !services.roomWorkflows).map(room => swarm(project, room))));
    if (includes('swarm') && idle && services.roomWorkflows) {
        const workflows=services.roomWorkflows;
        result.sources.push({id:sourceId(project,'workflow'),async read(cursor) {
            const page=await workflows.listRuns({projectId:project.project.id,operationId:randomUUID(),rootsOnly:true,archived:wantArchived,after:cursor?JSON.parse(cursor):undefined});
            return {nodes:page.runs.map(r=>workflowRow(project,workflowRoot(project.project.id,r))).sort(compare),
                nextCursor:page.next && JSON.stringify(page.next)};
        }});
    }
    if (includes('session')) {
        const unfiltered = idle && !wantArchived && !context.tokens.length && !selection.userTags.length && !selection.untagged;
        result.sources.push(...groups.filter(folder => context.roots?.get(folder)?.length !== 0).map(folder => unfiltered && repository.listChildSummaries && !isManagementFolder(folder)
            ? localRootSource(repository, project, folder, context.roots?.get(folder)) : localSource(repository, project, folder)));
        const timeline = await new RemoteSessionProjection(services.projects, undefined, services.archivedNativeDeletion?.pending).timeline(project, undefined, batchSize, {includeControls: false, archived: wantArchived, groupFamilies: true});
        result.close = () => timeline.close();
        result.sources.push(...timeline.sources.map(source => remoteSource(project, source, wantArchived)));
    }
    result.sources = result.sources.map(source => matchingSource(source, reader, context));
}

function hasLegacyTagMatch(legacy: LegacyTags, userTags: readonly string[]): boolean {
    const wanted = new Set(userTags);
    return Object.values(legacy.items).some(tags => tags.some(tag => wanted.has(tag.toLowerCase())));
}

function indexedTagSource(project: ProjectFolder, reader: TagReader, context: Context): Source {
    return singlePage(project, 'by-tag', async () => {
        const entries = await reader.byTags(context.selection.userTags);
        const rooms = entries.some(entry => entry.kind === 'swarm')
            ? new Map((await context.readRooms(project)).map(room => [room.id, room])) : undefined;
        const folders = new Set<string | null>(), candidates: Candidate[] = [];
        await mapConcurrent(entries, 8, async entry => {
            const candidate = await resolveIndexedEntry(project, entry, context);
            if (!candidate) return;
            const target = candidate.sessionId ? resolveBrowserTarget(candidate.path) : undefined;
            if (target?.kind === 'session') folders.add(folderPathFromBrowserPath(parentBrowserPath(candidate.path)));
            else {
                const roomId = candidate.kind === 'swarm' ? roomRoute(candidate.path)?.roomId : undefined;
                const room = roomId && rooms?.get(roomId);
                candidates.push(room ? {...swarm(project, room), tags: candidate.tags} : candidate);
            }
        });
        const tagged = new Set(entries.map(entry => entry.key));
        const families = await mapConcurrent([...folders], 4, folder => localFamilies(context.repository, project, folder));
        return [...candidates, ...families.flat().filter(node => familyRows(node).some(child => tagged.has(child.key)))].sort(compare);
    });
}

async function resolveIndexedEntry(project: ProjectFolder, entry: ProjectTaggedEntry, context: Context): Promise<Candidate | undefined> {
    const {query, services, repository} = context;
    const isFileKind = entry.kind === 'file' || entry.kind === 'directory';
    const matchesKind = query.kind === 'all' || (query.kind === 'file' ? isFileKind : entry.kind === query.kind);
    if (!matchesKind) return undefined;
    if (query.attentionOnly !== 'all' && entry.kind !== 'session') return undefined;
    if (isFileKind) return fileRow(project, entry);
    if (entry.kind === 'dream') return services.dream ? {...dream(project), tags: entry.tags} : undefined;
    if (entry.kind === 'swarm') return {...row(project, {kind: 'swarm', key: entry.key, path: entry.path, title: entry.title, activityAt: entry.updatedAt}), tags: entry.tags};
    if (!entry.key.startsWith('session:')) return {...row(project, {kind: 'session', key: entry.key, path: entry.path, title: entry.title, activityAt: entry.updatedAt}), tags: entry.tags};
    return resolveIndexedLocalSession(project, entry, repository);
}

async function resolveIndexedLocalSession(project: ProjectFolder, entry: ProjectTaggedEntry, repository: ISessionRepository): Promise<Candidate | undefined> {
    const id = entry.key.slice(8);
    if (await repository.isSessionDeletionPending?.(id)) return undefined;
    try {
        const manifest = await repository.getManifest(id);
        if (manifest.navigationHidden) return undefined;
        return {...localRow(project, {id, title: manifest.title, folder: manifest.folder, createdAt: manifest.createdAt, updatedAt: manifest.updatedAt, archivedAt: manifest.archivedAt}), tags: entry.tags};
    } catch {
        return undefined;
    }
}

function row(project: ProjectFolder, data: Pick<Candidate, 'kind' | 'path' | 'key' | 'title' | 'activityAt'>): Candidate {
    return {...data, projectId: project.project.id, projectName: projectName(project), orderKey: data.path, tags: []};
}

function localSource(repository: ISessionRepository, project: ProjectFolder, folder: string): Source {
    let groups: Promise<Candidate[]> | undefined;
    const cursorAfter = (item: OrderKey) => JSON.stringify([null, item.activityAt, item.orderKey]);
    return {id: sourceId(project, 'family:' + folder), cursorAfter, async read(cursor) {
        const {boundary} = sourcePosition(cursor);
        const families = await (groups ??= localFamilies(repository, project, folder));
        const rows = (boundary ? families.filter(node => compare(node, boundary) > 0) : families).slice(0, batchSize + 1);
        const nodes = rows.slice(0, batchSize);
        return {nodes, ...(rows.length > batchSize && {nextCursor: cursorAfter(nodes.at(-1)!)})};
    }};
}

function localRootSource(repository: ISessionRepository, project: ProjectFolder, folder: string, initial?: SessionSummary[]): Source {
    return {id: sourceId(project, 'roots:' + folder), cursorAfter: item => item.after!, async read(cursor) {
        if (initial) return {nodes: initial.map(item => localRow(project, item))};
        const {items, nextCursor} = await repository.listSummaryPage(folder, {cursor, limit: batchSize, rootsOnly: true, includeParentTitles: false});
        return {nodes: items.map(item => localRow(project, item)), nextCursor};
    }};
}

async function localFamilies(repository: ISessionRepository, project: ProjectFolder, folder: string | null): Promise<Candidate[]> {
    const sessions = await folderSessionSummaries(repository, folder);
    return [...sessionFamilies(sessions)].map(([root, members]) => localTree(project, root, members)).sort(compare);
}

function localTree(project: ProjectFolder, root: string, members: SessionSummary[]): Candidate {
    const rows = new Map(members.map(member => [member.id, localRow(project, member)]));
    for (const member of members) {
        if (member.id === root) continue;
        const parent = rows.get(member.parentSessionId ?? '') ?? rows.get(root)!;
        (parent.children ??= []).push(rows.get(member.id)!);
    }
    for (const row of rows.values()) row.children?.sort(compare);
    return rows.get(root)!;
}

function familyRows(node: Candidate): Candidate[] {
    return [node, ...node.children?.flatMap(familyRows) ?? []];
}

function localRow(project: ProjectFolder, item: SessionSummary): Candidate {
    const path = folderBrowserPath(item.folder ?? null) + '/' + item.id;
    const title = item.id.startsWith('twin-collection-') && item.title === 'Source collection' ? t('twin.sourceCollectionSession') : item.title;
    return {...row(project, {path, key: 'session:' + item.id, kind: 'session', title, activityAt: item.updatedAt}),
        sessionId: item.id, createdAt: item.createdAt, after: JSON.stringify([item.updatedAt, item.id]),
        ...(item.archivedAt !== undefined && {archived: true}), ...(item.hasChildren && {hasChildren: true})};
}

function remoteSource(project: ProjectFolder, source: OrderedSource<FSNode>, archived = false): Source {
    return {id: sourceId(project, source.id), async read(cursor) {
        const page = await source.read(cursor);
        return {nodes: page.nodes.map(item => remoteTree(project, item, archived)).sort(compare), nextCursor: page.nextCursor};
    }};
}

function remoteTree(project: ProjectFolder, root: FSNode, archived: boolean): Candidate {
    const nodes = [root, ...(root.metadata.familyChildren as FSNode[] | undefined ?? [])];
    const byId = new Map<string, Candidate>();
    const rows = nodes.map(item => {
        const meta = item.metadata, target = resolveBrowserTarget(item.path);
        const phase = phaseFromNativeSession({status: meta.remoteStatus as string | undefined,
            lastTurnResult: meta.remoteLastResult as string | undefined, statusDetails: meta.remoteStatusDetails as {activeFlags?: string[]} | undefined});
        const candidate = {...row(project, {kind: 'session', key: 'remote:' + item.path, path: item.path,
            title: String(meta.title ?? item.name), activityAt: item.modifiedAt}), createdAt: item.createdAt, phase,
            ...(typeof meta.harnessKind === 'string' && {harnessKind: meta.harnessKind}), ...(archived && {archived: true})};
        if (target.kind === 'remote' && target.nativeSessionId) byId.set(target.nativeSessionId, candidate);
        return candidate;
    });
    for (let index = 1; index < nodes.length; index++) {
        const meta = nodes[index]!.metadata;
        const parent = (meta.remoteSubagent as {parentSessionId?: string} | undefined)?.parentSessionId || meta.remoteParentSessionId;
        const owner = typeof parent === 'string' && byId.get(parent) || rows[0]!;
        (owner.children ??= []).push(rows[index]!);
    }
    return rows[0]!;
}

function fileSource(project: ProjectFolder, reader: TagReader): Source {
    return {id: sourceId(project, 'files'), cursorAfter: item => item.after!,
        async read(cursor) {
            const page = await reader.files(cursor, batchSize);
            return {nodes: page.entries.flatMap(file => fileRow(project, file) ?? []), nextCursor: page.nextCursor};
        }};
}

function fileRow(project: ProjectFolder, file: ProjectTaggedEntry): Candidate | undefined {
    let target;
    try {target = resolveBrowserTarget(file.path);} catch {return;}
    if (target.kind !== 'project-files' || target.path === WORKSPACE_PATH) return;
    const after = taggedFileOrderKey(file), relativePath = target.path.slice(WORKSPACE_PATH.length + 1);
    const path = folderBrowserPath(project.path) + '/@files/' + relativePath;
    return {...row(project, {kind: file.kind, key: file.key, path, title: file.title, activityAt: file.updatedAt}),
        tags: file.tags, relativePath, orderKey: after + '/' + project.project.id, after};
}

function singlePage(project: ProjectFolder, name: string, read: () => Promise<Candidate[]>): Source {
    return {id: sourceId(project, name), async read() {return {nodes: await read()};}};
}

function dream(project: ProjectFolder): Candidate {
    const id = project.project.id;
    return row(project, {kind: 'dream', key: 'dream:' + id, path: '@dream/' + encodeURIComponent(id),
        title: projectName(project) + ' · ' + t('dream.title'), activityAt: 0});
}

function workflowRow(project:ProjectFolder,item:WorkflowFamilyItem):Candidate {
    return {...row(project,{kind:'swarm',key:'workflow:'+item.path,path:item.path,title:item.title,activityAt:item.at}),
        progress:item.progress,createdAt:item.at,hasChildren:item.hasChildren,orderKey:item.path,...(item.archived && {archived:true})};
}
function swarm(project: ProjectFolder, room: RoomSummary): Candidate {
    const id = project.project.id;
    const entry = row(project, {kind: 'swarm', key: 'swarm:' + id + ':' + room.id, path: roomPath(id, room.id),
        title: room.title, activityAt: room.activityAt ?? room.updatedAt ?? room.createdAt ?? 0});
    const children = room.branches?.map(branch => row(project, {kind: 'swarm', key: entry.key + ':' + branch.id,
        path: roomPath(id, room.id, branch.id), title: branch.name, activityAt: branch.updatedAt}));
    return {...entry, createdAt: room.createdAt, ...(room.archivedAt !== undefined && {archived: true}), ...(children?.length && {children})};
}

function matchingSource(source: Source, reader: TagReader, context: Context): Source {
    if (!source.cursorAfter) source = keysetSource(source);
    return {...source, async read(cursor) {
        let page: Page;
        do {
            const start = cursor;
            page = await source.read(start);
            if (page.nextCursor && page.nextCursor === cursor) throw new FSError('EIO', 'Tag source cursor did not advance');
            cursor = page.nextCursor;
            const boundary = context.boundary;
            const candidates = boundary ? page.nodes.filter(node => compare(node, boundary) > 0) : page.nodes;
            const nodes = await matchesPage(candidates, reader, context);
            if (nodes.length || !cursor) return {nodes, nextCursor: cursor, resumeCursor: start};
        } while (cursor);
        return {nodes: []};
    }};
}

/** Retain the provider cursor and last emitted key, so removal before that key does not shift an offset. */
function keysetSource(source: Source): Source {
    return {id: source.id, cursorAfter: item => item.after!, async read(cursor) {
        const {upstream, boundary} = sourcePosition(cursor);
        const page = await source.read(upstream);
        if (page.nextCursor !== undefined && page.nextCursor === upstream) throw new FSError('EIO', 'Tag source cursor did not advance');
        return {
            nodes: page.nodes.filter(item => !boundary || compare(item, boundary) > 0).map(item => ({...item,
                after: JSON.stringify([upstream ?? null, item.activityAt, item.orderKey])})),
            nextCursor: page.nextCursor === undefined ? undefined : JSON.stringify([page.nextCursor, boundary?.activityAt ?? null, boundary?.orderKey ?? null]),
        };
    }};
}

function sourcePosition(cursor?: string): {upstream?: string; boundary?: OrderKey} {
    if (!cursor) return {};
    let value: unknown;
    try {value = JSON.parse(cursor);} catch {throw new FSError('EINVAL', 'Invalid tag source cursor');}
    if (!Array.isArray(value) || value.length !== 3 || value[0] !== null && typeof value[0] !== 'string')
        throw new FSError('EINVAL', 'Invalid tag source cursor');
    const [upstream, activityAt, orderKey] = value;
    if (activityAt === null && orderKey === null) return {upstream: upstream ?? undefined};
    if (!Number.isFinite(activityAt) || typeof orderKey !== 'string') throw new FSError('EINVAL', 'Invalid tag source position');
    return {upstream: upstream ?? undefined, boundary: {activityAt, orderKey}};
}

async function matchesPage(nodes: Candidate[], reader: TagReader, context: Context): Promise<Candidate[]> {
    const members = nodes.flatMap(familyRows);
    const tags = await reader.tags(members.filter(node => node.kind !== 'file' && node.kind !== 'directory').map(node => node.key));
    const hydrated = new Map(members.map(node => [node.key, {...node, tags: node.tags.length ? node.tags : tags.get(node.key) ?? context.legacy.items[node.key] ?? []}]));
    const wantArchived = context.query.archived === true;
    const matching = await mapConcurrent(members, 4, async node => {
        if (Boolean(node.archived) !== wantArchived) return;
        const tagsForRow = node.tags.length ? node.tags : tags.get(node.key) ?? context.legacy.items[node.key] ?? [];
        if (!matchesTag(tagsForRow, context.selection)) return;
        const withTags = {...node, tags: tagsForRow};
        const haystack = text(withTags);
        const unmatched = context.tokens.filter(token => !haystack.includes(token));
        if (unmatched.length && !phaseLabels.some(phase => matchPhase(phase, unmatched))) return;
        const needsPhase = context.query.attentionOnly !== 'all' || unmatched.length > 0;
        const phase = node.sessionId && needsPhase ? await localPhase(context.services, node.sessionId) : node.phase;
        const attention = tagAttention(phase);
        if (context.query.attentionOnly === 'attention' && attention !== 'failed' && attention !== 'attention') return;
        if (context.query.attentionOnly === 'running' && attention !== 'running') return;
        if (unmatched.length && !matchPhase(phase, unmatched)) return;
        return {...withTags, ...(phase && {phase})};
    });
    const byKey = new Map(matching.flatMap(node => node ? [[node.key, node] as const] : []));
    const hydrate = (node: Candidate): Candidate => {
        const row = byKey.get(node.key) ?? hydrated.get(node.key)!;
        const expanded = node.sessionId && node.key === context.query.expandedSessionKey;
        return {...row, children: expanded && node.children ? taggedChildren(node.children, tags) : node.children?.map(hydrate)};
    };
    return nodes.filter(node => familyRows(node).some(item => byKey.has(item.key))).map(hydrate);
}

function matchesTag(tags: string[], selection: TagSelection): boolean {
    if (!selection.untagged && !selection.userTags.length) return true;
    if (selection.untagged && tags.length === 0) return true;
    return selection.userTags.some(target => tags.some(tag => tag.toLowerCase() === target));
}

function text(node: Candidate): string {
    return [node.title, node.relativePath, node.projectName, ...node.tags].join(' ').toLowerCase();
}

function matchPhase(phase: SessionMonitorPhase | undefined, tokens: string[]): boolean {
    return !!phase && tokens.every(token => t(`workbench.monitor.${phase}`).toLowerCase().includes(token));
}

async function localPhase(services: LocalApplicationServices, id: string): Promise<SessionMonitorPhase | undefined> {
    try {return phaseFromLocalActivity(await services.kernel.kernel.sessionActivity?.(id));}
    catch (error) {
        if (failure('', error).code === 'SESSION_NOT_FOUND') return;
        throw error;
    }
}

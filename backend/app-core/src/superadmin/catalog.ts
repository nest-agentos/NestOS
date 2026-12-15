import {workbenchHash} from '@nestos/app-contracts/routing';
import {createModuleLogger, randomUUID, sha256HexSync} from '@nestos/common';
import {projectConversationsPath, resolveBrowserTarget} from '@nestos/app-contracts';
import { FSError, normalizeVirtualPath } from '@nestos/vfs-core';
import type { FlowDefinitionStore, ISessionRepository, VFSAgentService } from '@nestos/llm-session';
import type {
    ResourceRef,
    SuperadminActionName,
    SuperadminDegradedSource,
    SuperadminProjectFileReadRequest,
    SuperadminProjectFileReadResult,
    SuperadminResourceDetail,
    SuperadminResourceKind,
    SuperadminResourcePage,
    SuperadminResourceQuery,
    SuperadminResourceSummary,
    SuperadminRunRecord,
    SuperadminScheduleRecord,
} from '@nestos/app-contracts/superadmin';
import type { ProjectFolder, ProjectService } from '../projects/project-service';
import type { SuperadminAuthorizer } from './authorization';
import type { SuperadminHostPort } from './host-port';
import type { SuperadminStore } from './store';
import {identifyProject, resolveProjectTarget} from './project-target';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import type {RecentProjectSessions} from '@nestos/app-contracts/services';
import type {RecentNativeProjectSessions} from '../host/recent-project-sessions';
import {mapConcurrent} from '../utils/map-concurrent';
import type {UserEventService} from '../events/service';
import {inspectKanbanResource, kanbanUrl, listKanbanResources} from './kanban-resources';
import {readKanbanActivity, type KanbanActivityQuery} from './kanban-activity';
import {notificationResource, notificationSummary} from './notification-resources';
import {isManagementFolder} from './session-access';
import {isSuperadminSessionFolder} from './session-context';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SCAN = 500;
const MAX_ACTIVITY_REMOTE_PROJECTS = 24;
const ACTIVITY_REMOTE_TIMEOUT_MS = 8000;
const activityLog = createModuleLogger('superadmin-activity');
const DEFAULT_FILE_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 128 * 1024;
const CELLS_PROFILE_TIMEOUT_MS = 2500;
type SessionTime = 'createdAt' | 'updatedAt';

const BLOCKED_PATH_SEGMENTS = new Set(['.nestos', '.git', 'private', 'credentials', 'secrets']);
const BLOCKED_FILE_PATTERNS = [
    /(?:^|\/)\.env(?:\..+)?$/i,
    /\.(?:key|pem|p12|pfx|crt|cer|der)$/i,
    /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i,
    /(?:^|\/)(?:credentials|secrets?|tokens?)\.(?:json|ya?ml|toml|txt)$/i,
];

export interface SuperadminCatalogDependencies {
    authorizer: SuperadminAuthorizer;
    hostPort: SuperadminHostPort;
    store: SuperadminStore;
    projects: ProjectService;
    sessionRepository: ISessionRepository;
    agentService: VFSAgentService;
    flows?: Pick<FlowDefinitionStore, 'listDrafts'>;
    kanban?: () => LocalApplicationServices['kanban'];
    events?: UserEventService;
    recentProjectSessions?: (projectId: string) => Promise<RecentProjectSessions>;
    recentNativeProjectSessions?: (project: ProjectFolder, minimumActivityAt: number, signal: AbortSignal) => Promise<RecentNativeProjectSessions>;
    inspectExecution?: (sessionId: string) => Promise<Record<string, unknown>>;
}

interface CatalogCursorPayload {
    offset: number;
    queryHash: string;
    authRevision: number;
    asOf?: number;
    after?: [number, string];
}

/** Read-only authorized resource catalog and short-lived project document reader. */
export class SuperadminCatalogService {
    constructor(private readonly deps: SuperadminCatalogDependencies) {}

    async kanbanActivity(query: KanbanActivityQuery, signal: AbortSignal) {
        const operation = 'superadmin.kanban.activity', operationId = randomUUID(), started = Date.now();
        const revision = await this.deps.authorizer.require({capability: 'view', operation});
        const report = await readKanbanActivity(this.kanban(), query, this.userScope(), signal);
        if (revision !== await this.deps.authorizer.require({capability: 'view', operation})) {
            throw new FSError('ECONFLICT', 'Kanban report authorization changed during the query');
        }
        const coverage = report.boards.flatMap(board => [board.coverage.decisions, board.coverage.tasks]);
        const codes = [...new Set(coverage.flatMap(source => source.code ? [source.code] : []))];
        if (report.scannedBoardCount < report.boardCount) codes.push('KANBAN_ACTIVITY_BOARD_LIMIT');
        activityLog.info('kanban.activity', {operation, operationId, stage: 'read', result: report.complete ? 'success' : 'partial',
            codes, boards: report.scannedBoardCount, scanned: coverage.reduce((count, source) => count + source.scanned, 0),
            durationMs: Date.now() - started});
        return report;
    }

    async list(query: SuperadminResourceQuery = {}, requestingSessionId?: string): Promise<SuperadminResourcePage> {
        const authRevision = await this.deps.authorizer.require({ capability: 'view', operation: 'superadmin.catalog.list' });
        const limit = clampLimit(query.limit);
        if (query.activeWithinHours !== undefined || query.createdWithinHours !== undefined)
            return this.listSessionActivity(query, authRevision, limit, requestingSessionId);
        if (query.kind === 'kanban-decision' || query.kind === 'kanban-task') {
            const page = await listKanbanResources(this.kanban(), this.userScope(), this.deps.authorizer.capabilities().canOperate, query, authRevision, limit);
            if (authRevision !== this.deps.hostPort.authorizationRevision()) throw new FSError('ECONFLICT', 'Permission changed during Kanban lookup');
            return page;
        }
        const queryHash = queryDigest(query);
        const offset = query.cursor ? decodeCursor(query.cursor, queryHash, authRevision).offset : 0;

        const degradedSources: SuperadminDegradedSource[] = [];
        const notifications = query.kind === 'notification' ? await this.collectNotifications(query.status) : undefined;
        const collected = notifications?.items ?? await this.collectQuery(query, degradedSources);
        const filtered = applyFilters(collected, query);
        const sorted = sortSummaries(filtered, query.sortBy, query.sortOrder);

        const scanned = notifications?.scanned ?? collected.length;
        const bounded = sorted.slice(0, MAX_SCAN);
        const boundedSource = Boolean(notifications?.bounded)
            || query.kind === 'session' && !!query.projectId && scanned >= 50 && collected.some(item => item.source === 'cells');
        const complete = sorted.length <= MAX_SCAN && degradedSources.length === 0 && !boundedSource;
        const pageItems = bounded.slice(offset, offset + limit);
        const hasMore = offset + pageItems.length < bounded.length;

        return {
            items: pageItems,
            ...(complete ? { totalCount: bounded.length } : {}),
            countExact: complete && degradedSources.length === 0,
            scanned,
            complete,
            ...(sorted.length > MAX_SCAN ? { incompleteReason: `Results capped at ${MAX_SCAN} items; narrow your filters` }
                : degradedSources.length ? { incompleteReason: 'One or more Cells sources are degraded or offline' }
                    : boundedSource ? {incompleteReason: 'The source returned its bounded recent window'} : {}),
            ...(hasMore ? { nextCursor: encodeCursor({ offset: offset + pageItems.length, queryHash, authRevision }) } : {}),
            authorizationRevision: authRevision,
            ...(degradedSources.length ? { degradedSources } : {}),
        };
    }

    private async listSessionActivity(query: SuperadminResourceQuery, authRevision: number, limit: number,
        requestingSessionId?: string): Promise<SuperadminResourcePage> {
        const started = Date.now(), operationId = randomUUID();
        let result: SuperadminResourcePage;
        try {
            result = await this.readSessionActivity(query, authRevision, limit, requestingSessionId, started);
        } catch (error) {
            activityLog.warn('superadmin.sessions.activity', {operationId, stage: 'read', result: 'failure',
                code: activityError(error), durationMs: Date.now() - started});
            throw error;
        }
        activityLog.info('superadmin.sessions.activity', {operationId, stage: 'read', result: result.complete ? 'success' : 'partial',
            count: result.items.length, scanned: result.scanned, degradedCount: result.degradedSources?.length ?? 0, durationMs: Date.now() - started});
        return result;
    }

    private async readSessionActivity(query: SuperadminResourceQuery, revision: number, limit: number,
        requestingSessionId: string | undefined, now: number): Promise<SuperadminResourcePage> {
        const queryHash = queryDigest(query, requestingSessionId);
        const cursor = query.cursor ? decodeCursor(query.cursor, queryHash, revision) : undefined;
        const timeWindow = sessionWindow(query, cursor?.asOf ?? now, now);
        const timeField: SessionTime = query.createdWithinHours === undefined ? 'updatedAt' : 'createdAt';
        const projects = this.deps.projects.list();
        const [local, native] = await Promise.all([this.collectSessions(projects),
            projects.then(rows => this.collectNativeActivity(rows, Date.parse(timeWindow.fromUtc), query.projectId))]);
        if (revision !== this.deps.hostPort.authorizationRevision()) throw new FSError('ECONFLICT', 'Permission changed during activity read; refresh the query');
        const collected = [...local, ...native.items];
        const visible = collected.filter(row => !requestingSessionId || row.ref.scope !== this.userScope() || row.ref.id !== requestingSessionId);
        const filtered = applyFilters(visible.filter(row => Number.isFinite(row[timeField])), {...query, ...timeWindow}, timeField);
        const sorted = sortSummaries(filtered, timeField, 'desc');
        const {items, nextCursor} = activityPage(sorted, cursor, limit, queryHash, revision, Date.parse(timeWindow.toUtc), timeField);
        const missingDates = timeField === 'createdAt' && visible.some(row => !Number.isFinite(row.createdAt));
        const incompleteReason = native.degraded.length ? 'One or more Cells project histories are unavailable'
            : native.bounded ? 'Only the recent window of one or more Cells projects was read'
            : missingDates ? 'Creation time is unavailable for some sessions'
            : sorted.length > MAX_SCAN ? `Results capped at ${MAX_SCAN} items` : undefined;
        const complete = !incompleteReason;
        return {items, timeWindow, scanned: local.length + native.scanned, complete, countExact: complete, authorizationRevision: revision,
            ...(complete ? {totalCount: sorted.length} : {incompleteReason}),
            ...(native.degraded.length ? {degradedSources: native.degraded} : {}),
            ...(nextCursor ? {nextCursor} : {}),
        };
    }

    private async collectNativeActivity(projects: ProjectFolder[], minimumActivityAt: number, projectId?: string) {
        const requested = projectId ? projects.filter(project => project.project.id === projectId) : projects;
        if (projectId && !requested.length) throw new FSError('ENOENT', 'Project not found or unauthorized');
        const sources = requested.map(project => identifyProject(this.deps.projects, project, this.deps.hostPort.actorId))
            .filter(target => target.remote || target.root?.serverProjectId);
        const deadline = AbortSignal.timeout(ACTIVITY_REMOTE_TIMEOUT_MS);
        const pages = await mapConcurrent(sources.slice(0, MAX_ACTIVITY_REMOTE_PROJECTS), 4, target => this.readNativeActivity(target, minimumActivityAt, deadline));
        return {items: pages.flatMap(page => page.items), degraded: pages.flatMap(page => page.degraded),
            scanned: pages.reduce((sum, page) => sum + page.scanned, 0),
            bounded: sources.length > MAX_ACTIVITY_REMOTE_PROJECTS || pages.some(page => page.hasMore)};
    }

    private async readNativeActivity({project, root}: ReturnType<typeof identifyProject>, minimumActivityAt: number, signal: AbortSignal) {
        const scope = `cells:${root?.serverId ?? root?.connectionId ?? 'remote'}`;
        const source = project.displayName ?? project.name;
        const degraded = (code: string): SuperadminDegradedSource => ({scope, source, code, message: 'Project conversation source unavailable'});
        try {
            signal.throwIfAborted();
            if (!root?.connectionId || !root.serverProjectId || !this.deps.recentNativeProjectSessions)
                throw new FSError('ECAPABILITY', 'Native project history unavailable');
            const page = await this.deps.recentNativeProjectSessions(project, minimumActivityAt, signal);
            return {items: nativeSessionSummaries(page.sessions, scope, source), hasMore: page.hasMore, scanned: page.scanned,
                degraded: page.failures.map(failure => degraded(failure.code))};
        } catch (error) {return {items: [], hasMore: false, scanned: 0, degraded: [degraded(signal.aborted ? 'ETIMEDOUT' : activityError(error))]};}
    }

    async inspect(ref: ResourceRef): Promise<SuperadminResourceDetail> {
        const authRevision = await this.deps.authorizer.require({ capability: 'view', target: ref, operation: 'superadmin.catalog.inspect' });
        const special = await this.inspectScopedResource(ref);
        if (special) {
            if (authRevision !== this.deps.hostPort.authorizationRevision()) throw new FSError('ECONFLICT', 'Permission changed during resource lookup');
            return {...special, revisions: {authorizationRevision: authRevision, resourceRevision: special.summary.ref.revision ?? ''}};
        }
        if (ref.kind === 'session') throw new FSError('ENOENT', 'Session reference unavailable');
        const degraded: SuperadminDegradedSource[] = [];
        const items = await this.collectByKind(ref.kind, degraded);
        const summary = items.find(item => item.ref.id === ref.id && (!ref.scope || item.ref.scope === ref.scope));
        if (!summary) {
            throw new FSError('ENOENT', `Resource not found or unauthorized: ${ref.kind}:${ref.id}`);
        }
        const details = await this.loadDetailPayload(summary, authRevision);
        return {
            summary,
            revisions: {
                authorizationRevision: authRevision,
                ...(summary.ref.revision !== undefined ? { resourceRevision: summary.ref.revision } : {}),
                ...(details.controlRevision !== undefined ? { controlRevision: Number(details.controlRevision) } : {}),
            },
            details,
        };
    }

    private async inspectScopedResource(ref: ResourceRef) {
        const canOperate = this.deps.authorizer.capabilities().canOperate;
        if (ref.kind === 'kanban-decision' || ref.kind === 'kanban-task') {
            if (ref.scope !== this.userScope()) throw new FSError('EACCES', 'Kanban belongs to another user scope');
            return inspectKanbanResource(this.kanban(), ref, canOperate);
        }
        if (ref.kind === 'notification') {
            const row = await notificationResource(this.deps.events, this.userScope(), ref);
            return {summary: notificationSummary(row, this.userScope(), canOperate), details: {}};
        }
        if (ref.kind === 'session' && ref.scope === this.userScope()) {
            const manifest = await this.readLocalSession(ref.id, 'superadmin.catalog.inspect');
            const summary = this.summarizeLocalSession(manifest, await this.deps.projects.forFolder(manifest.folder));
            return {summary, details: await this.loadDetailPayload(summary, this.deps.hostPort.authorizationRevision())};
        }
        if (ref.kind === 'session' && ref.scope.startsWith('cells:') && ref.parentId) {
            const summary = (await this.collectRemoteSessions(ref.parentId, [])).find(row => row.ref.id === ref.id && row.ref.scope === ref.scope
                && row.ref.path === ref.path);
            if (!summary) throw new FSError('ENOENT', 'Remote session unavailable in the recent project window');
            return {summary, details: {...summary.metadata}};
        }
    }

    async readLocalSession(id: string, operation: string) {
        if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new FSError('ENOENT', 'Session reference unavailable');
        const repository = this.deps.sessionRepository;
        const manifest = await repository.getManifest(id);
        if (isManagementFolder(manifest.folder)) {
            if (!isSuperadminSessionFolder(manifest.folder)) throw new FSError('ENOENT', 'Management session unavailable');
            await this.deps.authorizer.require({capability: 'view', sessionId: id, operation});
        }
        return manifest;
    }

    private async collectQuery(query: SuperadminResourceQuery, degraded: SuperadminDegradedSource[]) {
        if (query.kind === 'session' && query.projectId) {
            const project = await this.deps.projects.get(query.projectId);
            if (this.deps.projects.fileSource(project).kind === 'remote') return this.collectRemoteSessions(query.projectId, degraded, project);
        }
        return this.collectByKind(query.kind, degraded);
    }

    async readProjectFile(request: SuperadminProjectFileReadRequest): Promise<SuperadminProjectFileReadResult> {
        await this.deps.authorizer.require({ capability: 'view', target: request.projectRef, operation: 'superadmin.project.file.read' });
        if (request.projectRef.kind !== 'project') {
            throw new FSError('EINVAL', 'Project file reads require a project resource reference');
        }
        const cleanPath = sanitizeRelativeProjectPath(request.path);
        const maxBytes = clampBytes(request.maxBytes);
        const target = await resolveProjectTarget(this.deps.projects, request.projectRef, this.deps.hostPort.actorId);
        const {project} = target;
        const source = target.remote ? 'cells' : 'local';
        const opened = await this.deps.projects.openFiles(project.path);
        try {
            const node = await opened.fs.driver.getNode(cleanPath);
            if (!node) throw new FSError('ENOENT', `File not found: ${cleanPath}`);
            if (node.type !== 'file') throw new FSError('EISDIR', `Path is not a regular file: ${cleanPath}`);
            let version: string | undefined;
            const raw = await opened.fs.driver.readContent(cleanPath, {
                encoding: 'binary', offset: 0, length: maxBytes + 1, onRevision: value => {version = value;},
            });
            await this.deps.authorizer.require({capability: 'view', target: request.projectRef, operation: 'superadmin.project.file.result'});
            const current = await resolveProjectTarget(this.deps.projects, request.projectRef, this.deps.hostPort.actorId);
            if (current.binding !== target.binding) throw new FSError('ECONFLICT', 'Project binding changed during the read');
            const bytes = new Uint8Array(raw);
            const truncated = bytes.byteLength > maxBytes;
            const slice = bytes.subarray(0, maxBytes);
            return {
                projectId: project.project.id,
                path: cleanPath,
                source,
                version: version ?? String(node.modifiedAt ?? project.updatedAt),
                content: new TextDecoder().decode(slice, {stream: truncated}),
                bytesRead: slice.byteLength,
                totalBytes: truncated ? undefined : bytes.byteLength,
                truncated,
            };
        } finally {
            await opened.dispose();
        }
    }

    async inspectProjectFile(request: SuperadminProjectFileReadRequest) {
        const operation = 'superadmin.project.file.metadata';
        await this.deps.authorizer.require({capability: 'view', target: request.projectRef, operation});
        const path = sanitizeRelativeProjectPath(request.path);
        const target = await resolveProjectTarget(this.deps.projects, request.projectRef, this.deps.hostPort.actorId);
        const opened = await this.deps.projects.openFiles(target.project.path);
        try {
            const file = await opened.fs.driver.getNode(path);
            if (!file || file.type !== 'file') throw new FSError('ENOENT', 'Project file unavailable');
            const current = await resolveProjectTarget(this.deps.projects, request.projectRef, this.deps.hostPort.actorId);
            if (current.binding !== target.binding) throw new FSError('ECONFLICT', 'Project binding changed during the lookup');
            await this.deps.authorizer.require({capability: 'view', target: request.projectRef, operation});
            return {projectId: target.ref.id, path, source: target.remote ? 'cells' : 'local',
                version: String(file.modifiedAt), size: file.size, contentAccess: 'browser'};
        } finally {await opened.dispose();}
    }

    private async collectByKind(kind: SuperadminResourceKind | undefined, degraded: SuperadminDegradedSource[]): Promise<SuperadminResourceSummary[]> {
        if (!kind) {
            const groups = await Promise.all([
                this.collectHost(),
                this.collectAccounts(),
                this.collectCellsNodes(degraded),
                this.collectProjects(degraded),
                this.collectModelConnections(),
                this.collectModelBudgets(),
                this.collectSchedules(),
                this.collectRuns(),
                this.collectSessions(),
                this.collectAgents(),
                this.collectFlows(),
                this.collectKanban(),
            ]);
            return groups.flat();
        }
        switch (kind) {
            case 'host': return this.collectHost();
            case 'account': return this.collectAccounts();
            case 'cells-node': return this.collectCellsNodes(degraded);
            case 'project': return this.collectProjects(degraded);
            case 'model-connection': return this.collectModelConnections();
            case 'model-budget': return this.collectModelBudgets();
            case 'schedule': return this.collectSchedules();
            case 'run': return this.collectRuns();
            case 'session': return this.collectSessions();
            case 'agent': return this.collectAgents();
            case 'flow': return this.collectFlows();
            case 'audit': return this.collectAudit();
            case 'kanban-board': return this.collectKanban();
            case 'mail-message':
            case 'swarm':
            case 'notification':
            case 'kanban-decision':
            case 'kanban-task':
            case 'project-file': return [];
        }
    }

    private async collectHost(): Promise<SuperadminResourceSummary[]> {
        const health = await this.deps.hostPort.health();
        return [{
            ref: { kind: 'host', scope: 'httpd:local', id: health.serviceId ?? 'local-httpd', revision: health.version ?? 'dev' },
            title: health.serviceId ?? 'local-httpd',
            subtitle: `${health.mode} (${health.version ?? 'dev'})`,
            status: health.ready ? 'ready' : 'starting',
            source: 'host',
            updatedAt: Date.now(),
            availableActions: [],
            metadata: { mode: health.mode, version: health.version ?? 'dev', uptimeMs: health.uptimeMs },
        }];
    }

    private async collectAccounts(): Promise<SuperadminResourceSummary[]> {
        const accounts = await this.deps.hostPort.listAccounts?.() ?? [];
        const visible = this.deps.hostPort.isAdmin
            ? accounts
            : accounts.filter(row => row.userId === this.deps.hostPort.actorId);
        return visible.map(row => ({
            ref: { kind: 'account', scope: 'httpd:accounts', id: row.userId, revision: String(row.revision) },
            title: row.userId,
            subtitle: `certs=${row.certificateCount}, superadmin.view=${row.superadminView}, superadmin.operate=${row.superadminOperate}`,
            status: row.active ? 'active' : 'disabled',
            source: 'host',
            availableActions: [],
            metadata: {
                active: row.active,
                certificateCount: row.certificateCount,
                superadminView: row.superadminView,
                superadminOperate: row.superadminOperate,
            },
        }));
    }

    private async collectModelBudgets(): Promise<SuperadminResourceSummary[]> {
        const budgets = await this.deps.hostPort.listModelBudgets?.() ?? [];
        const visible = this.deps.hostPort.isAdmin
            ? budgets
            : budgets.filter(row => row.userId === this.deps.hostPort.actorId);
        return visible.map(row => ({
            ref: { kind: 'model-budget', scope: 'httpd:budgets', id: row.userId, revision: String(row.revision) },
            title: row.userId,
            subtitle: row.monthlyTokens === null ? 'unlimited' : `${row.remaining ?? 0}/${row.monthlyTokens} remaining`,
            status: row.remaining !== null && row.remaining <= 0 ? 'exhausted' : 'active',
            source: 'host',
            availableActions: [],
            metadata: {
                monthlyTokens: row.monthlyTokens,
                settled: row.settled,
                reserved: row.reserved,
                unknown: row.unknown,
                remaining: row.remaining,
            },
        }));
    }

    private async collectCellsNodes(degraded: SuperadminDegradedSource[]): Promise<SuperadminResourceSummary[]> {
        const remote = this.deps.projects.remoteMounts;
        if (!remote) return [];
        const items: SuperadminResourceSummary[] = [];
        for (const conn of remote.connections()) {
            const status = remote.connectionStatus(conn.id);
            if (status === 'offline' || status === 'unknown') {
                degraded.push({
                    scope: `cells:${conn.id}`,
                    source: conn.name,
                    code: 'CELLS_NODE_UNAVAILABLE',
                    message: `Cells connection ${conn.name} is ${status}`,
                    lastObservedAt: Date.now(),
                });
            }
            items.push({
                ref: { kind: 'cells-node', scope: `cells:${conn.serverId ?? conn.id}`, id: conn.id },
                title: conn.name,
                subtitle: `${conn.protocol} · ${conn.endpoint}`,
                status,
                source: 'cells',
                serverId: conn.serverId ?? conn.id,
                degraded: status === 'offline',
                lastObservedAt: Date.now(),
                availableActions: [],
                metadata: { protocol: conn.protocol ?? null, serverId: conn.serverId ?? null },
            });
        }
        return items;
    }

    private async collectProjects(degraded: SuperadminDegradedSource[]): Promise<SuperadminResourceSummary[]> {
        const list = await this.deps.projects.list();
        const remote = this.deps.projects.remoteMounts;
        return Promise.all(list.map(async project => this.summarizeProject(project, remote, degraded)));
    }

    private async summarizeProject(
        project: ProjectFolder,
        remote: ProjectService['remoteMounts'],
        degraded: SuperadminDegradedSource[],
    ): Promise<SuperadminResourceSummary> {
        const source = this.deps.projects.fileSource(project).kind === 'remote' ? 'cells' : 'local';
        const mounts = remote?.list(project.project.id) ?? [];
        const rootMount = mounts.find(mount => mount.at === '/') ?? mounts[0];
        const offline = source === 'cells' && remote ? remote.projectOffline(project.project.id) : false;
        const mountDegraded = source === 'cells' && remote ? remote.degraded(project.project.id) : false;
        let profiles: string[] = [];
        if (source === 'cells' && remote && rootMount && !offline) {
            profiles = await readRemoteProfilesBounded(remote, project, degraded);
        }
        if (offline) {
            degraded.push({
                scope: `cells:${rootMount?.serverId ?? rootMount?.connectionId ?? project.project.id}`,
                source: project.displayName ?? project.name,
                code: 'CELLS_PROJECT_OFFLINE',
                message: `Cells project ${project.name} is offline`,
                lastObservedAt: Date.now(),
            });
        }
        return {
            ref: identifyProject(this.deps.projects, project, this.deps.hostPort.actorId).ref,
            title: project.displayName ?? project.name,
            subtitle: source === 'cells' ? `Cells (${rootMount?.serverProjectId ?? project.project.id})` : project.path,
            status: offline ? 'offline' : mountDegraded ? 'degraded' : 'ready',
            source,
            projectId: project.project.id,
            url: workbenchHash(projectConversationsPath(project.path)),
            mountId: rootMount?.mountId,
            serverId: rootMount?.serverId,
            profileId: profiles[0],
            updatedAt: project.updatedAt,
            degraded: offline || mountDegraded,
            availableActions: offline || !this.deps.authorizer.capabilities().canOperate ? []
                : source === 'cells' ? rootMount?.access === 'rw' ? ['session.create'] : [] : ['session.create', 'schedule.create'],
            metadata: {
                path: project.path,
                directory: project.project.directory,
                access: rootMount?.access ?? 'rw',
                serverProjectId: rootMount?.serverProjectId ?? null,
                profiles: profiles.join(','),
            },
        };
    }

    private async collectModelConnections(): Promise<SuperadminResourceSummary[]> {
        const connections = await this.deps.agentService.getConnections();
        return connections.map(conn => ({
            ref: { kind: 'model-connection', scope: 'httpd:models', id: conn.id },
            title: conn.name,
            subtitle: `${conn.providerId} · ${conn.model ?? ''}`,
            status: conn.enabled ? 'enabled' : 'disabled',
            source: 'host',
            availableActions: [],
            metadata: { provider: conn.providerId, model: conn.model ?? null, enabled: conn.enabled },
        }));
    }

    private async collectAgents(): Promise<SuperadminResourceSummary[]> {
        const agents = await this.deps.agentService.getAgents();
        return agents.map(agent => ({
            ref: { kind: 'agent', scope: 'httpd:agents', id: agent.id },
            title: agent.name || agent.id,
            subtitle: agent.description ?? agent.id,
            status: 'ready',
            source: 'host',
            availableActions: [],
        }));
    }

    private async collectFlows(): Promise<SuperadminResourceSummary[]> {
        if (!this.deps.flows) return [];
        const drafts = await this.deps.flows.listDrafts();
        return drafts.map(flow => ({
            ref: { kind: 'flow', scope: 'httpd:flows', id: String(flow.id), revision: String(flow.draftVersion) },
            title: flow.name,
            subtitle: `v${flow.draftVersion} · ${flow.nodes.length} nodes`,
            status: 'ready',
            source: 'host',
            updatedAt: flow.updatedAt,
            availableActions: [],
        }));
    }

    private async collectSessions(projectReads = this.deps.projects.list()): Promise<SuperadminResourceSummary[]> {
        const [sessions, projects, bindings] = await Promise.all([
            this.deps.sessionRepository.listSummaries?.() ?? this.deps.sessionRepository.list(), projectReads,
            this.deps.store.listSessions(this.deps.hostPort.actorId),
        ]);
        const byPathLength = [...projects].sort((a, b) => b.path.length - a.path.length);
        const owned = new Set(bindings.map(row => row.sessionId));
        return sessions.flatMap(session => {
            if (isManagementFolder(session.folder) && !(owned.has(session.id) && isSuperadminSessionFolder(session.folder))) return [];
            const folder = session.folder ?? '';
            const project = byPathLength.find(row => folder === row.path || folder.startsWith(row.path + '/'));
            return [this.summarizeLocalSession(session, project)];
        });
    }

    summarizeLocalSession(session: {id: string; title?: string; folder?: string | null; createdAt?: number; updatedAt?: number; lastModified?: number},
        project?: ProjectFolder): SuperadminResourceSummary {
        const folder = session.folder ?? '', managed = isSuperadminSessionFolder(folder);
        return {ref: {kind: 'session', scope: this.userScope(), id: session.id}, title: session.title || session.id,
            subtitle: session.folder ?? undefined, projectId: managed ? 'root' : project?.project.id, projectName: project?.displayName ?? project?.name,
            url: workbenchHash(session.id, managed ? 'root' : project?.project.id),
            status: 'ready', source: 'local', createdAt: session.createdAt, updatedAt: session.lastModified ?? session.updatedAt,
            availableActions: !managed && this.deps.authorizer.capabilities().canOperate ? ['session.stop'] : [], metadata: {folder: session.folder ?? null}};
    }

    private async collectRemoteSessions(projectId: string, degraded: SuperadminDegradedSource[], known?: ProjectFolder): Promise<SuperadminResourceSummary[]> {
        const project = known ?? await this.deps.projects.get(projectId);
        const {ref} = identifyProject(this.deps.projects, project, this.deps.hostPort.actorId);
        if (!ref.scope.startsWith('cells:') || !this.deps.recentProjectSessions) throw new FSError('ECAPABILITY', 'Remote session catalog unavailable');
        const page = await this.deps.recentProjectSessions(projectId);
        for (const failure of page.failures) degraded.push({scope: ref.scope, source: project.displayName ?? project.name,
            code: failure.code, message: 'Project conversation source unavailable'});
        return nativeSessionSummaries(page.sessions, ref.scope, project.displayName ?? project.name);
    }

    private async collectNotifications(status?: string) {
        if (!this.deps.events) throw new FSError('ECAPABILITY', 'Notification journal unavailable');
        if (status && status !== 'read' && status !== 'unread') throw new FSError('EINVAL', 'Notification status must be read or unread');
        const page = await this.deps.events.queryNotifications(200, status ? status === 'read' : undefined);
        const canOperate = this.deps.authorizer.capabilities().canOperate;
        return {items: page.items.map(row => notificationSummary(row, this.userScope(), canOperate)),
            scanned: page.scanned, bounded: page.matched > page.items.length};
    }

    private async collectSchedules(): Promise<SuperadminResourceSummary[]> {
        const schedules = await this.deps.store.listSchedules();
        return schedules.map(scheduleToSummary);
    }

    private async collectRuns(): Promise<SuperadminResourceSummary[]> {
        const runs = await this.deps.store.listRuns();
        return runs.map(runToSummary);
    }

    private async collectAudit(): Promise<SuperadminResourceSummary[]> {
        const rows = await this.deps.hostPort.readAuditSummary?.({ limit: 100 }) ?? [];
        const visible = this.deps.hostPort.isAdmin
            ? rows
            : rows.filter(row => row.userId === this.deps.hostPort.actorId);
        return visible.map((row, index) => ({
            ref: {kind: 'audit', scope: 'httpd:audit', id: row.eventId ?? `${row.time}:${index}`},
            title: row.event,
            subtitle: [row.userId, row.operation, row.code].filter(Boolean).join(' · '),
            status: row.result ?? 'info',
            source: 'host',
            updatedAt: Date.parse(row.time) || undefined,
            availableActions: [],
            metadata: {
                userId: row.userId ?? null,
                code: row.code ?? null,
                stage: row.stage ?? null,
                requestId: row.requestId ?? null,
                operationId: row.operationId ?? null,
                confirmationId: row.confirmationId ?? null,
                sessionId: row.sessionId ?? null,
                clientId: row.clientId ?? null,
                grantId: row.grantId ?? null,
                deniedLayer: row.deniedLayer ?? null,
                reasonCode: row.reasonCode ?? null,
                taskId: row.taskId ?? null,
                effectId: row.effectId ?? null,
                batchId: row.batchId ?? null,
                initiatorId: row.initiatorId ?? null,
                confirmedBy: row.confirmedBy ?? null,
                targetKind: row.targetKind ?? null,
                targetScope: row.targetScope ?? null,
                targetId: row.targetId ?? null,
                runId: row.runId ?? null,
                scheduleId: row.scheduleId ?? null,
                durationMs: row.durationMs ?? null,
            },
        }));
    }

    private async collectKanban(): Promise<SuperadminResourceSummary[]> {
        const client = this.deps.kanban?.();
        const boards = await client?.catalog() ?? [];
        const canOperate = this.deps.authorizer.capabilities().canOperate;
        return boards.filter(board => !board.deletedAt).map(board => ({
            ref: {kind: 'kanban-board', scope: `user:${this.deps.hostPort.actorId}`, id: board.id, revision: String(board.revision)},
            title: board.title, source: 'local', status: board.executionControl?.paused ? 'paused' : 'active',
            url: kanbanUrl(board.id),
            projectId: board.scope.kind === 'project' ? board.scope.projectId : undefined,
            metadata: {items: board.items.length},
            availableActions: canOperate ? [client?.startRecordConversation ? 'kanban.decision.discuss' : 'kanban.decision.create', board.executionControl?.paused ? 'kanban.resume' : 'kanban.pause'] : [],
        }));
    }

    private userScope(): string { return `user:${this.deps.hostPort.actorId}`; }

    private kanban() {
        const client = this.deps.kanban?.();
        if (!client) throw new FSError('ECAPABILITY', 'Kanban unavailable');
        return client;
    }

    private async loadDetailPayload(summary: SuperadminResourceSummary, authRevision: number): Promise<Record<string, unknown>> {
        if (summary.ref.kind === 'session' && this.deps.inspectExecution) {
            return {...summary.metadata, authRevision, ...await this.deps.inspectExecution(summary.ref.id)};
        }
        if (summary.ref.kind === 'schedule') {
            const schedule = await this.deps.store.getSchedule(summary.ref.id);
            return schedule ? { ...schedule, authRevision } : {};
        }
        if (summary.ref.kind === 'run') {
            const run = await this.deps.store.getRun(summary.ref.id);
            return run ? { ...run, authRevision } : {};
        }
        return { ...summary.metadata, authRevision };
    }
}

function sessionWindow(query: SuperadminResourceQuery, asOf: number, now: number) {
    const hours = query.createdWithinHours ?? query.activeWithinHours;
    if (query.kind !== 'session' || hours === undefined || !Number.isSafeInteger(hours) || hours < 1 || hours > 168
        || query.fromUtc !== undefined || query.toUtc !== undefined || query.createdWithinHours !== undefined && query.activeWithinHours !== undefined) {
        throw new FSError('EINVAL', 'Choose one session time window of 1–168 hours');
    }
    if (!Number.isSafeInteger(asOf) || asOf > now || asOf < hours * 3_600_000)
        throw new FSError('EINVAL', 'Invalid session activity cursor time');
    return {fromUtc: new Date(asOf - hours * 3_600_000).toISOString(), toUtc: new Date(asOf).toISOString()};
}

function activityPage(rows: SuperadminResourceSummary[], cursor: CatalogCursorPayload | undefined, limit: number,
    queryHash: string, authRevision: number, asOf: number, timeField: SessionTime) {
    const offset = cursor?.offset ?? 0, after = cursor?.after;
    const remaining = after ? rows.filter(row => row[timeField]! < after[0]
        || row[timeField] === after[0] && resourceOrderKey(row).localeCompare(after[1]) > 0) : rows.slice(offset);
    const maximum = Math.max(0, MAX_SCAN - offset);
    const items = remaining.slice(0, Math.min(limit, maximum)), last = items.at(-1);
    const nextCursor = last && items.length < Math.min(remaining.length, maximum)
        ? encodeCursor({offset: offset + items.length, queryHash, authRevision, asOf, after: [last[timeField]!, resourceOrderKey(last)]}) : undefined;
    return {items, nextCursor};
}

function resourceOrderKey(row: SuperadminResourceSummary): string {return row.url ?? row.ref.id;}

function activityError(error: unknown): string {
    const code = (error as {code?: unknown} | undefined)?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SESSION_ACTIVITY_READ_FAILED';
}

function nativeSessionSummaries(rows: RecentProjectSessions['sessions'], scope: string, projectName: string): SuperadminResourceSummary[] {
    return rows.flatMap(row => {
        const target = resolveBrowserTarget(row.path);
        if (target.kind !== 'remote' || !target.nativeSessionId) return [];
        return [{ref: {kind: 'session', scope, id: target.nativeSessionId, parentId: row.projectId, path: row.path},
            title: row.title, projectId: row.projectId, projectName, url: workbenchHash(row.path, row.projectId), source: 'cells',
            status: row.phase, createdAt: row.createdAt, updatedAt: row.activityAt, availableActions: [], metadata: {harness: row.harnessLabel ?? null}}];
    });
}

async function readRemoteProfilesBounded(
    remote: NonNullable<ProjectService['remoteMounts']>,
    project: ProjectFolder,
    degraded: SuperadminDegradedSource[],
): Promise<string[]> {
    try {
        const result = await Promise.race([
            (async () => {
                const client = await remote.projectHarness(project.project.id, { timeoutMs: CELLS_PROFILE_TIMEOUT_MS });
                try {
                    const desc = await client.profiles({ timeoutMs: CELLS_PROFILE_TIMEOUT_MS });
                    return desc.profiles.filter(p => p.projectRuntime).map(p => p.id);
                } finally {
                    await client.close();
                }
            })(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new FSError('ETIMEDOUT', 'Cells profile query timed out')), CELLS_PROFILE_TIMEOUT_MS)),
        ]);
        return result;
    } catch (error) {
        degraded.push({
            scope: `cells:${project.project.id}`,
            source: project.displayName ?? project.name,
            code: (error as { code?: string }).code ?? 'CELLS_PROFILE_UNAVAILABLE',
            message: error instanceof Error ? error.message : 'Cells profile query failed',
            lastObservedAt: Date.now(),
        });
        return [];
    }
}

export function scheduleToSummary(schedule: SuperadminScheduleRecord): SuperadminResourceSummary {
    const actions: SuperadminActionName[] = [];
    if (schedule.status === 'active') actions.push('schedule.pause', 'schedule.run_now', 'schedule.cancel');
    else if (schedule.status === 'paused' || schedule.status === 'needs_reconfirmation') actions.push('schedule.resume', 'schedule.cancel');
    return {
        ref: { kind: 'schedule', scope: `user:${schedule.ownerId}`, id: schedule.scheduleId, revision: String(schedule.controlRevision) },
        title: schedule.title,
        subtitle: `${schedule.target.id} · runs=${schedule.runCount}`,
        status: schedule.status,
        source: schedule.target.scope.startsWith('cells:') ? 'cells' : 'local',
        projectId: schedule.target.id,
        profileId: schedule.profileId,
        updatedAt: schedule.updatedAt,
        availableActions: actions,
        metadata: {
            controlRevision: schedule.controlRevision,
            authorizationRevision: schedule.authorizationRevision,
            nextRunAt: schedule.nextRunAt ?? null,
            lastErrorCode: schedule.lastErrorCode ?? null,
        },
    };
}

export function runToSummary(run: SuperadminRunRecord): SuperadminResourceSummary {
    const actions: SuperadminActionName[] = [];
    if (run.slotHeld || ['reserved', 'submitting', 'accepted', 'running', 'waiting_approval', 'unknown'].includes(run.stage)) {
        actions.push('run.reconcile', 'run.cancel');
        if (run.stage === 'unknown' || run.slotHeld) actions.push('run.abandon');
    }
    return {
        ref: { kind: 'run', scope: `user:${run.ownerId}`, id: run.runId, revision: String(run.updatedAt) },
        title: `${run.target.id} (${run.operationId.slice(0, 8)})`,
        subtitle: run.errorCode ? `${run.stage} · ${run.errorCode}` : run.stage,
        status: run.stage,
        source: run.target.scope.startsWith('cells:') ? 'cells' : 'local',
        projectId: run.target.id,
        profileId: run.profileId,
        updatedAt: run.scheduledAt,
        availableActions: actions,
        metadata: {
            operationId: run.operationId,
            scheduleId: run.scheduleId ?? null,
            targetSessionId: run.targetSessionId ?? null,
            targetSessionUrl: run.targetSessionUrl ?? null,
            errorCode: run.errorCode ?? null,
            slotHeld: run.slotHeld,
        },
    };
}

function applyFilters(items: SuperadminResourceSummary[], query: SuperadminResourceQuery, timeField: SessionTime = 'updatedAt'): SuperadminResourceSummary[] {
    const keyword = query.query?.trim().toLowerCase();
    const fromMs = query.fromUtc ? Date.parse(query.fromUtc) : undefined;
    const toMs = query.toUtc ? Date.parse(query.toUtc) : undefined;
    if (query.fromUtc && !Number.isFinite(fromMs)) throw new FSError('EINVAL', 'Invalid fromUtc timestamp');
    if (query.toUtc && !Number.isFinite(toMs)) throw new FSError('EINVAL', 'Invalid toUtc timestamp');

    return items.filter(item => {
        if (query.projectId && item.projectId !== query.projectId) return false;
        if (query.profile && item.profileId !== query.profile) return false;
        if (query.status && item.status !== query.status) return false;
        if (query.errorCode && item.metadata?.errorCode !== query.errorCode && item.metadata?.lastErrorCode !== query.errorCode) return false;
        if (fromMs !== undefined && (item[timeField] ?? 0) < fromMs) return false;
        if (toMs !== undefined && (item[timeField] ?? 0) > toMs) return false;
        if (keyword) {
            const haystack = `${item.title} ${item.subtitle ?? ''} ${item.ref.id}`.toLowerCase();
            if (!haystack.includes(keyword)) return false;
        }
        return true;
    });
}

function sortSummaries(
    items: SuperadminResourceSummary[],
    sortBy: SuperadminResourceQuery['sortBy'] = 'updatedAt',
    sortOrder: SuperadminResourceQuery['sortOrder'] = 'desc',
): SuperadminResourceSummary[] {
    const dir = sortOrder === 'asc' ? 1 : -1;
    return [...items].sort((a, b) => {
        if (sortBy === 'title') return dir * a.title.localeCompare(b.title);
        if (sortBy === 'status') return dir * (a.status ?? '').localeCompare(b.status ?? '');
        return dir * ((a[sortBy] ?? 0) - (b[sortBy] ?? 0)) || resourceOrderKey(a).localeCompare(resourceOrderKey(b));
    });
}

export function sanitizeRelativeProjectPath(raw: string): string {
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || raw.includes('\\')) {
        throw new FSError('EINVAL', 'Invalid project file path');
    }
    if (raw.split('/').some(seg => seg === '..')) {
        throw new FSError('EACCES', 'Parent traversal is forbidden in project file paths');
    }
    const normalized = normalizeVirtualPath('/' + raw.replace(/^\/+/, ''));
    if (normalized === '/' || normalized.startsWith('/etc/llm')) {
        throw new FSError('EACCES', 'Restricted path cannot be read');
    }
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some(seg => BLOCKED_PATH_SEGMENTS.has(seg))) {
        throw new FSError('EACCES', 'Private or credential directory cannot be read');
    }
    if (BLOCKED_FILE_PATTERNS.some(pattern => pattern.test(normalized))) {
        throw new FSError('EACCES', 'Credential or key file cannot be read');
    }
    return normalized;
}

function clampLimit(limit?: number): number {
    if (limit === undefined) return DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new FSError('EINVAL', 'Invalid limit');
    return Math.min(limit, MAX_LIMIT);
}

function clampBytes(bytes?: number): number {
    if (bytes === undefined) return DEFAULT_FILE_BYTES;
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw new FSError('EINVAL', 'Invalid maxBytes');
    return Math.min(bytes, MAX_FILE_BYTES);
}

function queryDigest(query: SuperadminResourceQuery, requestingSessionId?: string): string {
    const { cursor: _cursor, ...rest } = query;
    return sha256HexSync(JSON.stringify({...rest, ...(requestingSessionId ? {requestingSessionId} : {})}));
}

function encodeCursor(payload: CatalogCursorPayload): string {
    return encodeURIComponent(JSON.stringify(payload));
}

function decodeCursor(cursor: string, queryHash: string, authRevision: number): CatalogCursorPayload {
    let parsed: CatalogCursorPayload;
    try {
        parsed = JSON.parse(decodeURIComponent(cursor)) as CatalogCursorPayload;
    } catch {
        throw new FSError('EINVAL', 'Invalid pagination cursor');
    }
    if (!parsed || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || parsed.queryHash !== queryHash) {
        throw new FSError('ECONFLICT', 'Pagination cursor does not match query filters');
    }
    if (parsed.after !== undefined && (!Array.isArray(parsed.after) || parsed.after.length !== 2 || !Number.isSafeInteger(parsed.after[0])
        || typeof parsed.after[1] !== 'string')) throw new FSError('EINVAL', 'Invalid session activity position');
    if (parsed.authRevision !== authRevision) {
        throw new FSError('ECONFLICT', 'Pagination cursor expired because permissions changed');
    }
    return parsed;
}

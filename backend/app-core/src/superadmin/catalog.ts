import { sha256HexSync } from '@nestos/common';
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

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SCAN = 500;
const DEFAULT_FILE_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 128 * 1024;
const CELLS_PROFILE_TIMEOUT_MS = 2500;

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
    inspectExecution?: (sessionId: string) => Promise<Record<string, unknown>>;
}

interface CatalogCursorPayload {
    offset: number;
    queryHash: string;
    authRevision: number;
}

/** Read-only authorized resource catalog and short-lived project document reader. */
export class SuperadminCatalogService {
    constructor(private readonly deps: SuperadminCatalogDependencies) {}

    async list(query: SuperadminResourceQuery = {}): Promise<SuperadminResourcePage> {
        const authRevision = await this.deps.authorizer.require({ capability: 'view', operation: 'superadmin.catalog.list' });
        const limit = clampLimit(query.limit);
        const queryHash = queryDigest(query);
        const offset = query.cursor ? decodeCursor(query.cursor, queryHash, authRevision) : 0;

        const degradedSources: SuperadminDegradedSource[] = [];
        const collected = await this.collectByKind(query.kind, degradedSources);
        const filtered = applyFilters(collected, query);
        const sorted = sortSummaries(filtered, query.sortBy, query.sortOrder);

        const scanned = collected.length;
        const bounded = sorted.slice(0, MAX_SCAN);
        const complete = sorted.length <= MAX_SCAN && degradedSources.length === 0;
        const pageItems = bounded.slice(offset, offset + limit);
        const hasMore = offset + pageItems.length < bounded.length;

        return {
            items: pageItems,
            ...(complete ? { totalCount: bounded.length } : {}),
            countExact: complete && degradedSources.length === 0,
            scanned,
            complete,
            ...(sorted.length > MAX_SCAN ? { incompleteReason: `Results capped at ${MAX_SCAN} items; narrow your filters` }
                : degradedSources.length ? { incompleteReason: 'One or more Cells sources are degraded or offline' } : {}),
            ...(hasMore ? { nextCursor: encodeCursor({ offset: offset + pageItems.length, queryHash, authRevision }) } : {}),
            authorizationRevision: authRevision,
            ...(degradedSources.length ? { degradedSources } : {}),
        };
    }

    async inspect(ref: ResourceRef): Promise<SuperadminResourceDetail> {
        const authRevision = await this.deps.authorizer.require({ capability: 'view', target: ref, operation: 'superadmin.catalog.inspect' });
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

    private async collectSessions(): Promise<SuperadminResourceSummary[]> {
        const sessions = await (this.deps.sessionRepository.listSummaries?.() ?? this.deps.sessionRepository.list());
        return sessions.map(session => {
            const rawUpdated = 'lastModified' in session ? session.lastModified : (session as { updatedAt?: number }).updatedAt;
            return {
                ref: { kind: 'session', scope: `user:${this.deps.hostPort.actorId}`, id: session.id },
                title: session.title || session.id,
                subtitle: session.folder ?? undefined,
                status: 'ready',
                source: 'local',
                updatedAt: typeof rawUpdated === 'number' ? rawUpdated : undefined,
                availableActions: session.folder !== '/@superadmin/@sessions'
                    && this.deps.authorizer.capabilities().canOperate ? ['session.stop'] : [],
                metadata: { folder: session.folder ?? null },
            };
        });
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
            ref: { kind: 'audit', scope: 'httpd:audit', id: row.operationId ?? `${row.time}:${index}` },
            title: row.event,
            subtitle: [row.userId, row.operation, row.code].filter(Boolean).join(' · '),
            status: row.result ?? 'info',
            source: 'host',
            updatedAt: Date.parse(row.time) || undefined,
            availableActions: [],
            metadata: {
                userId: row.userId ?? null,
                code: row.code ?? null,
                durationMs: row.durationMs ?? null,
            },
        }));
    }

    private async collectKanban(): Promise<SuperadminResourceSummary[]> {
        const boards = await this.deps.kanban?.()?.catalog() ?? [];
        const canOperate = this.deps.authorizer.capabilities().canOperate;
        return boards.filter(board => !board.deletedAt).map(board => ({
            ref: {kind: 'kanban-board', scope: `user:${this.deps.hostPort.actorId}`, id: board.id, revision: String(board.revision)},
            title: board.title, source: 'local', status: board.executionControl?.paused ? 'paused' : 'active',
            projectId: board.scope.kind === 'project' ? board.scope.projectId : undefined,
            metadata: {items: board.items.length},
            availableActions: canOperate ? [board.executionControl?.paused ? 'kanban.resume' : 'kanban.pause'] : [],
        }));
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

function applyFilters(items: SuperadminResourceSummary[], query: SuperadminResourceQuery): SuperadminResourceSummary[] {
    const keyword = query.query?.trim().toLowerCase();
    const fromMs = query.fromUtc ? Date.parse(query.fromUtc) : undefined;
    const toMs = query.toUtc ? Date.parse(query.toUtc) : undefined;
    if (query.fromUtc && !Number.isFinite(fromMs)) throw new FSError('EINVAL', 'Invalid fromUtc timestamp');
    if (query.toUtc && !Number.isFinite(toMs)) throw new FSError('EINVAL', 'Invalid toUtc timestamp');

    return items.filter(item => {
        if (query.projectId && item.projectId !== query.projectId && item.ref.id !== query.projectId) return false;
        if (query.profile && item.profileId !== query.profile) return false;
        if (query.status && item.status !== query.status) return false;
        if (query.errorCode && item.metadata?.errorCode !== query.errorCode && item.metadata?.lastErrorCode !== query.errorCode) return false;
        if (fromMs !== undefined && (item.updatedAt ?? 0) < fromMs) return false;
        if (toMs !== undefined && (item.updatedAt ?? 0) > toMs) return false;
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
        return dir * ((a.updatedAt ?? 0) - (b.updatedAt ?? 0));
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

function queryDigest(query: SuperadminResourceQuery): string {
    const { cursor: _cursor, ...rest } = query;
    return sha256HexSync(JSON.stringify(rest));
}

function encodeCursor(payload: CatalogCursorPayload): string {
    return encodeURIComponent(JSON.stringify(payload));
}

function decodeCursor(cursor: string, queryHash: string, authRevision: number): number {
    let parsed: CatalogCursorPayload;
    try {
        parsed = JSON.parse(decodeURIComponent(cursor)) as CatalogCursorPayload;
    } catch {
        throw new FSError('EINVAL', 'Invalid pagination cursor');
    }
    if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || parsed.queryHash !== queryHash) {
        throw new FSError('ECONFLICT', 'Pagination cursor does not match query filters');
    }
    if (parsed.authRevision !== authRevision) {
        throw new FSError('ECONFLICT', 'Pagination cursor expired because permissions changed');
    }
    return parsed.offset;
}

import {createModuleLogger, randomUUID, sha256HexSync} from '@nestos/common';
import type {FileSystemsPort} from '@nestos/app-contracts/services';
import type {
    ResourceRef,
    SuperadminActionName,
    SuperadminBlackboardDataset,
    SuperadminBlackboardItem,
    SuperadminBlackboardSnapshot,
    SuperadminResourceKind,
    SuperadminResourceSummary,
} from '@nestos/app-contracts/superadmin';
import {KernelErrorCode, type Kernel} from '@nestos/durable-kernel';
import type {Header, Scope, Snapshot} from '@nestos/mail-tools';
import {FSError} from '@nestos/vfs-core';
import {withMailArchive} from '../host/mail-view';

const log = createModuleLogger('superadmin-blackboard');
const MAX_DATASETS = 8;
const MAX_ITEMS = 100;
const MAX_ACTION_ITEMS = 50;
const MAX_PREVIEW_CHARS = 32_768;
const keyFor = (owner: string, branch: string) => 'superadmin.blackboard.' + sha256HexSync(JSON.stringify([owner, branch]));
const cache = new WeakMap<Kernel, Map<string, SuperadminBlackboardSnapshot>>();

type RecordObject = Record<string, unknown>;
const isObject = (value: unknown): value is RecordObject => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const clip = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
const toTimestamp = (value: unknown): number | undefined => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
};

function cacheFor(kernel: Kernel): Map<string, SuperadminBlackboardSnapshot> {
    let map = cache.get(kernel);
    if (!map) {
        map = new Map();
        cache.set(kernel, map);
    }
    return map;
}

function cacheKey(sessionId: string, owner: string, branch: string): string {
    return `${sessionId}:${keyFor(owner, branch)}`;
}

/** Read a saved mail collection snapshot from effect sessionState for blackboard projection. */
export async function loadCollectionSnapshotFromState(
    getState: (key: string) => Promise<{value: unknown} | undefined>,
    collectionId: string,
    actor: string,
    sessionId: string,
): Promise<Snapshot | undefined> {
    if (!/^mc-[a-f0-9]{32}$/.test(collectionId)) return undefined;
    const raw = (await getState('mail.collection.' + collectionId))?.value;
    if (typeof raw !== 'string') return undefined;
    try {
        const parsed = JSON.parse(raw) as Snapshot;
        if (parsed.collectionId !== collectionId || parsed.owner !== actor || parsed.sessionId !== sessionId) return undefined;
        return parsed;
    } catch {
        return undefined;
    }
}

/** Build a read-only mail-tools Scope backed by Kernel.inspectSession for blackboard actions. */
export function createBlackboardMailScope(
    kernel: Kernel,
    actor: string,
    sessionId: string,
    branch: string,
    operationId: string,
    authorize: () => Promise<void>,
): Scope {
    const controller = new AbortController();
    return {
        actor,
        branch,
        sessionId,
        taskId: 'blackboard',
        effectId: operationId,
        signal: controller.signal,
        hash: sha256HexSync,
        authorize,
        async load(key: string) {
            const session = await kernel.inspectSession(sessionId);
            const entry = await session.getShared<string>(key);
            return typeof entry?.value === 'string' ? entry.value : undefined;
        },
        async create() {
            throw new FSError('EACCES', 'Blackboard scope is read-only');
        },
    };
}

/** Select the requested collection headers in order, validating indices. */
export function pickCollectionHeaders(collection: Snapshot, items: readonly SuperadminBlackboardItem[]): Header[] {
    const picked: Header[] = [];
    const seen = new Set<number>();
    for (const item of items) {
        const index = item.collectionIndex;
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= collection.items.length) {
            throw new FSError('EINVAL', 'Selected mail index is out of range');
        }
        if (seen.has(index)) continue;
        seen.add(index);
        picked.push(collection.items[index]);
    }
    if (!picked.length) throw new FSError('EINVAL', 'Select at least one mail item');
    return picked;
}

/** Resolve selected local archive mail refs against the live archive for deletion preview. */
export async function resolveArchiveMailTargets(
    vfs: FileSystemsPort,
    actorId: string,
    items: readonly SuperadminBlackboardItem[],
): Promise<Array<{target: ResourceRef; revision: string; title: string}>> {
    return withMailArchive(vfs, async archive => {
        const targets: Array<{target: ResourceRef; revision: string; title: string}> = [];
        for (const item of items) {
            const ref = item.ref;
            if (!ref || ref.kind !== 'mail-message' || ref.scope !== 'user:' + actorId || !/^[a-f0-9]{64}$/u.test(ref.id)) {
                throw new FSError('EACCES', 'Mail target is outside the current archive');
            }
            const message = await archive.inspectMessage(path => sha256HexSync(path) === ref.id)
                .catch(error => {
                    if (error instanceof Error && error.message === 'MAIL_MESSAGE_NOT_FOUND') throw new FSError('ENOENT', 'Mail is unavailable');
                    throw error;
                });
            if (ref.revision && message.version !== ref.revision) throw new FSError('ECONFLICT', 'Mail changed; preview again');
            targets.push({
                target: {kind: 'mail-message', scope: 'user:' + actorId, id: ref.id, revision: message.version},
                revision: message.version,
                title: [message.subject, message.from, message.source.name || message.source.provider].filter(Boolean).join(' · '),
            });
        }
        return targets;
    });
}

/** Validate and pick selected blackboard items for a proposed action. */
export function selectBlackboardItems(
    snapshot: SuperadminBlackboardSnapshot | undefined,
    datasetId: string,
    itemIds: readonly string[],
    action: SuperadminActionName,
): {dataset: SuperadminBlackboardDataset; items: SuperadminBlackboardItem[]} {
    if (!snapshot) throw new FSError('ENOENT', 'Blackboard snapshot not found');
    const dataset = snapshot.datasets.find(entry => entry.id === datasetId);
    if (!dataset) throw new FSError('ENOENT', 'Blackboard dataset not found');
    const uniqueIds = [...new Set(itemIds.filter(id => typeof id === 'string' && id.trim()))];
    if (!uniqueIds.length) throw new FSError('EINVAL', 'Select at least one item');
    if (uniqueIds.length > MAX_ACTION_ITEMS) throw new FSError('EINVAL', `Selection exceeds limit (${MAX_ACTION_ITEMS})`);
    const byId = new Map(dataset.items.map(item => [item.id, item]));
    const items = uniqueIds.map(id => {
        const item = byId.get(id);
        if (!item) throw new FSError('ENOENT', 'Selected blackboard item not found');
        if (!item.availableActions?.includes(action)) {
            throw new FSError('EACCES', 'Selected item does not support this action');
        }
        return item;
    });
    return {dataset, items};
}

function extractCollectionDataset(
    toolId: string,
    args: RecordObject,
    output: RecordObject,
    mailSnapshot?: Snapshot,
): SuperadminBlackboardDataset | undefined {
    const collectionId = clip(output.collectionId, 64);
    const sourceItems = mailSnapshot?.items ?? (Array.isArray(output.items) ? output.items : []);
    if (!collectionId || !sourceItems.length) return;
    const isGmail = Boolean(mailSnapshot?.origin) || (typeof args.connection === 'string' && args.connection.trim().length > 0);
    const origin: 'local' | 'gmail' = isGmail ? 'gmail' : 'local';
    const action: SuperadminActionName = isGmail ? 'mail.google' : 'mail.delete';
    const items: SuperadminBlackboardItem[] = [];
    for (const [idx, row] of sourceItems.slice(0, MAX_ITEMS).entries()) {
        if (!isObject(row)) continue;
        const index = typeof row.index === 'number' && Number.isInteger(row.index) ? row.index : idx;
        const title = clip(row.subject, 240) ?? clip(row.from, 240) ?? `Mail #${index + 1}`;
        items.push({
            id: `${collectionId}:${index}`,
            title,
            subtitle: clip(row.from, 320),
            timestamp: toTimestamp(row.date),
            url: clip(row.url, 512),
            source: clip(row.sourceId, 120) ?? origin,
            availableActions: [action],
            collectionIndex: index,
        });
    }
    if (!items.length) return;
    return {
        id: collectionId,
        toolId,
        kind: 'mail-message',
        title: clip(args.subject, 80) ?? clip(args.sender, 80) ?? 'Mail',
        collectionId,
        collectionOrigin: origin,
        totalCount: typeof output.total === 'number' ? output.total : (mailSnapshot?.total ?? items.length),
        complete: output.selectionComplete === true,
        createdAt: Date.now(),
        items,
    };
}

function extractMailArchiveDataset(toolId: string, args: RecordObject, output: RecordObject): SuperadminBlackboardDataset | undefined {
    const rawItems = Array.isArray(output.messages) ? output.messages : (Array.isArray(output.items) ? output.items : []);
    if (!rawItems.length) return;
    const items: SuperadminBlackboardItem[] = [];
    for (const row of rawItems.slice(0, MAX_ITEMS)) {
        if (!isObject(row)) continue;
        const ref = parseRef(row.ref);
        const id = ref?.id ?? clip(row.threadId, 160) ?? clip(row.url, 240) ?? `mail-${items.length}`;
        items.push({
            id,
            ref,
            title: clip(row.subject, 240) ?? clip(row.from, 240) ?? id,
            subtitle: clip(row.from, 320),
            status: row.unread === true ? 'unread' : row.unread === false ? 'read' : undefined,
            timestamp: toTimestamp(row.date),
            url: clip(row.url, 512),
            source: clip(row.source, 120) ?? clip(row.sourceId, 120) ?? 'local',
            availableActions: ref ? ['mail.delete'] : undefined,
        });
    }
    if (!items.length) return;
    return {
        id: `mail-${randomUUID().slice(0, 8)}`,
        toolId,
        kind: 'mail-message',
        title: clip(args.search, 80) ?? clip(args.subjectPattern, 80) ?? 'Mail',
        totalCount: typeof output.matchingMessages === 'number' ? output.matchingMessages : items.length,
        complete: output.complete === true,
        createdAt: Date.now(),
        items,
    };
}

function extractResourcesDataset(toolId: string, args: RecordObject, output: RecordObject): SuperadminBlackboardDataset | undefined {
    const rawItems = Array.isArray(output.items) ? output.items : [];
    if (!rawItems.length) return;
    const items: SuperadminBlackboardItem[] = [];
    let detectedKind: SuperadminResourceKind | undefined;
    for (const row of rawItems.slice(0, MAX_ITEMS)) {
        if (!isObject(row)) continue;
        const summary = row as unknown as SuperadminResourceSummary;
        const ref = parseRef(summary.ref);
        if (!ref) continue;
        detectedKind ??= ref.kind;
        const actions = Array.isArray(summary.availableActions)
            ? summary.availableActions.filter((value): value is SuperadminActionName => typeof value === 'string') : [];
        items.push({
            id: `${ref.kind}:${ref.scope}:${ref.id}`,
            ref,
            title: clip(summary.title, 240) ?? ref.id,
            subtitle: clip(summary.subtitle, 320) ?? clip(summary.projectName, 120),
            status: clip(summary.status, 48),
            timestamp: toTimestamp(summary.updatedAt ?? summary.createdAt),
            url: clip(summary.url, 512),
            source: clip(summary.source, 64),
            availableActions: actions.length ? actions : undefined,
        });
    }
    if (!items.length) return;
    const kind = (clip(args.kind, 48) as SuperadminResourceKind | undefined) ?? detectedKind ?? 'mixed';
    return {
        id: `res-${kind}-${randomUUID().slice(0, 8)}`,
        toolId,
        kind,
        title: clip(args.query, 80) ?? kind,
        totalCount: typeof output.totalCount === 'number' ? output.totalCount : items.length,
        complete: output.complete === true,
        createdAt: Date.now(),
        items,
    };
}

function extractNotesDataset(toolId: string, args: RecordObject, output: RecordObject): SuperadminBlackboardDataset | undefined {
    const rawItems = Array.isArray(output.items) ? output.items : [];
    if (!rawItems.length) return;
    const items: SuperadminBlackboardItem[] = [];
    for (const row of rawItems.slice(0, MAX_ITEMS)) {
        if (!isObject(row)) continue;
        const path = clip(row.path, 320);
        const title = clip(row.title, 240) ?? path;
        if (!title) continue;
        items.push({
            id: path ?? `note-${items.length}`,
            title,
            subtitle: path && path !== title ? path : undefined,
            status: clip(row.change, 32) ?? clip(row.kind, 32),
            timestamp: toTimestamp(row.updatedAt ?? row.createdAt),
            url: clip(row.url, 512),
            source: 'notes',
        });
    }
    if (!items.length) return;
    return {
        id: `notes-${randomUUID().slice(0, 8)}`,
        toolId,
        kind: 'note',
        title: clip(args.query, 80) ?? 'Notes',
        totalCount: typeof output.total === 'number' ? output.total : items.length,
        complete: output.complete === true,
        createdAt: Date.now(),
        items,
    };
}

function extractKanbanActivityDataset(toolId: string, args: RecordObject, output: RecordObject): SuperadminBlackboardDataset | undefined {
    const boards = Array.isArray(output.boards) ? output.boards : [];
    const items: SuperadminBlackboardItem[] = [];
    for (const board of boards) {
        if (!isObject(board) || items.length >= MAX_ITEMS) break;
        const boardName = clip(board.title, 120) ?? clip(board.boardId, 80);
        const entries = [
            ...(Array.isArray(board.verificationItems) ? board.verificationItems : []),
            ...(Array.isArray(board.decisions) ? board.decisions : []),
            ...(Array.isArray(board.tasks) ? board.tasks : []),
        ];
        for (const entry of entries) {
            if (!isObject(entry) || items.length >= MAX_ITEMS) break;
            const ref = parseRef(entry.ref);
            const title = clip(entry.title, 240) ?? ref?.id;
            if (!title) continue;
            items.push({
                id: ref ? `${ref.kind}:${ref.id}` : `kb-${items.length}`,
                ref,
                title,
                subtitle: clip(entry.reason, 240) ?? boardName,
                status: clip(entry.status, 48),
                timestamp: toTimestamp(entry.updatedAt ?? entry.createdAt),
                url: clip(entry.url, 512),
                source: boardName,
            });
        }
    }
    if (!items.length) return;
    return {
        id: `kanban-${randomUUID().slice(0, 8)}`,
        toolId,
        kind: 'kanban-task',
        title: clip(args.boardName, 80) ?? clip(args.focus, 80) ?? 'Kanban',
        totalCount: items.length,
        complete: output.complete === true,
        createdAt: Date.now(),
        items,
    };
}

function extractSchedulesDataset(toolId: string, output: unknown): SuperadminBlackboardDataset | undefined {
    if (!Array.isArray(output) || !output.length) return;
    const items: SuperadminBlackboardItem[] = [];
    for (const row of output.slice(0, MAX_ITEMS)) {
        if (!isObject(row)) continue;
        const scheduleId = clip(row.scheduleId, 120);
        if (!scheduleId) continue;
        const status = clip(row.status, 32);
        const actions: SuperadminActionName[] = status === 'active'
            ? ['schedule.pause', 'schedule.run_now', 'schedule.cancel']
            : status === 'paused' ? ['schedule.resume', 'schedule.cancel'] : [];
        items.push({
            id: `schedule:${scheduleId}`,
            ref: {kind: 'schedule', scope: 'local', id: scheduleId},
            title: clip(row.title, 240) ?? scheduleId,
            status,
            timestamp: toTimestamp(row.nextRunAt ?? row.updatedAt),
            availableActions: actions.length ? actions : undefined,
        });
    }
    if (!items.length) return;
    return {
        id: `schedules-${randomUUID().slice(0, 8)}`,
        toolId,
        kind: 'schedule',
        title: 'Schedules',
        totalCount: items.length,
        complete: true,
        createdAt: Date.now(),
        items,
    };
}

function extractRunsDataset(toolId: string, output: RecordObject): SuperadminBlackboardDataset | undefined {
    const rawItems = Array.isArray(output.items) ? output.items : [];
    if (!rawItems.length) return;
    const items: SuperadminBlackboardItem[] = [];
    for (const row of rawItems.slice(0, MAX_ITEMS)) {
        if (!isObject(row)) continue;
        const runId = clip(row.runId, 120);
        if (!runId) continue;
        const stage = clip(row.stage, 32);
        const actions: SuperadminActionName[] = ['running', 'waiting_approval', 'submitting', 'accepted'].includes(stage ?? '')
            ? ['run.cancel', 'run.reconcile'] : stage === 'unknown' ? ['run.reconcile'] : [];
        items.push({
            id: `run:${runId}`,
            ref: {kind: 'run', scope: 'local', id: runId},
            title: clip(row.errorCode, 120) ? `${runId} · ${clip(row.errorCode, 120)}` : runId,
            subtitle: clip(row.errorMessage, 240),
            status: stage,
            timestamp: toTimestamp(row.updatedAt ?? row.createdAt),
            url: clip(row.targetSessionUrl, 512),
            availableActions: actions.length ? actions : undefined,
        });
    }
    if (!items.length) return;
    return {
        id: `runs-${randomUUID().slice(0, 8)}`,
        toolId,
        kind: 'run',
        title: 'Runs',
        totalCount: typeof output.totalCount === 'number' ? output.totalCount : items.length,
        complete: output.complete === true,
        createdAt: Date.now(),
        items,
    };
}

function parseRef(value: unknown): ResourceRef | undefined {
    if (!isObject(value)) return;
    const kind = clip(value.kind, 48) as SuperadminResourceKind | undefined;
    const scope = clip(value.scope, 160);
    const id = clip(value.id, 200);
    if (!kind || !scope || !id) return;
    return {
        kind,
        scope,
        id,
        ...(clip(value.parentId, 200) ? {parentId: clip(value.parentId, 200)} : {}),
        ...(clip(value.path, 512) ? {path: clip(value.path, 512)} : {}),
        ...(clip(value.mountId, 160) ? {mountId: clip(value.mountId, 160)} : {}),
        ...(clip(value.revision, 160) ? {revision: clip(value.revision, 160)} : {}),
    };
}

/** Project a superadmin read tool output into a bounded structured blackboard dataset. */
export function projectToolOutputToBlackboard(
    toolId: string,
    args: RecordObject,
    output: unknown,
    context?: {actorId?: string; sessionId?: string; mailSnapshot?: Snapshot},
): SuperadminBlackboardDataset | undefined {
    if (toolId === 'superadmin_list_schedules') return extractSchedulesDataset(toolId, output);
    if (!isObject(output)) return;
    if (toolId === 'mail_search' || toolId === 'mail_filter' || toolId === 'collection_compare') {
        return extractCollectionDataset(toolId, args, output, context?.mailSnapshot);
    }
    if (toolId === 'superadmin_query_mail') return extractMailArchiveDataset(toolId, args, output);
    if (toolId === 'superadmin_list_resources') return extractResourcesDataset(toolId, args, output);
    if (toolId === 'superadmin_note_activity') return extractNotesDataset(toolId, args, output);
    if (toolId === 'superadmin_kanban_activity') return extractKanbanActivityDataset(toolId, args, output);
    if (toolId === 'superadmin_list_runs') return extractRunsDataset(toolId, output);
    return undefined;
}

/** Persist a new blackboard dataset into session shared state and update hot cache. */
export async function saveBlackboardDataset(
    kernel: Kernel,
    sessionId: string,
    owner: string,
    branch: string,
    dataset: SuperadminBlackboardDataset,
): Promise<SuperadminBlackboardSnapshot> {
    const key = keyFor(owner, branch);
    const existing = await readBlackboardSnapshot(kernel, sessionId, owner, branch);
    const rest = (existing?.datasets ?? []).filter(entry => entry.id !== dataset.id);
    const next: SuperadminBlackboardSnapshot = {
        sessionId,
        branch,
        revision: (existing?.revision ?? 0) + 1,
        updatedAt: Date.now(),
        datasets: [dataset, ...rest].slice(0, MAX_DATASETS),
    };
    await kernel.setShared(sessionId, key, JSON.stringify(next), {history: 'latest'});
    cacheFor(kernel).set(cacheKey(sessionId, owner, branch), next);
    log.debug('blackboard.saved', {
        operation: 'superadmin.blackboard.record',
        sessionId,
        stage: 'persist',
        result: 'success',
        toolId: dataset.toolId,
        kind: dataset.kind,
        itemCount: dataset.items.length,
        revision: next.revision,
    });
    return next;
}

/** Remove one dataset tab by ID from the superadmin session blackboard if present. */
export async function removeBlackboardDataset(
    kernel: Kernel,
    sessionId: string,
    owner: string,
    branch: string,
    datasetId: string,
): Promise<boolean> {
    const key = keyFor(owner, branch);
    const existing = await readBlackboardSnapshot(kernel, sessionId, owner, branch);
    if (!existing || !existing.datasets.some(entry => entry.id === datasetId)) return false;
    const next: SuperadminBlackboardSnapshot = {
        sessionId,
        branch,
        revision: existing.revision + 1,
        updatedAt: Date.now(),
        datasets: existing.datasets.filter(entry => entry.id !== datasetId),
    };
    await kernel.setShared(sessionId, key, JSON.stringify(next), {history: 'latest'});
    cacheFor(kernel).set(cacheKey(sessionId, owner, branch), next);
    return true;
}

/** Read the persisted blackboard snapshot for a superadmin session branch. */
export async function readBlackboardSnapshot(
    kernel: Kernel,
    sessionId: string,
    owner: string,
    branch: string,
): Promise<SuperadminBlackboardSnapshot | undefined> {
    const cached = cacheFor(kernel).get(cacheKey(sessionId, owner, branch));
    if (cached) return cached;
    const key = keyFor(owner, branch);
    try {
        const session = await kernel.inspectSession(sessionId);
        const raw = (await session.getShared<string>(key))?.value;
        const stored = typeof raw === 'string' ? JSON.parse(raw) as SuperadminBlackboardSnapshot : undefined;
        if (stored && stored.sessionId === sessionId && stored.branch === branch && Array.isArray(stored.datasets)) {
            cacheFor(kernel).set(cacheKey(sessionId, owner, branch), stored);
            return stored;
        }
        return undefined;
    } catch (error) {
        if ((error as {code?: string}).code === KernelErrorCode.SESSION_NOT_FOUND) return undefined;
        throw error;
    }
}

/** Read a bounded plain-text preview body for one local archived mail message. */
export async function readLocalMailPreviewBody(
    vfs: FileSystemsPort,
    mailHashId: string,
    revision?: string,
): Promise<{content: string; truncated: boolean}> {
    const message = await withMailArchive(vfs, async archive => {
        const version = revision ?? (await archive.inspectMessage(id => sha256HexSync(id) === mailHashId)).version;
        return archive.readArchivedMessage(id => sha256HexSync(id) === mailHashId, version, 'body');
    });
    const body = message.body ?? '';
    const truncated = body.length > MAX_PREVIEW_CHARS;
    return {content: truncated ? body.slice(0, MAX_PREVIEW_CHARS) : body, truncated};
}

/** Format a SuperadminResourceDetail into readable Markdown for the floating preview modal. */
export function formatResourceDetailPreview(detail: {
    summary: {title: string; subtitle?: string; status?: string; source?: string; url?: string; updatedAt?: number; createdAt?: number};
    details: Record<string, unknown>;
}): {content: string; truncated: boolean} {
    const lines: string[] = [];
    if (detail.summary.subtitle) lines.push(detail.summary.subtitle);
    for (const [key, value] of Object.entries(detail.details)) {
        if (value === undefined || value === null || value === '') continue;
        const formatted = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        lines.push(`### ${key}\n${formatted}`);
    }
    const raw = lines.join('\n\n') || detail.summary.title;
    const truncated = raw.length > MAX_PREVIEW_CHARS;
    return {content: truncated ? raw.slice(0, MAX_PREVIEW_CHARS) : raw, truncated};
}

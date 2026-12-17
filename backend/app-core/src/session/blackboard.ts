import {createModuleLogger, randomUUID, sha256HexSync} from '@nestos/common';
import type {
    BlackboardItemPreview,
    BlackboardPreviewRequest,
    SessionBlackboardChangeEvent,
    SessionBlackboardPort,
    SuperadminBlackboardDataset,
    SuperadminBlackboardItem,
    SuperadminBlackboardSnapshot,
    SuperadminPort,
} from '@nestos/app-contracts/superadmin';
import {KernelErrorCode, type Kernel} from '@nestos/durable-kernel';
import type {KernelAdaptersRuntimeOptions} from '@nestos/kernel-adapters';
import type {ISessionRepository} from '@nestos/llm-session';
import {FSError} from '@nestos/vfs-core';

const log = createModuleLogger('session-blackboard');
const MAX_DATASETS = 12;
const MAX_ITEMS = 100;
const MAX_MARKDOWN_CHARS = 65_536;
const MAX_CONTENT_CHARS = 16_384;
const keyFor = (branch: string) => 'session.blackboard.' + sha256HexSync(JSON.stringify([branch]));
const cache = new WeakMap<object, Map<string, SuperadminBlackboardSnapshot>>();
const listeners = new WeakMap<object, Set<(event: SessionBlackboardChangeEvent) => void>>();

export const SESSION_BLACKBOARD_TOOL_ID = 'session_blackboard_publish';
export const SESSION_BLACKBOARD_LIST_TOOL_ID = 'session_blackboard_list';
export const SESSION_BLACKBOARD_REMOVE_TOOL_ID = 'session_blackboard_remove';
export const SESSION_BLACKBOARD_TOOL_IDS = [
    SESSION_BLACKBOARD_TOOL_ID,
    SESSION_BLACKBOARD_LIST_TOOL_ID,
    SESSION_BLACKBOARD_REMOVE_TOOL_ID,
] as const;

export const SESSION_BLACKBOARD_INSTRUCTIONS = [
    'When you produce important structured findings, comparison lists, action checklists, or key Markdown reports/plans worth keeping visible across turns, call session_blackboard_publish to place them on the session blackboard.',
    'Normal replies never overwrite existing blackboard tabs. Use session_blackboard_list to inspect existing tab IDs, pass an existing id to session_blackboard_publish to update a tab in place, and use session_blackboard_remove to clear outdated or superseded tabs.',
    'After a successful blackboard publish, give the main findings, coverage gaps and tab title. Do not reproduce the full table or report in chat unless requested.',
    'When the user references selected blackboard items, checked task items, or highlighted Markdown excerpts, operate strictly on those selected items.',
].join('\n');

type EffectTool = NonNullable<KernelAdaptersRuntimeOptions['effectTools']>[number];
type RecordObject = Record<string, unknown>;
const isObject = (value: unknown): value is RecordObject => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const clip = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

type BlackboardKernel = {
    inspectSession(id: string): Promise<{
        getShared<T extends import('@nestos/durable-kernel').JsonValue = import('@nestos/durable-kernel').JsonValue>(
            key: string,
        ): Promise<{value: T} | undefined>;
    }>;
};

function cacheFor(kernel: object): Map<string, SuperadminBlackboardSnapshot> {
    let map = cache.get(kernel);
    if (!map) {
        map = new Map();
        cache.set(kernel, map);
    }
    return map;
}

function listenersFor(kernel: object): Set<(event: SessionBlackboardChangeEvent) => void> {
    let set = listeners.get(kernel);
    if (!set) {
        set = new Set();
        listeners.set(kernel, set);
    }
    return set;
}

function emitSessionBlackboard(kernel: object, sessionId: string, revision: number): void {
    const event: SessionBlackboardChangeEvent = {sessionId, revision};
    for (const listener of listenersFor(kernel)) {
        try {listener(event);} catch { /* isolate listener failure */ }
    }
}

/** Read the persisted session-level blackboard snapshot for a branch. */
export async function readSessionBlackboardSnapshot(
    kernel: BlackboardKernel,
    sessionId: string,
    branch: string,
): Promise<SuperadminBlackboardSnapshot | undefined> {
    const key = keyFor(branch);
    const cached = cacheFor(kernel).get(`${sessionId}:${key}`);
    if (cached) return cached;
    try {
        const session = await kernel.inspectSession(sessionId);
        const raw = (await session.getShared<string>(key))?.value;
        const stored = typeof raw === 'string' ? JSON.parse(raw) as SuperadminBlackboardSnapshot : undefined;
        if (stored && stored.sessionId === sessionId && stored.branch === branch && Array.isArray(stored.datasets)) {
            cacheFor(kernel).set(`${sessionId}:${key}`, stored);
            return stored;
        }
        return undefined;
    } catch (error) {
        if ((error as {code?: string}).code === KernelErrorCode.SESSION_NOT_FOUND) return undefined;
        throw error;
    }
}

/** Persist a new or updated dataset on the session blackboard without overwriting other tabs. */
export async function saveSessionBlackboardDataset(
    kernel: Kernel,
    sessionId: string,
    branch: string,
    dataset: SuperadminBlackboardDataset,
): Promise<SuperadminBlackboardSnapshot> {
    const key = keyFor(branch);
    const existing = await readSessionBlackboardSnapshot(kernel, sessionId, branch);
    const rest = (existing?.datasets ?? []).filter(entry => entry.id !== dataset.id);
    const next: SuperadminBlackboardSnapshot = {
        sessionId,
        branch,
        revision: (existing?.revision ?? 0) + 1,
        updatedAt: Date.now(),
        datasets: [dataset, ...rest].slice(0, MAX_DATASETS),
    };
    await kernel.setShared(sessionId, key, JSON.stringify(next), {history: 'latest'});
    cacheFor(kernel).set(`${sessionId}:${key}`, next);
    emitSessionBlackboard(kernel, sessionId, next.revision);
    return next;
}

/** Remove one dataset tab by ID from the session blackboard if present. */
export async function removeSessionBlackboardDataset(
    kernel: Kernel,
    sessionId: string,
    branch: string,
    datasetId: string,
): Promise<{removed: boolean; revision: number}> {
    const key = keyFor(branch);
    const existing = await readSessionBlackboardSnapshot(kernel, sessionId, branch);
    if (!existing || !existing.datasets.some(entry => entry.id === datasetId)) {
        return {removed: false, revision: existing?.revision ?? 0};
    }
    const next: SuperadminBlackboardSnapshot = {
        sessionId,
        branch,
        revision: existing.revision + 1,
        updatedAt: Date.now(),
        datasets: existing.datasets.filter(entry => entry.id !== datasetId),
    };
    await kernel.setShared(sessionId, key, JSON.stringify(next), {history: 'latest'});
    cacheFor(kernel).set(`${sessionId}:${key}`, next);
    emitSessionBlackboard(kernel, sessionId, next.revision);
    return {removed: true, revision: next.revision};
}

function parsePublishItems(raw: unknown): SuperadminBlackboardItem[] {
    if (!Array.isArray(raw) || !raw.length) throw new FSError('EINVAL', 'Provide at least one record item');
    const items: SuperadminBlackboardItem[] = [];
    for (const [idx, entry] of raw.slice(0, MAX_ITEMS).entries()) {
        if (!isObject(entry)) continue;
        const title = clip(entry.title, 240);
        if (!title) continue;
        const id = clip(entry.id, 120) ?? `item-${idx + 1}-${randomUUID().slice(0, 6)}`;
        items.push({
            id,
            title,
            subtitle: clip(entry.subtitle, 320),
            status: clip(entry.status, 48),
            source: clip(entry.source, 80),
            url: clip(entry.url, 512),
            content: typeof entry.content === 'string' && entry.content.trim()
                ? entry.content.slice(0, MAX_CONTENT_CHARS) : undefined,
        });
    }
    if (!items.length) throw new FSError('EINVAL', 'Provide at least one valid record item with a title');
    return items;
}

function buildPublishedDataset(args: RecordObject): SuperadminBlackboardDataset {
    const mode = args.mode === 'document' ? 'document' : args.mode === 'records' ? 'records' : undefined;
    const title = clip(args.title, 120);
    if (!mode || !title) throw new FSError('EINVAL', 'Provide mode (document or records) and title');
    const id = clip(args.id, 80) ?? `bb-${randomUUID().slice(0, 8)}`;
    if (mode === 'document') {
        const markdown = typeof args.markdown === 'string' ? args.markdown.trim().slice(0, MAX_MARKDOWN_CHARS) : '';
        if (!markdown) throw new FSError('EINVAL', 'Provide non-empty markdown for document mode');
        return {
            id,
            toolId: SESSION_BLACKBOARD_TOOL_ID,
            kind: 'document',
            view: 'document',
            title,
            markdown,
            totalCount: 1,
            complete: true,
            createdAt: Date.now(),
            items: [],
        };
    }
    const items = parsePublishItems(args.items);
    return {
        id,
        toolId: SESSION_BLACKBOARD_TOOL_ID,
        kind: 'mixed',
        view: 'records',
        title,
        totalCount: items.length,
        complete: true,
        createdAt: Date.now(),
        items,
    };
}

/** Build the universal session blackboard publish tool available to all sessions. */
export function createSessionBlackboardTools(
    getKernel: () => Kernel,
    getRepository: () => ISessionRepository,
): EffectTool[] {
    return [{
        meta: {
            id: SESSION_BLACKBOARD_TOOL_ID,
            name: SESSION_BLACKBOARD_TOOL_ID,
            description: 'Publish important Markdown documents (reports, plans, checklists) or structured records onto the persistent session blackboard without affecting existing tabs.',
            sideEffect: 'none',
            timeoutMs: 15_000,
            type: 'builtin',
            enabled: true,
        },
        definition: {
            type: 'function',
            function: {
                name: SESSION_BLACKBOARD_TOOL_ID,
                description: 'Publish important content to the persistent session blackboard. Use mode=document for Markdown reports, summaries, plans, or checklists; use mode=records for structured selectable items with optional preview content. Existing tabs are preserved unless the same id is passed.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['mode', 'title'],
                    properties: {
                        id: {type: 'string', description: 'Optional stable tab ID to update an existing blackboard tab in place. Omit to create a new tab.'},
                        mode: {type: 'string', enum: ['document', 'records']},
                        title: {type: 'string', description: 'Short tab title displayed on the blackboard.'},
                        markdown: {type: 'string', description: 'Markdown body when mode=document. Supports headings, tables, code blocks, and - [ ] task checkboxes.'},
                        items: {
                            type: 'array',
                            maxItems: MAX_ITEMS,
                            description: 'Structured records when mode=records.',
                            items: {
                                type: 'object',
                                additionalProperties: false,
                                required: ['title'],
                                properties: {
                                    id: {type: 'string'},
                                    title: {type: 'string'},
                                    subtitle: {type: 'string'},
                                    status: {type: 'string'},
                                    source: {type: 'string'},
                                    url: {type: 'string'},
                                    content: {type: 'string', description: 'Detailed text or Markdown shown in the floating preview modal when clicked.'},
                                },
                            },
                        },
                    },
                },
            },
        },
        invoke: async (args, context) => {
            context.abortSignal.throwIfAborted();
            const started = Date.now(), operationId = randomUUID();
            const dataset = buildPublishedDataset(args);
            const manifest = await getRepository().getManifest(context.sessionId);
            const snapshot = await saveSessionBlackboardDataset(getKernel(), context.sessionId, manifest.currentBranch, dataset);
            log.info('session.blackboard.publish', {
                operation: SESSION_BLACKBOARD_TOOL_ID, operationId, sessionId: context.sessionId,
                stage: 'persist', result: 'success', mode: dataset.view, datasetId: dataset.id,
                itemCount: dataset.items.length, revision: snapshot.revision, durationMs: Date.now() - started,
            });
            return JSON.stringify({status: 'published', datasetId: dataset.id, mode: dataset.view, revision: snapshot.revision});
        },
    },
    {
        meta: {
            id: SESSION_BLACKBOARD_LIST_TOOL_ID,
            name: SESSION_BLACKBOARD_LIST_TOOL_ID,
            description: 'List existing tabs currently pinned on the session blackboard with their stable IDs, titles, and modes.',
            sideEffect: 'none',
            timeoutMs: 10_000,
            type: 'builtin',
            enabled: true,
        },
        definition: {
            type: 'function',
            function: {
                name: SESSION_BLACKBOARD_LIST_TOOL_ID,
                description: 'List existing tabs currently on the session blackboard (id, title, mode, itemCount) so you can update or remove outdated ones.',
                parameters: {type: 'object', additionalProperties: false, properties: {}},
            },
        },
        invoke: async (_args, context) => {
            context.abortSignal.throwIfAborted();
            const manifest = await getRepository().getManifest(context.sessionId);
            const snap = await readSessionBlackboardSnapshot(getKernel(), context.sessionId, manifest.currentBranch);
            const tabs = (snap?.datasets ?? []).map(ds => ({
                id: ds.id, title: ds.title, mode: ds.view ?? 'records',
                itemCount: ds.view === 'document' ? 1 : ds.items.length, createdAt: ds.createdAt,
            }));
            return JSON.stringify({revision: snap?.revision ?? 0, tabs});
        },
    },
    {
        meta: {
            id: SESSION_BLACKBOARD_REMOVE_TOOL_ID,
            name: SESSION_BLACKBOARD_REMOVE_TOOL_ID,
            description: 'Remove an outdated or superseded tab from the session blackboard by its ID.',
            sideEffect: 'none',
            timeoutMs: 10_000,
            type: 'builtin',
            enabled: true,
        },
        definition: {
            type: 'function',
            function: {
                name: SESSION_BLACKBOARD_REMOVE_TOOL_ID,
                description: 'Remove an outdated or superseded tab from the session blackboard by its stable id.',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['id'],
                    properties: {
                        id: {type: 'string', description: 'Exact blackboard tab id returned by session_blackboard_list or session_blackboard_publish.'},
                    },
                },
            },
        },
        invoke: async (args, context) => {
            context.abortSignal.throwIfAborted();
            const id = clip(args.id, 120);
            if (!id) throw new FSError('EINVAL', 'Provide a valid blackboard tab id');
            const manifest = await getRepository().getManifest(context.sessionId);
            const result = await removeSessionBlackboardDataset(getKernel(), context.sessionId, manifest.currentBranch, id);
            log.info('session.blackboard.remove', {
                operation: SESSION_BLACKBOARD_REMOVE_TOOL_ID, sessionId: context.sessionId,
                datasetId: id, stage: 'persist', result: result.removed ? 'success' : 'noop', revision: result.revision,
            });
            return JSON.stringify({status: result.removed ? 'removed' : 'not_found', datasetId: id, revision: result.revision});
        },
    }];
}

function mergeSnapshots(
    sessionId: string,
    branch: string,
    primary?: SuperadminBlackboardSnapshot,
    secondary?: SuperadminBlackboardSnapshot,
): SuperadminBlackboardSnapshot | undefined {
    if (!primary && !secondary) return undefined;
    const byId = new Map<string, SuperadminBlackboardDataset>();
    for (const ds of [...(primary?.datasets ?? []), ...(secondary?.datasets ?? [])]) {
        const prev = byId.get(ds.id);
        if (!prev || ds.createdAt > prev.createdAt) byId.set(ds.id, ds);
    }
    const datasets = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_DATASETS);
    if (!datasets.length) return undefined;
    return {
        sessionId,
        branch,
        revision: (primary?.revision ?? 0) + (secondary?.revision ?? 0),
        updatedAt: Math.max(primary?.updatedAt ?? 0, secondary?.updatedAt ?? 0),
        datasets,
    };
}

function fallbackPreview(item: SuperadminBlackboardItem): BlackboardItemPreview {
    const lines = [
        item.subtitle ? `**Summary**: ${item.subtitle}` : undefined,
        item.source ? `**Source**: ${item.source}` : undefined,
        item.status ? `**Status**: ${item.status}` : undefined,
        item.ref ? `**Ref**: \`${item.ref.kind}:${item.ref.scope}:${item.ref.id}\`` : undefined,
    ].filter(Boolean);
    return {
        title: item.title,
        subtitle: item.subtitle,
        status: item.status,
        source: item.source,
        timestamp: item.timestamp,
        url: item.url,
        content: item.content ?? (lines.join('\n\n') || item.title),
        format: item.content ? 'markdown' : 'markdown',
    };
}

/** Create the host SessionBlackboardPort shared across all ordinary and superadmin sessions. */
export function createSessionBlackboardPort(deps: {
    kernel: BlackboardKernel;
    repository: ISessionRepository;
    superadmin?: SuperadminPort;
}): SessionBlackboardPort {
    return {
        async read(sessionId: string, branch: string): Promise<SuperadminBlackboardSnapshot | undefined> {
            const manifest = await deps.repository.getManifest(sessionId);
            if (manifest.archivedAt !== undefined || manifest.currentBranch !== branch) {
                throw new FSError('EACCES', 'Session branch is unavailable');
            }
            const [generic, managed] = await Promise.all([
                readSessionBlackboardSnapshot(deps.kernel, sessionId, branch),
                deps.superadmin?.readBlackboard?.(sessionId, branch).catch(() => undefined),
            ]);
            return mergeSnapshots(sessionId, branch, managed, generic);
        },
        async previewItem(input: BlackboardPreviewRequest): Promise<BlackboardItemPreview> {
            const manifest = await deps.repository.getManifest(input.sessionId);
            if (manifest.archivedAt !== undefined || manifest.currentBranch !== input.branch) {
                throw new FSError('EACCES', 'Session branch is unavailable');
            }
            const generic = await readSessionBlackboardSnapshot(deps.kernel, input.sessionId, input.branch);
            const genericItem = generic?.datasets.find(ds => ds.id === input.datasetId)?.items.find(row => row.id === input.itemId);
            if (genericItem) return fallbackPreview(genericItem);
            if (deps.superadmin?.previewBlackboardItem) {
                return deps.superadmin.previewBlackboardItem(input);
            }
            throw new FSError('ENOENT', 'Blackboard item not found');
        },
        async removeDataset(input: {sessionId: string; branch: string; datasetId: string}): Promise<void> {
            const manifest = await deps.repository.getManifest(input.sessionId);
            if (manifest.archivedAt !== undefined || manifest.currentBranch !== input.branch) {
                throw new FSError('EACCES', 'Session branch is unavailable');
            }
            const kernel = deps.kernel as Partial<Kernel>;
            if (typeof kernel.setShared === 'function') {
                await removeSessionBlackboardDataset(deps.kernel as Kernel, input.sessionId, input.branch, input.datasetId);
            }
            await deps.superadmin?.removeBlackboardDataset?.(input).catch(() => {});
        },
        onChange(listener: (event: SessionBlackboardChangeEvent) => void): () => void {
            const set = listenersFor(deps.kernel);
            set.add(listener);
            const offAdmin = deps.superadmin?.onChange(event => {
                if (event.kind === 'blackboard' && event.resourceId) {
                    listener({sessionId: event.resourceId, revision: event.revision});
                }
            });
            return () => {
                set.delete(listener);
                offAdmin?.();
            };
        },
    };
}

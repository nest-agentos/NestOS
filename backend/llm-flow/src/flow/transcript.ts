import {readInvocationFrame} from './invocation-projection';
import {invocationFromLabels} from './invocation-identity';
import type { Kernel, TaskRecord } from '@nestos/durable-kernel';

export interface FlowTranscriptQuery {
    version?: number;
    offset?: number;
    limit?: number;
    /** Upper bound for the JSON-encoded transcript; oversized pages are trimmed deterministically. */
    maxBytes?: number;
}

export interface FlowTaskTranscript {
    invocation?: import('../contracts').InvocationIdentity;
    totalEffects: number;
    nextOffset?: number;
    sessionId: string;
    runTaskId: string;
    taskId: string;
    nodeId?: string;
    status: TaskRecord['status'];
    version: number;
    input: unknown;
    output: unknown;
    effects: Array<{ effectId: string } & TaskRecord['effects'][string]>;
    interactions: TaskRecord['interactions'];
    /** JSON size of this page in UTF-8 bytes. */
    bytes: number;
    /** True when `maxBytes` forced payloads or effects to be dropped. */
    truncated?: boolean;
}

const TRUNCATED = '[truncated]';

const encoder = new TextEncoder();
function byteLength(value: unknown): number {
    return encoder.encode(JSON.stringify(value) ?? 'null').length;
}

/** Replace over-long strings inside a payload, deepest-first, until the value fits. */
function shrinkValue(value: unknown, budget: number): unknown {
    if (byteLength(value) <= budget) return value;
    if (typeof value === 'string') return value.length > 32 ? value.slice(0, 32) + '…' : value;
    if (Array.isArray(value)) return value.map(item => shrinkValue(item, Math.max(1, Math.floor(budget / value.length))));
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>);
        const share = Math.max(1, Math.floor(budget / Math.max(1, entries.length)));
        return Object.fromEntries(entries.map(([key, item]) => [key, shrinkValue(item, share)]));
    }
    return value;
}

/**
 * Fit a transcript page into `maxBytes` without changing what it claims to hold.
 *
 * Order: drop trailing effects (the page already supports `nextOffset`), then
 * shrink the input/output payloads, then keep only the first effect, and finally
 * fall back to the header alone. The header (ids, status, version, totals) is
 * always preserved so a caller can still page or retry.
 */
export function fitTranscriptBudget(transcript: FlowTaskTranscript, maxBytes: number, offset = 0): FlowTaskTranscript {
    const original = fittingPrefix(transcript, maxBytes, offset);
    if (original) return original;
    const allowance = Math.max(1, Math.floor(maxBytes / 4));
    let page = withSize({...truncatedPage(transcript, offset, Math.min(1, transcript.effects.length)),
        input: shrinkValue(transcript.input, allowance), output: shrinkValue(transcript.output, allowance)});
    if (page.bytes <= maxBytes) return page;
    if (page.effects.length) {
        const [effect] = page.effects;
        const reduced = shrinkValue(effect, Math.min(maxBytes, allowance * 2)) as typeof effect;
        page = withSize({...page, effects: [{...reduced, effectId: effect.effectId}]});
        if (page.bytes <= maxBytes) return page;
    }
    page = withSize({...page, interactions: {}, input: TRUNCATED, output: TRUNCATED});
    if (page.bytes <= maxBytes) return page;
    return withSize(truncatedPage(page, offset, 0));
}

function truncatedPage(page: FlowTaskTranscript, offset: number, count: number): FlowTaskTranscript {
    return {...page, truncated: true, effects: page.effects.slice(0, count),
        nextOffset: offset + count < page.totalEffects ? offset + count : undefined};
}

/** Count each effect once, including commas and the changing cursor width. */
function fittingPrefix(page: FlowTaskTranscript, budget: number, offset: number): FlowTaskTranscript | undefined {
    const base = byteLength({...page, effects: [], bytes: 0});
    if (base > budget) return;
    const partial = byteLength({...truncatedPage(page, offset, 0), bytes: 0});
    let added = 0, count = 0;
    for (let index = 0; index < page.effects.length; index++) {
        added += byteLength(page.effects[index]) + (index ? 1 : 0);
        if (base + added > budget) break;
        const width = String(offset + index + 1).length - String(offset).length;
        if (encodedSize(partial + added + width) <= budget) count = index + 1;
    }
    const bytes = encodedSize(base + added);
    if (bytes <= budget) return {...page, bytes};
    if (count) return withSize(truncatedPage(page, offset, count));
}

function encodedSize(placeholder: number): number {
    let size = placeholder;
    while (size !== placeholder + String(size).length - 1) size = placeholder + String(size).length - 1;
    return size;
}

function withSize(transcript: FlowTaskTranscript): FlowTaskTranscript {
    return {...transcript, bytes: encodedSize(byteLength({...transcript, bytes: 0}))};
}

/** Read recorded exchanges, including those removed from the Agent's compacted message window. */
export async function readFlowTaskTranscript(
    kernel: Kernel, sessionId: string, runTaskId: string, taskId: string, query: FlowTranscriptQuery = {},
): Promise<FlowTaskTranscript> {
    const {offset, limit} = transcriptPage(query);
    const task = await transcriptTask(kernel, sessionId, runTaskId, taskId, query.version);
    const effects = Object.keys(task.effects).sort();
    const invocation = invocationFromLabels(task.labels);
    if (offset > effects.length) throw new Error('Invalid transcript offset');
    const page: FlowTaskTranscript = {
        ...(invocation ? {invocation} : {}),
        totalEffects: effects.length,
        ...(offset + limit < effects.length ? { nextOffset: offset + limit } : {}),
        sessionId, runTaskId, taskId, nodeId: task.labels?.flowNodeId,
        status: task.status, version: task.version, input: task.input, output: task.output,
        effects: effects.slice(offset, offset + limit).map(effectId => ({...task.effects[effectId], effectId})),
        interactions: task.interactions,
        bytes: 0,
    };
    if (query.maxBytes === undefined) return withSize(page);
    const fitted = fitTranscriptBudget(page, query.maxBytes, offset);
    if (fitted.bytes > query.maxBytes) {
        throw Object.assign(new Error('Transcript budget cannot hold the page header'), {code: 'FLOW_TRANSCRIPT_BUDGET_TOO_SMALL'});
    }
    return fitted;
}

function transcriptPage(query: FlowTranscriptQuery) {
    const {offset = 0, limit = 100, version, maxBytes} = query;
    const valid = (value: number, min: number) => Number.isSafeInteger(value) && value >= min;
    const pinned = version === undefined ? offset === 0 : valid(version, 0);
    if (!valid(offset, 0) || !valid(limit, 1) || limit > 500 || !pinned || (maxBytes !== undefined && !valid(maxBytes, 64))) {
        throw new Error('Invalid transcript page');
    }
    return {offset, limit};
}

async function transcriptTask(kernel: Kernel, sessionId: string, runTaskId: string, taskId: string, version?: number): Promise<TaskRecord> {
    const session = await kernel.inspectSession(sessionId);
    const root = (await (await session.attachTask(runTaskId)).status()).task;
    if (root.program.kind !== 'flow.aggregate' || root.labels?.kind !== 'flow-root') throw new Error(`Not a Flow run: ${runTaskId}`);
    const current = taskId === runTaskId ? root :
        (await readInvocationFrame(session, root, new Set([runTaskId]))).history.find(item => item.id === taskId);
    if (!current) throw new Error(`Task is outside this run: ${taskId}`);
    if (version === undefined) return current;
    const task = (await kernel.taskHistoryPage(sessionId, taskId, {
        afterVersion: version - 1, throughVersion: version, limit: 1,
    })).items[0];
    if (!task || task.version !== version) throw new Error('Transcript version unavailable');
    return task;
}

import type {KanbanClient, KanbanItemSummary, KanbanRecordSummary} from '@nestos/kanban/contracts';
import {FSError} from '@nestos/vfs-core';
import {mapConcurrent} from '../utils/map-concurrent';
import {auditErrorCode} from './audit';
import {kanbanRef, kanbanUrl} from './kanban-resources';
import {selectKanbanBoards, type KanbanBoardSelector} from './kanban-scope';

const DAY_MS = 86_400_000;
const BOARD_LIMIT = 32;
const PAGE_LIMIT = 5;
const PAGE_SIZE = 100;
const DECISION_HIGHLIGHTS = 24;
const TASK_HIGHLIGHTS = 12;
const VERIFICATION_HIGHLIGHTS = 12;

export interface KanbanActivityQuery extends KanbanBoardSelector {days?: number; endUtc?: string}

type Window = {start: number; end: number};
type Page<T> = {items: T[]; total: number; revision: number; nextCursor?: string};
type Coverage = {scanned: number; available?: number; code?: string};
type Board = {id: string; title: string; deletedAt?: number};
type KanbanActivitySource = Pick<KanbanClient, 'boardHeaders' | 'catalog' | 'records' | 'query'>;

function timeWindow(query: KanbanActivityQuery, now: number): Window {
    const days = query.days ?? 7;
    if (!Number.isSafeInteger(days) || days < 1 || days > 31) throw new FSError('EINVAL', 'Days must be an integer from 1 to 31');
    const end = query.endUtc === undefined ? now : Date.parse(query.endUtc);
    const canonical = query.endUtc?.replace(/(\d{2}:\d{2}:\d{2})Z$/, '$1.000Z');
    if (!Number.isFinite(end) || end > now || canonical !== undefined && new Date(end).toISOString() !== canonical) {
        throw new FSError('EINVAL', 'Provide an ISO UTC end time at or before the host clock');
    }
    return {start: end - days * DAY_MS, end};
}

async function readPages<T extends {id: string}>(read: (cursor?: string) => Promise<Page<T>>, signal: AbortSignal) {
    const rows = new Map<string, T>(), cursors = new Set<string>();
    let cursor: string | undefined;
    let revision: number | undefined;
    const coverage: Coverage = {scanned: 0};
    try {
        for (let i = 0; i < PAGE_LIMIT; i++) {
            signal.throwIfAborted();
            const page = await read(cursor);
            coverage.scanned += page.items.length;
            coverage.available = page.total;
            if (revision !== undefined && revision !== page.revision) throw new FSError('ECONFLICT', 'Kanban revision changed during the scan');
            revision = page.revision;
            for (const row of page.items) rows.set(row.id, row);
            cursor = page.nextCursor;
            if (!cursor) break;
            if (cursors.has(cursor)) throw new FSError('ECONFLICT', 'Kanban page repeated a cursor');
            cursors.add(cursor);
        }
        if (cursor) coverage.code = 'KANBAN_ACTIVITY_PAGE_LIMIT';
        else if (rows.size !== coverage.available) coverage.code = 'KANBAN_ACTIVITY_INCOMPLETE';
    } catch (error) {
        signal.throwIfAborted();
        coverage.code = auditErrorCode(error);
    }
    return {rows: [...rows.values()], coverage};
}

function within(window: Window, at?: number): boolean {
    return at !== undefined && at >= window.start && at < window.end;
}

function taskTiming(row: KanbanItemSummary): Array<number | undefined> {
    return [row.createdAt, row.updatedAt, row.closedAt, row.archivedAt];
}

function decisionTiming(row: KanbanRecordSummary): Array<number | undefined> {
    return [row.createdAt, row.updatedAt, row.archivedAt, row.progress?.lastActivityAt, row.progress?.finishedAt];
}

function lastInWindow(times: Array<number | undefined>, window: Window): number {
    return Math.max(0, ...times.filter((at): at is number => within(window, at)));
}

function tally<T>(rows: T[], state: (row: T) => string) {
    const counts: Record<string, number> = Object.create(null);
    for (const row of rows) {
        const key = state(row);
        counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
}

const decisionStatus = (row: KanbanRecordSummary) => row.progress?.state ?? row.status;
const taskPhase = (row: KanbanItemSummary) => row.task?.phase ?? row.status;
const taskKind = (row: KanbanItemSummary) => row.purpose === 'planning' ? 'planning' : row.planning.parentId ? 'child' : 'root';
const reasonCode = (code?: string | null) => code && /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(code) ? code : undefined;

function decisionCounts(rows: KanbanRecordSummary[], window: Window) {
    return {touched: rows.length, created: rows.filter(row => within(window, row.createdAt)).length,
        completed: rows.filter(row => decisionStatus(row) === 'completed' && within(window, row.progress?.finishedAt)).length,
        byState: tally(rows, decisionStatus)};
}

function taskCounts(rows: KanbanItemSummary[], window: Window) {
    return {touched: rows.length, created: rows.filter(row => within(window, row.createdAt)).length,
        completed: rows.filter(row => row.status === 'completed' && within(window, row.closedAt)).length,
        cancelled: rows.filter(row => row.status === 'cancelled' && within(window, row.closedAt)).length,
        byPhase: tally(rows, taskPhase), byKind: tally(rows, taskKind)};
}

async function readBoard(client: KanbanActivitySource, board: Board, window: Window, signal: AbortSignal) {
    const [decisions, tasks] = await Promise.allSettled([
        readPages(cursor => client.records(board.id, {kind: 'decision', includeArchived: true, limit: PAGE_SIZE, cursor}), signal),
        readPages(cursor => client.query(board.id, {view: 'all', limit: PAGE_SIZE, cursor}), signal),
    ]);
    if (decisions.status === 'rejected') throw decisions.reason;
    if (tasks.status === 'rejected') throw tasks.reason;
    return {board, decisions: decisions.value.rows.filter(row => lastInWindow(decisionTiming(row), window) > 0),
        tasks: tasks.value.rows.filter(row => lastInWindow(taskTiming(row), window) > 0),
        coverage: {decisions: decisions.value.coverage, tasks: tasks.value.coverage}};
}

function decisionHighlights(reports: Awaited<ReturnType<typeof readBoard>>[], window: Window, scope: string) {
    return reports.flatMap(({board, decisions}) => decisions.map(row => ({boardId: board.id, title: row.title.slice(0, 160),
        ref: kanbanRef('kanban-decision', board.id, row, scope), url: kanbanUrl(board.id, row.id, 'decision'),
        state: decisionStatus(row), recordStatus: row.status,
        reason: reasonCode(row.progress?.reason ?? row.attentionCode), activityAt: lastInWindow(decisionTiming(row), window),
        finishedAt: row.progress?.finishedAt, archivedAt: row.archivedAt}))).sort(compareHighlights).slice(0, DECISION_HIGHLIGHTS);
}

function taskHighlights(reports: Awaited<ReturnType<typeof readBoard>>[], window: Window, scope: string) {
    const attention = new Set(['waiting-input', 'error', 'unknown', 'review', 'paused', 'waiting-verification']);
    return reports.flatMap(({board, tasks}) => tasks.filter(row => taskKind(row) === 'root' || attention.has(taskPhase(row)))
        .map(row => ({boardId: board.id, title: row.title.slice(0, 160), ref: kanbanRef('kanban-task', board.id, row, scope),
            url: kanbanUrl(board.id, row.id, 'task'),
            state: taskPhase(row), kind: taskKind(row), reason: reasonCode(row.task?.reason),
            activityAt: lastInWindow(taskTiming(row), window), closedAt: row.closedAt})))
        .sort((a, b) => Number(attention.has(b.state)) - Number(attention.has(a.state)) || compareHighlights(a, b))
        .slice(0, TASK_HIGHLIGHTS);
}

function compareHighlights(a: {activityAt: number; url: string}, b: {activityAt: number; url: string}) {
    return b.activityAt - a.activityAt || a.url.localeCompare(b.url);
}

type BoardReport = Awaited<ReturnType<typeof readBoard>>;

function unfinishedChecks(row: KanbanRecordSummary) {
    return (row.progress?.verification ?? []).filter(check => !['passed', 'waived', 'superseded'].includes(check.state));
}

function openVerification(reports: BoardReport[], window: Window, scope: string) {
    const decisions = reports.flatMap(({board, decisions}) => decisions.flatMap(row => {
        const state = decisionStatus(row), checks = unfinishedChecks(row);
        if (row.archivedAt !== undefined || !checks.length && state !== 'checking' && state !== 'waiting-verification') return [];
        return [{board: board.title.slice(0, 100), title: row.title.slice(0, 120), state,
            ref: kanbanRef('kanban-decision', board.id, row, scope), url: kanbanUrl(board.id, row.id, 'decision'),
            reason: reasonCode(row.progress?.reason ?? row.attentionCode), activityAt: lastInWindow(decisionTiming(row), window),
            checks: checks.slice(0, 6).map(({projectId, state, code}) => ({projectId, state, code: reasonCode(code)})), checkCount: checks.length}];
    }));
    const tasks = reports.flatMap(({board, tasks}) => tasks.flatMap(row => {
        const state = taskPhase(row);
        if (row.archivedAt !== undefined || state !== 'waiting-verification' && state !== 'review') return [];
        return [{board: board.title.slice(0, 100), title: row.title.slice(0, 120), state,
            ref: kanbanRef('kanban-task', board.id, row, scope), url: kanbanUrl(board.id, row.id, 'task'),
            reason: reasonCode(row.task?.reason), activityAt: lastInWindow(taskTiming(row), window)}];
    }));
    const items = [...decisions, ...tasks].sort(compareHighlights).slice(0, VERIFICATION_HIGHLIGHTS);
    return {decisionCount: decisions.length, taskCount: tasks.length, items, omitted: decisions.length + tasks.length - items.length};
}

export async function readKanbanActivity(client: KanbanActivitySource, query: KanbanActivityQuery, scope: string, signal: AbortSignal, now = Date.now()) {
    const window = timeWindow(query, now);
    signal.throwIfAborted();
    const selected = await selectKanbanBoards(client, query);
    const reports = await mapConcurrent(selected.slice(0, BOARD_LIMIT), 3, board => readBoard(client, board, window, signal));
    signal.throwIfAborted();
    const decisions = reports.flatMap(report => report.decisions), tasks = reports.flatMap(report => report.tasks);
    return {
        timeWindow: {fromUtc: new Date(window.start).toISOString(), toUtcExclusive: new Date(window.end).toISOString()},
        complete: selected.length === reports.length && reports.every(({coverage}) => !coverage.decisions.code && !coverage.tasks.code),
        boardCount: selected.length, scannedBoardCount: reports.length,
        verification: openVerification(reports, window, scope),
        totals: {decisions: decisionCounts(decisions, window), tasks: taskCounts(tasks, window)},
        boards: reports.map(({board, decisions, tasks, coverage}) => ({id: board.id, title: board.title.slice(0, 160),
            url: kanbanUrl(board.id), decisions: decisionCounts(decisions, window), tasks: taskCounts(tasks, window), coverage})),
        decisionHighlights: decisionHighlights(reports, window, scope), taskHighlights: taskHighlights(reports, window, scope),
        basis: 'Timestamp activity in the window; states are current projections. Counts include archived rows and separate task closure from decision completion.',
    };
}

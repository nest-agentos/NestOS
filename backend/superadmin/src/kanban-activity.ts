import {FSError} from '@nestos/vfs-core';
import {activityWindow as timeWindow, within, type ActivityWindow} from './activity-time-window';
import type {KanbanReportQuery} from './read-modules';

const BOARD_LIMIT = 32;
const PAGE_LIMIT = 5;
const PAGE_SIZE = 100;
const DECISION_HIGHLIGHTS = 24;
const TASK_HIGHLIGHTS = 12;
const VERIFICATION_HIGHLIGHTS = 12;

type Page<T> = {items: T[]; total: number; revision: number; nextCursor?: string};
type Coverage = {scanned: number; available?: number; code?: string};
type Board = {id: string; title: string};
type ResourceIdentity = {id: string; revision: number};
type ActivityRow = ResourceIdentity & {title: string; status: string; createdAt: number; updatedAt: number; archivedAt?: number};
type TaskRow = ActivityRow & {
    purpose?: string; closedAt?: number; planning: {parentId?: string}; task?: {phase: string; reason?: string | null};
};
type DecisionRow = ActivityRow & {attentionCode?: string; progress?: {
    state: string; lastActivityAt: number; finishedAt?: number; reason?: string;
    verification?: readonly {projectId: string; state: string; code?: string}[];
}};
type Locator<Ref> = (kind: 'decision' | 'task', boardId: string, row: ResourceIdentity) => {ref: Ref; url: string};
type PageQuery = {limit: number; cursor?: string};
interface KanbanActivitySource<Ref> {
    selectBoards(query: KanbanReportQuery): Promise<readonly Board[]>;
    decisions(boardId: string, query: PageQuery & {kind: 'decision'; includeArchived: true}): Promise<Page<DecisionRow>>;
    tasks(boardId: string, query: PageQuery & {view: 'all'}): Promise<Page<TaskRow>>;
    locate: Locator<Ref>;
    boardUrl(boardId: string): string;
    errorCode(error: unknown): string;
    mapConcurrent<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]>;
}

async function readPages<T extends {id: string}>(read: (cursor?: string) => Promise<Page<T>>, signal: AbortSignal, errorCode: (error: unknown) => string) {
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
        coverage.code = errorCode(error);
    }
    return {rows: [...rows.values()], coverage};
}

function taskTiming(row: TaskRow): Array<number | undefined> {
    return [row.createdAt, row.updatedAt, row.closedAt, row.archivedAt];
}

function decisionTiming(row: DecisionRow): Array<number | undefined> {
    return [row.createdAt, row.updatedAt, row.archivedAt, row.progress?.lastActivityAt, row.progress?.finishedAt];
}

function lastInWindow(times: Array<number | undefined>, interval: ActivityWindow): number {
    return Math.max(0, ...times.filter((at): at is number => within(interval, at)));
}

function tally<T>(rows: T[], state: (row: T) => string) {
    const counts: Record<string, number> = Object.create(null);
    for (const row of rows) {
        const key = state(row);
        counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
}

const decisionStatus = (row: DecisionRow) => row.progress?.state ?? row.status;
const taskPhase = (row: TaskRow) => row.task?.phase ?? row.status;
const taskKind = (row: TaskRow) => row.purpose === 'planning' ? 'planning' : row.planning.parentId ? 'child' : 'root';
const reasonCode = (code?: string | null) => code && /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(code) ? code : undefined;

function decisionCounts(rows: DecisionRow[], interval: ActivityWindow) {
    return {touched: rows.length, created: rows.filter(row => within(interval, row.createdAt)).length,
        completed: rows.filter(row => decisionStatus(row) === 'completed' && within(interval, row.progress?.finishedAt)).length,
        byState: tally(rows, decisionStatus)};
}

function taskCounts(rows: TaskRow[], interval: ActivityWindow) {
    return {touched: rows.length, created: rows.filter(row => within(interval, row.createdAt)).length,
        completed: rows.filter(row => row.status === 'completed' && within(interval, row.closedAt)).length,
        cancelled: rows.filter(row => row.status === 'cancelled' && within(interval, row.closedAt)).length,
        byPhase: tally(rows, taskPhase), byKind: tally(rows, taskKind)};
}

async function readBoard<Ref>(client: KanbanActivitySource<Ref>, board: Board, interval: ActivityWindow, signal: AbortSignal) {
    const [decisions, tasks] = await Promise.allSettled([
        readPages(cursor => client.decisions(board.id, {kind: 'decision', includeArchived: true, limit: PAGE_SIZE, cursor}), signal, client.errorCode),
        readPages(cursor => client.tasks(board.id, {view: 'all', limit: PAGE_SIZE, cursor}), signal, client.errorCode),
    ]);
    if (decisions.status === 'rejected') throw decisions.reason;
    if (tasks.status === 'rejected') throw tasks.reason;
    return {board, decisions: decisions.value.rows.filter(row => lastInWindow(decisionTiming(row), interval) > 0),
        tasks: tasks.value.rows.filter(row => lastInWindow(taskTiming(row), interval) > 0),
        coverage: {decisions: decisions.value.coverage, tasks: tasks.value.coverage}};
}

function decisionHighlights<Ref>(reports: BoardReport[], interval: ActivityWindow, locate: Locator<Ref>) {
    return reports.flatMap(({board, decisions}) => decisions.map(row => ({boardId: board.id, title: row.title.slice(0, 160),
        ...locate('decision', board.id, row),
        state: decisionStatus(row), recordStatus: row.status,
        reason: reasonCode(row.progress?.reason ?? row.attentionCode), activityAt: lastInWindow(decisionTiming(row), interval),
        finishedAt: row.progress?.finishedAt, archivedAt: row.archivedAt}))).sort(compareHighlights).slice(0, DECISION_HIGHLIGHTS);
}

function taskHighlights<Ref>(reports: BoardReport[], interval: ActivityWindow, locate: Locator<Ref>) {
    const attention = new Set(['waiting-input', 'error', 'unknown', 'review', 'paused', 'waiting-verification']);
    return reports.flatMap(({board, tasks}) => tasks.filter(row => taskKind(row) === 'root' || attention.has(taskPhase(row)))
        .map(row => ({boardId: board.id, title: row.title.slice(0, 160), ...locate('task', board.id, row),
            state: taskPhase(row), kind: taskKind(row), reason: reasonCode(row.task?.reason),
            activityAt: lastInWindow(taskTiming(row), interval), closedAt: row.closedAt})))
        .sort((a, b) => Number(attention.has(b.state)) - Number(attention.has(a.state)) || compareHighlights(a, b))
        .slice(0, TASK_HIGHLIGHTS);
}

function compareHighlights(a: {activityAt: number; url: string}, b: {activityAt: number; url: string}) {
    return b.activityAt - a.activityAt || a.url.localeCompare(b.url);
}

type BoardReport = Awaited<ReturnType<typeof readBoard>>;

function unfinishedChecks(row: DecisionRow) {
    return (row.progress?.verification ?? []).filter(check => !['passed', 'waived', 'superseded'].includes(check.state));
}

function openVerification<Ref>(reports: BoardReport[], interval: ActivityWindow, locate: Locator<Ref>) {
    const decisions = reports.flatMap(({board, decisions}) => decisions.flatMap(row => {
        const state = decisionStatus(row), checks = unfinishedChecks(row);
        if (row.archivedAt !== undefined || !checks.length && state !== 'checking' && state !== 'waiting-verification') return [];
        return [{board: board.title.slice(0, 100), title: row.title.slice(0, 120), state,
            ...locate('decision', board.id, row),
            reason: reasonCode(row.progress?.reason ?? row.attentionCode), activityAt: lastInWindow(decisionTiming(row), interval),
            checks: checks.slice(0, 6).map(({projectId, state, code}) => ({projectId, state, code: reasonCode(code)})), checkCount: checks.length}];
    }));
    const tasks = reports.flatMap(({board, tasks}) => tasks.flatMap(row => {
        const state = taskPhase(row);
        if (row.archivedAt !== undefined || state !== 'waiting-verification' && state !== 'review') return [];
        return [{board: board.title.slice(0, 100), title: row.title.slice(0, 120), state,
            ...locate('task', board.id, row),
            reason: reasonCode(row.task?.reason), activityAt: lastInWindow(taskTiming(row), interval)}];
    }));
    const items = [...decisions, ...tasks].sort(compareHighlights).slice(0, VERIFICATION_HIGHLIGHTS);
    return {decisionCount: decisions.length, taskCount: tasks.length, items, omitted: decisions.length + tasks.length - items.length};
}

export async function readKanbanActivityReport<Ref>(client: KanbanActivitySource<Ref>, query: KanbanReportQuery, signal: AbortSignal, now = Date.now()) {
    const interval = timeWindow(query, now);
    signal.throwIfAborted();
    const selected = await client.selectBoards(query);
    const reports = await client.mapConcurrent(selected.slice(0, BOARD_LIMIT), 3, board => readBoard(client, board, interval, signal));
    signal.throwIfAborted();
    const decisions = reports.flatMap(report => report.decisions), tasks = reports.flatMap(report => report.tasks);
    return {
        timeWindow: {fromUtc: new Date(interval.start).toISOString(), toUtcExclusive: new Date(interval.end).toISOString()},
        complete: selected.length === reports.length && reports.every(({coverage}) => !coverage.decisions.code && !coverage.tasks.code),
        boardCount: selected.length, scannedBoardCount: reports.length,
        verification: openVerification(reports, interval, client.locate),
        totals: {decisions: decisionCounts(decisions, interval), tasks: taskCounts(tasks, interval)},
        boards: reports.map(({board, decisions, tasks, coverage}) => ({id: board.id, title: board.title.slice(0, 160),
            url: client.boardUrl(board.id), decisions: decisionCounts(decisions, interval), tasks: taskCounts(tasks, interval), coverage})),
        decisionHighlights: decisionHighlights(reports, interval, client.locate), taskHighlights: taskHighlights(reports, interval, client.locate),
        basis: 'Timestamp activity in the window; states are current projections. Counts include archived rows and separate task closure from decision completion.',
    };
}

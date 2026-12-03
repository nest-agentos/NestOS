import {FSError} from '@nestos/vfs-core';
import type {ActivityWindowQuery} from './activity-time-window';
import type {NoteActivityQuery} from './note-activity';
import type {SuperadminPlugin} from './plugin-registry';

export interface SuperadminReadTool<Context> {
    id: string;
    description: string;
    parameters: Readonly<Record<string, unknown>>;
    read(args: Record<string, unknown>, context: Context, signal: AbortSignal): Promise<unknown>;
    recover?(error: unknown, code: string): unknown;
}

type Read<Context, Query, Result = unknown> = (context: Context, query: Query, signal: AbortSignal) => Promise<Result>;
type ReadModule<Context> = SuperadminPlugin<SuperadminReadTool<Context>>;
export interface MailArchiveRequest extends ActivityWindowQuery {sourceId?: string; search?: string; page?: number}
export interface KanbanReportQuery extends ActivityWindowQuery {boardId?: string; boardName?: string}
interface KanbanReport {
    timeWindow: unknown;
    complete: boolean;
    boardCount: number;
    scannedBoardCount: number;
    verification: unknown;
    boards: ReadonlyArray<{id: string; title: string; coverage: {decisions: {code?: string}; tasks: {code?: string}}}>;
}

const string = {type: 'string'};
const dateFields = {days: {type: 'integer', minimum: 1, maximum: 31},
    endUtc: {type: 'string', description: 'Optional exclusive window end as an ISO UTC timestamp'}};

export function createNoteModule<Context>(query: Read<Context, NoteActivityQuery>): ReadModule<Context> {
    return {id: 'notes', instructions: ['Use superadmin_note_activity for what the operator recorded under Notes. Distinguish new notes from edits and report incomplete coverage.'], tools: [{
        id: 'superadmin_note_activity',
        description: 'List recently created or edited personal notes in Notes navigation. Default: past seven days. Return titles, dates, and links.',
        parameters: schema({...dateFields, query: {type: 'string', description: 'Optional title or path fragment'}}),
        read: (args, context, signal) => query(context, {...dateArgs(args), query: text(args, 'query', 200)}, signal),
        recover: unavailable,
    }]};
}

export function createMailModule<Context>(query: Read<Context, MailArchiveRequest>): ReadModule<Context> {
    return {id: 'mail', instructions: ['For mail use the Mail archive query. Report its date interval, sources and coverage. Use the first page’s counts for totals. Read later pages only when more individual results are requested.'], tools: [{
        id: 'superadmin_query_mail',
        description: 'Search the operator’s Mail navigation archive by subject, sender, or account. Omit sourceId for all archived sources. Use days=7 for the past week and reuse timeWindow.toUtc as endUtc on the next page. Returns headers and links without synchronizing or marking mail as read.',
        parameters: schema({...dateFields, sourceId: {type: 'string', description: 'Exact source ID from a previous result'},
            search: string, page: {type: 'integer', minimum: 1, maximum: 1000}}),
        read: (args, context, signal) => query(context, {...dateArgs(args), sourceId: text(args, 'sourceId', 2048),
            search: text(args, 'search', 200), page: integer(args, 'page', 1, 1000)}, signal),
        recover: unavailable,
    }]};
}

export function createKanbanModule<Context>(query: Read<Context, KanbanReportQuery, KanbanReport>,
    recover: SuperadminReadTool<Context>['recover']): ReadModule<Context> {
    return {id: 'kanban', instructions: ['For Kanban reports omit the board for cross-board scope, or pass its ID or exact title. Use the report’s verification items and reasons for pending checks.'], tools: [{
        id: 'superadmin_kanban_activity',
        description: 'Summarize Kanban work over a rolling interval (default seven days). Omit board selection for cross-board reports. Use focus=verification for unfinished checks and reasons. Reuse exact refs and links.',
        parameters: schema({...dateFields, boardId: {type: 'string', description: 'Omit for all authorized boards'},
            boardName: {type: 'string', description: 'Exact title of one board, instead of boardId'},
            focus: {type: 'string', enum: ['verification']}}),
        async read(args, context, signal) {
            if (args.focus !== undefined && args.focus !== 'verification') throw new FSError('EINVAL', 'Invalid focus');
            const report = await query(context, {...dateArgs(args), boardId: text(args, 'boardId', 160), boardName: text(args, 'boardName', 160)}, signal);
            return args.focus === 'verification' ? verification(report) : report;
        },
        recover,
    }]};
}

function verification(report: KanbanReport) {
    const {timeWindow, complete, boardCount, scannedBoardCount, verification} = report;
    const partialBoards = report.boards.filter(({coverage}) => coverage.decisions.code || coverage.tasks.code)
        .map(({id, title, coverage}) => ({id, title, coverage}));
    return {timeWindow, complete, boardCount, scannedBoardCount, verification,
        ...(partialBoards.length ? {partialBoards} : {}), basis: 'Current unfinished checks and reviews on non-archived work active during the reported window.'};
}

function schema(properties: Record<string, unknown>) {
    return {type: 'object', additionalProperties: false, properties};
}

function dateArgs(args: Record<string, unknown>): ActivityWindowQuery {
    return {days: integer(args, 'days', 1, 31), endUtc: text(args, 'endUtc', 30)};
}

function text(args: Record<string, unknown>, field: string, limit: number): string | undefined {
    const value = args[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > limit) throw new FSError('EINVAL', `Invalid ${field}`);
    return value;
}

function integer(args: Record<string, unknown>, field: string, minimum: number, maximum: number): number | undefined {
    const value = args[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new FSError('EINVAL', `Invalid ${field}`);
    return value;
}

function unavailable(error: unknown, code: string) {
    const fsCode = (error as {code?: string})?.code;
    if (fsCode && ['ENOENT', 'EACCES', 'ECAPABILITY'].includes(fsCode)) return {status: 'unavailable', code};
}

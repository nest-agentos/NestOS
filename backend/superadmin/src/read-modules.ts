import {FSError} from '@nestos/vfs-core';
import type {ActivityWindowQuery} from './activity-time-window';
import type {NoteActivityQuery} from './note-activity';
import type {SuperadminPlugin} from './plugin-registry';

export interface SuperadminReadTool<Context, Execution extends ReadToolExecution = ReadToolExecution> {
    id: string;
    description: string;
    sideEffect?: 'local';
    parameters: Readonly<Record<string, unknown>>;
    read(args: Record<string, unknown>, context: Context, signal: AbortSignal, execution: Execution): Promise<unknown>;
    recover?(error: unknown, code: string): unknown;
}

export interface ReadToolExecution {
    sessionId: string; taskId: string; effectId: string;
    waitForObservation?<T>(observe: (signal: AbortSignal) => Promise<T>, options?: {confirmLocalStop?: boolean}): Promise<T>;
}
type Read<Context, Query, Result = unknown> = (context: Context, query: Query, signal: AbortSignal) => Promise<Result>;
type ReadModule<Context> = SuperadminPlugin<SuperadminReadTool<Context>>;
export interface MailArchiveRequest extends ActivityWindowQuery {
    sourceId?: string; search?: string; page?: number; startUtc?: string;
    mode?: 'summary' | 'items' | 'messages'; keywords?: string[]; subjectPattern?: string; materialId?: string; limit?: number; maxBytes?: number; cursor?: string;
}
export interface MailDigestRequest extends MailArchiveRequest {language?: string}
export interface MaterialReportRequest {materialId: string; task: string; language?: string}
export const MAIL_MATERIAL_TOOL = 'superadmin_export_mail_materials';
export const MATERIAL_REPORT_TOOL = 'superadmin_summarize_materials';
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

export function createMailModule<Context>(query: MaterialTool<Context, MailArchiveRequest>): ReadModule<Context> {
    return {id: 'mail', tools: [{
        id: 'superadmin_query_mail',
        description: 'Read archived mail. Use summary for counts, items for thread headers, messages for individual refs. Omit dates for the whole archive or pass a UTC window up to 31 days. Report coverage and the effective timeWindow. Reuse nextCursor with the same filters. For deletion use the batch proposal with an explicit mailMatch.',
        parameters: schema({...dateFields, sourceId: {type: 'string', description: 'Exact source ID from a previous result'},
            search: {type: 'string', description: 'General archive search for summary or items. For subject filtering, use keywords or subjectPattern instead.'},
            page: {type: 'integer', minimum: 1, maximum: 1000, description: 'Thread pages in items mode. Use cursor for additional messages.'},
            startUtc: {type: 'string', description: 'Inclusive UTC timestamp. Requires endUtc and replaces days.'},
            mode: {type: 'string', enum: ['summary', 'items', 'messages']}, cursor: string,
            keywords: {type: 'array', items: string, minItems: 1, maxItems: 20}, subjectPattern: string,
            materialId: {type: 'string', description: 'Read the saved per-message selection from a prior export in this session'},
            limit: {type: 'integer', minimum: 1, maximum: 20},
            maxBytes: {type: 'integer', minimum: 1024, maximum: 8192, description: 'Maximum UTF-8 bytes in the result JSON.'}}),
        read: (args, context, signal, execution) => query(context, mailQueryArgs(args), signal, execution),
        recover: recoverMailQuery,
    }]};
}

type MaterialTool<Context, Query> = (context: Context, query: Query, signal: AbortSignal, execution: ReadToolExecution) => Promise<unknown>;

export function createMailMaterialModule<Context>(exportMail: MaterialTool<Context, MailArchiveRequest>,
    legacySummary: MaterialTool<Context, MailDigestRequest>): ReadModule<Context> {
    return {id: 'mail-materials', tools: [{
        id: MAIL_MATERIAL_TOOL,
        sideEffect: 'local',
        description: 'Export archived subjects and senders for header-based reports. Pass materialId to superadmin_summarize_materials. To continue, pass nextCursor as cursor in this Session. Legacy cursors also need the original dates, sourceId, and search. Omit cursor when changing filters. Report verified timeWindow and coverage. Use UTC bounds for a calendar day.',
        parameters: schema({...dateFields, startUtc: string, sourceId: string, search: string, cursor: string}),
        read: (args, context, signal, execution) => exportMail(context, mailArgs(args), signal, execution),
        recover: unavailable,
    }, {
        id: 'superadmin_summarize_mail',
        sideEffect: 'local',
        description: 'Compatibility entry point for older mail workflows. For new work use superadmin_export_mail_materials followed by superadmin_summarize_materials.',
        parameters: schema({...dateFields, startUtc: string, sourceId: string, search: string, cursor: string,
            language: {type: 'string', description: 'Language of the operator’s request'}}),
        read: (args, context, signal, execution) => legacySummary(context,
            {...mailArgs(args), language: text(args, 'language', 32)}, signal, execution),
        recover: unavailable,
    }]};
}

export function createMaterialReportModule<Context>(summarize: MaterialTool<Context, MaterialReportRequest>): ReadModule<Context> {
    return {id: 'material-report', instructions: [
        'Use superadmin_summarize_materials for analysis of files prepared in this Session. When the report succeeds, take time windows, counts and coverage warnings from its verified coverage, and qualitative findings from its brief. Use the evidence scope to qualify the findings. Link both reportUrl and childSessionUrl using descriptive Markdown link labels. Keep detailed evidence in the report. Use the attachment URL as returned; never call context_read on it. If the receipt has no brief, report the verified coverage and links.',
    ], tools: [{
        id: MATERIAL_REPORT_TOOL,
        sideEffect: 'local',
        description: 'Delegate one materialId from this Session to a tool-free child Session. Returns a compact brief, coverage and links to the Markdown report and child Session. Use these fields to answer directly.',
        parameters: schema({materialId: string, task: string, language: string}, ['materialId', 'task']),
        read: (args, context, signal, execution) => {
            const materialId = text(args, 'materialId', 48), task = text(args, 'task', 2048)?.trim();
            if (!materialId || !/^materials-[a-f0-9]{32}$/u.test(materialId) || !task) throw new FSError('EINVAL', 'Provide a materialId and report task');
            return summarize(context, {materialId, task, language: text(args, 'language', 32)}, signal, execution);
        },
        recover: unavailable,
    }]};
}

function mailQueryArgs(args: Record<string, unknown>): MailArchiveRequest {
    try {return mailArgs(args);}
    catch (error) {
        if (error instanceof FSError && error.code === 'EINVAL') throw Object.assign(error, {remoteCode: 'MAIL_QUERY_INVALID'});
        throw error;
    }
}

function mailArgs(args: Record<string, unknown>): MailArchiveRequest {
    const mode = args.mode;
    if (mode !== undefined && mode !== 'summary' && mode !== 'items' && mode !== 'messages') throw new FSError('EINVAL', 'Invalid mail result mode');
    const cursor = text(args, 'cursor', 256), page = integer(args, 'page', 1, 1000);
    if (cursor !== undefined && (page !== undefined || mode === 'summary')) throw new FSError('EINVAL', 'Use cursor only for item pagination');
    const {keywords} = args, subjectPattern = text(args, 'subjectPattern', 240), materialId = text(args, 'materialId', 100);
    const selected = keywords !== undefined || subjectPattern !== undefined;
    if (materialId !== undefined && (mode !== 'messages' && mode !== 'summary'
        || ['days', 'startUtc', 'endUtc', 'sourceId'].some(field => args[field] !== undefined))) {
        throw new FSError('EINVAL', 'Use materialId with messages or summary and omit archive date and source filters');
    }
    if (keywords !== undefined && (!Array.isArray(keywords) || keywords.some(word => typeof word !== 'string')))
        throw new FSError('EINVAL', 'Mail keywords must be strings');
    if (selected && (mode !== 'messages' && mode !== 'summary' || args.search !== undefined || keywords !== undefined && subjectPattern !== undefined))
        throw new FSError('EINVAL', 'Use summary or messages with either keywords or subjectPattern and omit search');
    if (mode === 'messages' && (page !== undefined || args.search !== undefined) || mode === 'summary' && page !== undefined
        || materialId !== undefined && args.search !== undefined) throw new FSError('EINVAL', 'Use cursor for messages, page for threads, and subject filters for selections');
    return {...dateArgs(args), keywords, subjectPattern, materialId, startUtc: text(args, 'startUtc', 30), sourceId: text(args, 'sourceId', 2048),
        search: text(args, 'search', 200), page, cursor, mode, limit: integer(args, 'limit', 1, 20),
        maxBytes: integer(args, 'maxBytes', 1024, 8192)};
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

function schema(properties: Record<string, unknown>, required?: string[]) {
    return {type: 'object', additionalProperties: false, properties, ...(required ? {required} : {})};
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

function recoverMailQuery(error: unknown, code: string) {
    const unavailableResult = unavailable(error, code);
    if (unavailableResult) return unavailableResult;
    const validationCode = (error as {remoteCode?: string})?.remoteCode ?? (error instanceof Error ? error.message : undefined);
    if (!validationCode || !['MAIL_QUERY_INVALID', 'MAIL_SELECTION_INVALID', 'MAIL_PATTERN_UNSUPPORTED'].includes(validationCode)) return;
    return {status: 'invalid_query', code: validationCode,
        guidance: 'Use mode=summary for counts or mode=messages for mail refs. Pass one subject filter (keywords or subjectPattern). Omit search when using a subject filter. For later messages pages use nextCursor and the same filters. When using materialId, omit date and source filters.'};
}

function unavailable(error: unknown, code: string) {
    const fsCode = (error as {code?: string})?.code;
    if (fsCode && ['ENOENT', 'EACCES', 'ECAPABILITY'].includes(fsCode)) return {status: 'unavailable', code};
}

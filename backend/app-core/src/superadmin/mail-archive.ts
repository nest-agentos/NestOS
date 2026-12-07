import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {createModuleLogger, diagnosticContext, randomUUID} from '@nestos/common';
import {sha256HexSync} from '@nestos/llm-context';
import type {MailArchive} from '@nestos/mail';
import type {MailPage, MailQuery, MailThread} from '@nestos/mail/contracts';
import {activityWindow, type MailArchiveRequest} from '@nestos/superadmin';
import {FSError} from '@nestos/vfs-core';
import {queryMailMessages} from './mail-deletion';
import {mailView, withMailArchive} from '../host/mail-view';

const log = createModuleLogger('superadmin.mail');
const encoder = new TextEncoder();
const size = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
type Cursor = {offset: number; revision: number; endUtc?: string; digest: string};

function mailWindow(request: MailArchiveRequest, endUtc: string | undefined, now: number) {
    if (request.days === undefined && endUtc === undefined && request.startUtc === undefined) return;
    const {start, end} = activityWindow({days: request.days, endUtc}, now);
    if (request.startUtc === undefined) return {fromDate: start, toDate: end};
    const fromDate = Date.parse(request.startUtc);
    if (request.days !== undefined || !endUtc || !Number.isFinite(fromDate) || fromDate < 0 || fromDate >= end
        || end - fromDate > 31 * 86_400_000 || new Date(fromDate).toISOString() !== request.startUtc.replace(/(\d{2}:\d{2}:\d{2})Z$/u, '$1.000Z')) {
        throw new FSError('EINVAL', 'Use a valid UTC start before end, at most 31 days apart, without days');
    }
    return {fromDate, toDate: end};
}

function decodeCursor(value?: string): Cursor | undefined {
    if (value === undefined) return;
    let cursor: Cursor;
    try {cursor = JSON.parse(value);} catch {throw new FSError('EINVAL', 'Invalid mail cursor');}
    if (!cursor || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0
        || !Number.isSafeInteger(cursor.revision) || cursor.revision < 0 || typeof cursor.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(cursor.digest)
        || cursor.endUtc !== undefined && typeof cursor.endUtc !== 'string') throw new FSError('EINVAL', 'Invalid mail cursor');
    return cursor;
}

export function prepareQuery(request: MailArchiveRequest, now: number) {
    const cursor = decodeCursor(request.cursor);
    const interval = mailWindow(request, request.endUtc ?? cursor?.endUtc, now);
    const timeWindow = interval && {fromUtc: new Date(interval.fromDate).toISOString(), toUtc: new Date(interval.toDate).toISOString()};
    const digest = sha256HexSync(JSON.stringify([request.sourceId, request.search, timeWindow, ...(request.mode === 'messages' ? ['messages', request.materialId, request.keywords, request.subjectPattern] : [])]));
    if (cursor && cursor.digest !== digest) throw new FSError('EINVAL', 'Mail cursor filters changed');
    const query: MailQuery = {sourceId: request.sourceId, search: request.search, page: request.page, offset: cursor?.offset,
        revision: cursor?.revision, limit: request.limit, summaryOnly: request.mode === 'summary', ...interval};
    return {query, timeWindow, digest};
}

export async function queryMailArchive(vfs: FileSystemsPort, request: MailArchiveRequest, signal: AbortSignal, now = Date.now(), actorId?: string) {
    const started = Date.now(), operationId = randomUUID();
    const diagnostic = {...diagnosticContext(), operation: 'superadmin.mail.query', operationId};
    let stage = 'validate';
    try {
        signal.throwIfAborted();
        const prepared = prepareQuery(request, now);
        if (request.mode === 'messages' || request.keywords !== undefined || request.subjectPattern !== undefined) {
            if (!actorId) throw new FSError('EACCES', 'Archive actor required');
            stage = 'messages.query';
            const result = await queryMailMessages(vfs, actorId, request, prepared, signal);
            log.info('superadmin.mail.query', {...diagnostic, stage, result: 'success', durationMs: Date.now() - started, bytes: size(result)});
            return result;
        }
        stage = 'archive.open';
        const archive = await mailView(vfs);
        try {
            stage = 'archive.query';
            signal.throwIfAborted();
            const page = await archive.queryMail({...prepared.query, view: 'all'});
            signal.throwIfAborted();
            stage = 'response.bound';
            const result = mailResult(page, request, prepared);
            log.info('superadmin.mail.query', {...diagnostic, stage, result: result.status === 'ok' ? 'success' : 'partial',
                code: 'code' in result ? result.code : undefined, durationMs: Date.now() - started, bytes: size(result)});
            return result;
        } finally {await archive.dispose();}
    } catch (error) {
        const errorCode = error instanceof FSError ? error.code : error instanceof Error && /^MAIL_[A-Z_]+$/u.test(error.message) ? error.message : 'MAIL_QUERY_FAILED';
        log.warn('superadmin.mail.query', {...diagnostic, stage, result: 'failure', code: errorCode, durationMs: Date.now() - started});
        if (errorCode === 'MAIL_QUERY_STALE') return {scope: 'emails', status: 'stale', code: errorCode, complete: false};
        throw error;
    }
}

function mailResult(page: MailPage, request: MailArchiveRequest, prepared: ReturnType<typeof prepareQuery>) {
    const {total, messageCount, warnings, sources} = page;
    const coverage = [...new Set(warnings.map(warning => warning.length <= 48 ? warning : 'MAIL_READ_FAILED'))].slice(0, 8);
    const base = {scope: 'emails', status: 'ok', complete: warnings.length === 0, warnings: coverage,
        warningCount: warnings.length, totalThreads: total, matchingMessages: messageCount,
        timeWindow: prepared.timeWindow, sourceCount: sources.length};
    if (request.sourceId && !sources.some(source => source.id === request.sourceId)) {
        return {...base, status: 'source_not_found', code: 'MAIL_SOURCE_NOT_FOUND', complete: false};
    }
    if (request.mode === 'summary') return base;
    const offset = prepared.query.offset ?? (page.page - 1) * page.pageSize;
    const cursor = (next: number) => next < total ? JSON.stringify({offset: next, revision: page.revision,
        endUtc: prepared.timeWindow?.toUtc, digest: prepared.digest}) : undefined;
    return boundedItems(base, page, request, offset, cursor);
}

function boundedItems(base: Record<string, unknown>, page: MailPage, request: MailArchiveRequest, offset: number,
    cursor: (offset: number) => string | undefined) {
    const maxBytes = request.maxBytes ?? 8192;
    const items: ReturnType<typeof mailItem>[] = [];
    const result = {...base, status: 'ok', page: page.page, items, nextCursor: cursor(offset), nextPage: undefined as number | undefined};
    for (const thread of page.threads) {
        const item = mailItem(thread);
        const nextCursor = cursor(offset + items.length + 1);
        if (size({...result, items: [...items, item], nextCursor, nextPage: page.page + 1}) > maxBytes) break;
        items.push(item);
        result.nextCursor = nextCursor;
    }
    if (page.threads.length && !items.length) return {scope: 'emails', status: 'item_too_large', code: 'MAIL_ITEM_EXCEEDS_MAX_BYTES',
        complete: false, nextCursor: result.nextCursor};
    if (!request.cursor && result.nextCursor && items.length === page.threads.length) result.nextPage = page.page + 1;
    return result;
}

function mailItem(thread: MailThread) {
    return {subject: thread.subject.slice(0, 240), from: thread.from.slice(0, 200),
        date: thread.date ? new Date(thread.date).toISOString() : undefined, unread: thread.unread, sourceId: thread.sourceId,
        url: '#/emails/' + encodeURIComponent(thread.id)};
}

const DIGEST_INPUT_BYTES = 24_576;
const DIGEST_MAX_THREADS = 200;

export async function readMailDigestInput(vfs: FileSystemsPort, request: MailArchiveRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    const prepared = prepareQuery(request, Date.now());
    return withMailArchive(vfs, archive => readDigestPages(archive, prepared, signal));
}

async function readDigestPages(archive: MailArchive, prepared: ReturnType<typeof prepareQuery>, signal: AbortSignal) {
    const {query, timeWindow, digest} = prepared;
    const offset = query.offset ?? 0;
    let page = await archive.queryMail({...query, page: undefined, offset, limit: 20});
    const first = page;
    const sourceFound = !query.sourceId || first.sources.some(source => source.id === query.sourceId);
    const items: Array<ReturnType<typeof digestItem>> = [], threadIds: string[] = [];
    let bytes = 2;
    while (page.threads.length) {
        signal.throwIfAborted();
        const before = items.length;
        for (const thread of page.threads) {
            const item = digestItem(thread), length = size(item) + 1;
            if (bytes + length > DIGEST_INPUT_BYTES || items.length === DIGEST_MAX_THREADS) break;
            items.push(item);
            threadIds.push(thread.id);
            bytes += length;
        }
        const next = offset + items.length;
        if (next >= first.total || items.length - before < page.threads.length) break;
        page = await archive.queryMail({...query, page: undefined, offset: next, limit: 20, revision: first.revision});
    }
    const next = offset + items.length;
    const evidence = await archive.inspectEvidence({...query, revision: first.revision}, threadIds, 1000);
    return {items, evidence, timeWindow, sourceFound, warnings: [...new Set(first.warnings)].slice(0, 8), totalThreads: first.total,
        matchingMessages: first.messageCount, reviewedThreads: items.length, complete: first.warnings.length === 0,
        nextCursor: next < first.total ? JSON.stringify({offset: next, revision: first.revision, endUtc: timeWindow?.toUtc, digest}) : undefined};
}

function digestItem(thread: MailThread) {
    return {subject: thread.subject.slice(0, 140), sender: thread.from.slice(0, 80)};
}

import type {FileSystemsPort} from '@nestos/app-contracts/services';
import {mailView} from '../host/mail-view';
import {activityWindow, type ActivityWindowQuery} from './activity-time-window';

export interface MailArchiveRequest extends ActivityWindowQuery {sourceId?: string; search?: string; page?: number}

function mailWindow(request: MailArchiveRequest, now: number) {
    if (request.days === undefined && request.endUtc === undefined) return;
    const {start, end} = activityWindow(request, now);
    return {fromDate: start, toDate: end};
}

export async function queryMailArchive(vfs: FileSystemsPort, request: MailArchiveRequest, signal: AbortSignal, now = Date.now()) {
    signal.throwIfAborted();
    const interval = mailWindow(request, now);
    const archive = await mailView(vfs);
    try {
        signal.throwIfAborted();
        const page = await archive.queryMail({sourceId: request.sourceId, search: request.search, page: request.page, ...interval});
        signal.throwIfAborted();
        if (request.sourceId && !page.sources.some(source => source.id === request.sourceId)) {
            return {scope: 'emails', status: 'source_not_found', code: 'MAIL_SOURCE_NOT_FOUND', complete: false, sources: mailSources(page.sources)};
        }
        const {threads, total, messageCount, warnings} = page;
        return {scope: 'emails', status: 'ok', complete: !warnings.length, warnings, totalThreads: total, matchingMessages: messageCount,
            page: page.page, nextPage: page.page * page.pageSize < total ? page.page + 1 : undefined,
            timeWindow: interval && {fromUtc: new Date(interval.fromDate).toISOString(), toUtc: new Date(interval.toDate).toISOString()},
            sources: mailSources(page.sources), items: threads.map(thread => ({subject: thread.subject.slice(0, 240), from: thread.from.slice(0, 200),
                date: thread.date ? new Date(thread.date).toISOString() : undefined, unread: thread.unread, sourceId: thread.sourceId,
                url: '#/emails/' + encodeURIComponent(thread.id)}))};
    } finally {await archive.dispose();}
}

function mailSources(sources: ReadonlyArray<{id: string; account: string; name: string; provider: string}>) {
    return sources.map(({id, account, name, provider}) => ({id, account, name, provider}));
}

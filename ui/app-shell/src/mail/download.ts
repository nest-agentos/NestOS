import {createModuleLogger, t} from '@nestos/common';
import type {TwinCollectionExecutor} from '@nestos/app-contracts';
import type {ApplicationClient} from '@nestos/app-contracts/services';
import type {MailUIOptions} from '@nestos/mail/ui';

type Twin = ApplicationClient['services']['digitalTwin'];
type Download = NonNullable<MailUIOptions['downloadFromUrl']>;
const log = createModuleLogger('mail');
const reddit = new Set(['www.reddit.com', 'old.reddit.com', 'reddit.com']);

function failure(code: string, terminal = false) {
    return Object.assign(new Error(code), {code, terminal});
}

function linkTarget(link: string): {id: string; values: NonNullable<TwinCollectionExecutor['values']>} {
    let url: URL;
    try {url = new URL(link);} catch {throw failure('MAIL_DOWNLOAD_URL_INVALID', true);}
    if (url.protocol !== 'https:' || url.username || url.password || url.port || link.length > 2048)
        throw failure('MAIL_DOWNLOAD_URL_INVALID', true);
    if (reddit.has(url.hostname)) {
        if (!/^\/r\/[a-z0-9_]{2,21}\/comments\/[a-z0-9]+(?:\/|$)/i.test(url.pathname))
            throw failure('MAIL_DOWNLOAD_REDDIT_POST_REQUIRED', true);
        return {id: 'reddit.collect', values: {mode: 'links', urls: [url.href], limit: 1, replaceExisting: true}};
    }
    const site = url.hostname.replace(/^www\./, '');
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(site) || url.pathname === '/')
        throw failure('MAIL_DOWNLOAD_URL_INVALID', true);
    return {id: 'web.collect', values: {site, mode: 'links', urls: [url.href], limit: 1, replaceExisting: true}};
}

type Submission = {operationId: string; runId: string};
async function submit(twin: NonNullable<Twin>, url: string, operationId: string): Promise<Submission> {
    const item = linkTarget(url);
    const target = (await twin.collectionTools()).find(tool => tool.target.id === item.id)?.target;
    if (!target) throw failure('MAIL_DOWNLOAD_TOOL_UNAVAILABLE', true);
    if (!twin.collectOnce) throw failure('MAIL_DOWNLOAD_UNAVAILABLE', true);
    const collection = {target, destination: 'emails' as const, values: item.values};
    return {operationId, runId: await twin.collectOnce({operationId, name: t('mail.downloadMail'), collection})};
}

async function receipt(twin: NonNullable<Twin>, runId: string) {
    if (!twin.readView) throw failure('MAIL_DOWNLOAD_UNAVAILABLE', true);
    try {await twin.waitScanRun(runId);} catch { /* Read the stored outcome even when the wait reports failure. */ }
    const view = await twin.readView({page: 'runs', runId});
    const run = view.scans.runs.find(row => row.id === runId)?.data;
    if (run?.state === 'succeeded' && run.collectionProgress?.batchCount !== undefined)
        return {written: run.collectionProgress.batchCount};
    if (!run || run.state === 'queued' || run.state === 'running') throw failure('MAIL_DOWNLOAD_OUTCOME_PENDING');
    const detail = run.errorDetail?.match(/\b(?:REDDIT|WEB|ARCHIVE|MAIL)_[A-Z0-9_]+\b/)?.[0];
    throw failure(detail || run.error || 'MAIL_DOWNLOAD_FAILED', true);
}

export function mailDownloader(getTwin: () => Twin | Promise<Twin>): Download {
    let last: Submission | undefined;
    return async (url, operationId) => {
        const started = performance.now();
        try {
            const twin = await getTwin();
            if (!twin?.collectOnce || !twin.readView) throw failure('MAIL_DOWNLOAD_UNAVAILABLE', true);
            if (last?.operationId !== operationId) last = await submit(twin, url, operationId);
            const result = await receipt(twin, last.runId);
            log.info('mail.download', {operationId, stage: 'archive', result: 'success', written: result.written,
                durationMs: Math.round(performance.now() - started)});
            return result;
        } catch (error) {
            const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'MAIL_DOWNLOAD_FAILED';
            log.warn('mail.download', {operationId, stage: 'archive', result: 'failure', code,
                durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    };
}

import {createModuleLogger, sha256HexSync, t} from '@nestos/common';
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

async function submit(twin: NonNullable<Twin>, url: string, operationId: string): Promise<string> {
    const item = linkTarget(url);
    const target = (await twin.collectionTools()).find(tool => tool.target.id === item.id)?.target;
    if (!target) throw failure('MAIL_DOWNLOAD_TOOL_UNAVAILABLE', true);
    if (!twin.collectOnce) throw failure('MAIL_DOWNLOAD_UNAVAILABLE', true);
    const collection = {target, destination: 'emails' as const, values: item.values};
    return twin.collectOnce({operationId, name: t('mail.downloadMail'), collection});
}

export function mailDownloader(getTwin: () => Twin | Promise<Twin>): Download {
    return async (url, operationId) => {
        const started = performance.now();
        try {
            const twin = await getTwin();
            if (!twin?.collectOnce) throw failure('MAIL_DOWNLOAD_UNAVAILABLE', true);
            const runId = await submit(twin, url, operationId);
            log.info('mail.download', {operationId, runId, stage: 'queue', result: 'success',
                durationMs: Math.round(performance.now() - started)});
            return {state: 'queued', runId, wait: () => twin.waitScanRun(runId)};
        } catch (error) {
            const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'MAIL_DOWNLOAD_QUEUE_FAILED';
            log.warn('mail.download', {operationId, stage: 'queue', result: 'failure', code,
                durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    };
}

// Keep the identity in sync with the Reddit and web archive writers.
export function mailDownloadId(link: string): string {
    const url = new URL(link);
    if (reddit.has(url.hostname)) return '/reddit/' + url.pathname.split('/')[4]!.toLowerCase() + '.email';
    const site = url.hostname.replace(/^www\./, '');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
        if (/^(utm_.*|fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
    }
    return '/web/' + site + '/' + sha256HexSync(url.href) + '.email';
}

import {createHash} from 'node:crypto';
import {archiveEmail, linksIn, mailHeaders, readExisting, writeArchive} from './mail-archive.mjs';
import {fetchPage, failure, sharpSearchClient} from './sharp-search.mjs';

const trackers = /^(utm_.*|fbclid|gclid|mc_cid|mc_eid)$/i;

export function articleUrl(value, site) {
    let url;
    try {url = new URL(value);} catch {return;}
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
    if (![site, 'www.' + site].includes(url.hostname) && !url.hostname.endsWith('.' + site)) return;
    if (url.pathname === '/') return;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (trackers.test(key)) url.searchParams.delete(key);
    return url.href;
}

async function articleLinks(args, client) {
    if (args.mode === 'links' && !args.urls?.length) throw failure('WEB_LINKS_REQUIRED');
    if (args.mode === 'search' && !args.query) throw failure('WEB_QUERY_REQUIRED');
    const links = args.mode === 'links' ? args.urls : linksIn(await client.call('search', {
        query: 'site:' + args.site + ' ' + args.query, limit: Math.min(20, args.limit * 2),
    }));
    const urls = links.map(value => articleUrl(value, args.site));
    if (args.mode === 'links' && urls.some(url => !url)) throw failure('WEB_LINK_INVALID');
    return [...new Set(urls.filter(Boolean))].slice(0, args.mode === 'links' ? args.limit : args.limit * 2);
}

async function saveArticle(client, vfs, path, requested, {site, replaceExisting}, signal) {
    const alias = path + '/.aliases/' + digest(requested);
    const knownId = await readExisting(vfs, alias, 128);
    const knownPath = path + '/' + knownId + '.email';
    const known = /^[a-f0-9]{64}$/.test(knownId);
    if (!replaceExisting && known && await vfs.isFileSuppressed?.(knownPath)) return false;
    const original = known ? await readExisting(vfs, knownPath, 512 * 1024) : undefined;
    if (original !== undefined && !replaceExisting) return false;
    const page = await fetchPage(client, requested);
    const url = articleUrl(page.url, site);
    if (!url) throw failure('WEB_ARTICLE_REDIRECTED');
    const id = digest(url), file = path + '/' + id + '.email';
    signal?.throwIfAborted();
    if (original !== undefined && id !== knownId) throw failure('WEB_ARTICLE_ID_MISMATCH');
    const existing = knownId === id ? original : await readExisting(vfs, file, 512 * 1024);
    const written = await publishArticle(vfs, file, {url, id, site}, page, existing, replaceExisting);
    await writeArchive(vfs, alias, id);
    return written;
}

async function publishArticle(vfs, file, post, page, existing, replaceExisting) {
    if (!replaceExisting && (existing !== undefined || await vfs.isFileSuppressed?.(file))) return false;
    const headers = mailHeaders(existing, post.id + '@' + post.site);
    if (existing !== undefined && !headers.matches) throw failure('WEB_ARTICLE_ID_MISMATCH');
    const content = archiveEmail(post, {...page, title: headers.subject || page.title}, post.site, 'Web', headers.date);
    return writeArchive(vfs, file, content, replaceExisting ? {content: existing} : undefined);
}

const digest = value => createHash('sha256').update(value).digest('hex');

export async function collectWeb(args, context, client = sharpSearchClient(context.signal, fetch, undefined, context)) {
    const {vfs, signal, operationId} = context, started = Date.now(), path = 'web/' + args.site;
    let stage = 'connect';
    if (!vfs?.readFile || !vfs?.writeFile || !operationId) throw failure('WEB_WORKSPACE_REQUIRED');
    try {
        if (args.replaceExisting && args.mode !== 'links') throw failure('WEB_REPLACE_REQUIRES_LINK');
        await client.connect();
        stage = 'discover';
        const links = await articleLinks(args, client);
        stage = 'archive';
        if (!await readExisting(vfs, path + '/.mail-source.json', 8192)) await writeArchive(vfs, path + '/.mail-source.json',
            JSON.stringify({format: 'nestos.mail-source', version: 1, provider: {id: 'web', name: 'Web'},
                account: {id: args.site, name: args.site}}));
        const result = await saveArticles(links, args, {client, vfs, path, signal});
        console.info('[WebCollection]', JSON.stringify({operation: 'web.collect', operationId, stage, result: 'success', ...result, durationMs: Date.now() - started}));
        return {...result, collection: {version: 1, complete: true, processed: result.written + result.skipped, batchCount: result.written}};
    } catch (error) {
        const code = /^(WEB|REDDIT|ARCHIVE)_[A-Z0-9_]+$/.test(error?.code) ? error.code : 'WEB_COLLECTION_FAILED';
        console.info('[WebCollection]', JSON.stringify({operation: 'web.collect', operationId, stage, result: 'failure', code, durationMs: Date.now() - started}));
        throw failure(code);
    }
}

async function saveArticles(links, args, {client, vfs, path, signal}) {
    let written = 0, skipped = 0, unavailable = 0, firstFailure;
    for (const link of links) {
        if (written + skipped >= args.limit) break;
        signal?.throwIfAborted();
        try {
            if (await saveArticle(client, vfs, path, link, args, signal)) written++;
            else skipped++;
        } catch (error) {
            if (args.mode !== 'search' || !['WEB_ARTICLE_REDIRECTED', 'REDDIT_FETCH_FAILED', 'REDDIT_UPSTREAM_HTTP_403', 'REDDIT_UPSTREAM_HTTP_404'].includes(error?.code))
                throw error;
            firstFailure ??= error;
            unavailable++;
        }
    }
    if (!written && !skipped && firstFailure) throw firstFailure;
    return {written, skipped, unavailable};
}

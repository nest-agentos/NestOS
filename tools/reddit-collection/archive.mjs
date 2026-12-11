import {archiveEmail, linksIn, mailHeaders, readExisting, writeArchive} from './mail-archive.mjs';
import {fetchPage, failure, sharpSearchClient} from './sharp-search.mjs';
import {isRedditGate, redditContent} from './reddit-content.mjs';
import {expandRedditReplies} from './reddit-replies.mjs';
import {redditFilter, scanNewPosts, scanPublicReddit} from './reddit-listing.mjs';

const HOST = 'https://www.reddit.com';
const DIRECTORY = 'reddit';
const REDDIT_FORMAT = 'X-NestOS-Reddit-Format: 3';
const SOURCE = JSON.stringify({format: 'nestos.mail-source', version: 1, name: 'Reddit',
    provider: {id: 'reddit', name: 'Reddit'}, account: {id: 'public', name: 'Reddit'}});
const SOURCE_HOSTS = new Set(['www.reddit.com', 'old.reddit.com', 'reddit.com']);

export function redditPost(value, community) {
    let url;
    try {url = new URL(value.replaceAll('&amp;', '&'), HOST);} catch {return;}
    if (url.protocol !== 'https:' || !SOURCE_HOSTS.has(url.hostname)) return;
    const match = /^\/r\/([a-z0-9_]{2,21})\/comments\/([a-z0-9]+)(?:\/([^/]+))?(?:\/|$)/i.exec(url.pathname);
    if (!match || community && match[1].toLowerCase() !== community.toLowerCase()) return;
    const id = match[2].toLowerCase();
    const suffix = match[3] ? match[3] + '/' : '';
    return {id, community: match[1].toLowerCase(), url: HOST + '/r/' + match[1] + '/comments/' + id + '/' + suffix};
}

function redditLinks(text) {
    const absolute = linksIn(text);
    const relative = Array.from(text.matchAll(/(?:^|[\s(])(\/r\/[a-z0-9_]+\/comments\/[a-z0-9]+[^\s<>"'()[\]]*)/gi), match => match[1]);
    return [...absolute, ...relative];
}

export function redditListing(value, defaultSort = 'new') {
    const bare = /^(?:r\/)?([a-z0-9_]{2,21})$/i.exec(value);
    if (bare) return communityListing(bare[1], defaultSort);
    let url;
    try {url = new URL(value, HOST);} catch {throw failure('REDDIT_LISTING_INVALID');}
    if (!SOURCE_HOSTS.has(url.hostname) || url.protocol !== 'https:' || url.username || url.password || url.port)
        throw failure('REDDIT_LISTING_INVALID');
    const listing = /^\/r\/([a-z0-9_]{2,21})(?:\/(new|hot|top))?\/?$/i.exec(url.pathname);
    if (listing) return communityListing(listing[1], listing[2]?.toLowerCase() ?? defaultSort);
    if (url.pathname === '/' && url.searchParams.get('feed') === 'home') return {url: HOST + '/?feed=home'};
    throw failure('REDDIT_LISTING_INVALID');
}

function communityListing(value, sort) {
    const community = value.toLowerCase();
    return {community, url: HOST + '/r/' + community + '/' + sort + '/'};
}

async function discover(args, client) {
    if (args.mode === 'links') {
        if (!args.urls?.length) throw failure('REDDIT_LINKS_REQUIRED');
        const posts = args.urls.map(url => redditPost(url));
        if (posts.some(post => !post)) throw failure('REDDIT_LINK_INVALID');
        return {posts: unique(posts, args.limit)};
    }
    if (args.mode === 'search' && !args.query) throw failure('REDDIT_QUERY_REQUIRED');
    const sort = args.mode === 'hot' ? 'hot' : 'new';
    const sources = [...new Map(args.sources.map(value => redditListing(value, sort)).map(source => [source.url, source])).values()];
    const results = await Promise.allSettled(sources.map(source => sourcePosts(source, args, client)));
    const lists = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    const interleaved = Array.from({length: args.limit}, (_, index) => lists.map(list => list[index])).flat();
    return {posts: unique(interleaved, args.limit), failedSource: results.find(result => result.status === 'rejected')?.reason};
}

async function sourcePosts(source, args, client) {
    const scope = source.community ? 'reddit.com/r/' + source.community + '/comments' : 'reddit.com';
    const text = args.mode === 'search' ? await client.call('search', {query: 'site:' + scope + ' ' + args.query, limit: args.limit})
        : (await fetchPage(client, source.url)).text;
    const posts = unique(redditLinks(text).map(url => redditPost(url, source.community)), args.limit);
    if (args.mode !== 'search' && !posts.length) throw failure('REDDIT_LISTING_EMPTY');
    return posts;
}

function unique(posts, limit) {
    const best = new Map();
    for (const post of posts.filter(Boolean)) {
        if (!best.has(post.id) || post.url.length > best.get(post.id).url.length) best.set(post.id, post);
    }
    return [...best.values()].slice(0, limit);
}

async function savePost(post, client, vfs, signal, refresh, replaceExisting = false) {
    const path = DIRECTORY + '/' + post.id + '.email';
    signal?.throwIfAborted();
    if (!replaceExisting && await vfs.isFileSuppressed?.(path)) return false;
    const existing = refresh?.existing ?? await readExisting(vfs, path, 512 * 1024);
    const headers = mailHeaders(existing, post.id + '@reddit.com');
    if (replaceExisting && existing !== undefined && !headers.matches) throw failure('REDDIT_REFRESH_ID_MISMATCH');
    if (!refresh && !replaceExisting && headers.lines && (headers.lines.split(/\r?\n/).includes(REDDIT_FORMAT)
        || hasArchivedDiscussion(existing) || !headers.matches)) return false;
    const page = await fetchPage(client, post.url + '?sort=top');
    if (isRedditGate(page.text)) throw failure('REDDIT_POST_BLOCKED');
    if (redditPost(page.url, post.community)?.id !== post.id) throw failure('REDDIT_POST_ID_MISMATCH');
    const content = redditContent(page);
    if (!content) throw failure('REDDIT_POST_BODY_UNAVAILABLE');
    if (replaceExisting && existing && hasArchivedDiscussion(existing) && !content.hasDiscussion) throw failure('REDDIT_DISCUSSION_UNAVAILABLE');
    const replyCode = replaceExisting ? await appendReplies(content, page, post, client, signal, existing === undefined) : undefined;
    const subject = headers.subject || content.title;
    const date = headers.date ?? (post.createdAt === undefined ? undefined : new Date(post.createdAt).toISOString());
    signal?.throwIfAborted();
    const email = archiveEmail({...post, site: 'reddit.com'}, {...content, title: subject}, 'r/' + post.community, 'Reddit', date, [REDDIT_FORMAT]);
    const written = refresh ? await vfs.publishMailRefresh(path, refresh.operationId, email) === 'published'
        : await writeArchive(vfs, path, email, replaceExisting ? {content: existing} : undefined);
    return written && {hasDiscussion: content.hasDiscussion, replyCode};
}

async function appendReplies(content, page, post, client, signal, allowPartial) {
    const replies = await expandRedditReplies(page, post, client, signal, allowPartial);
    if (replies.text) content.text += '\n\n### 展开的回复\n\n' + replies.text;
    const notice = replies.code ? '\n\n> 部分折叠回复不可用。已保存可读取的评论。' : '';
    const recent = replies.recent ? '\n\n### 按最新排序补采\n\n' + replies.recent : '';
    const size = Buffer.byteLength(content.text + notice);
    if (size > 480 * 1024) throw failure('REDDIT_POST_TOO_LARGE');
    if (size + Buffer.byteLength(recent) <= 480 * 1024) content.text += recent;
    content.text += notice;
    return replies.code;
}

async function fetchRefresh(queue, client, {vfs, signal}) {
    const existing = await readExisting(vfs, queue.path, 512 * 1024);
    if (existing === undefined) throw failure('REDDIT_REFRESH_ARCHIVE_UNAVAILABLE');
    const [headers, body] = existing.split(/\r?\n\r?\n/, 2);
    const post = redditPost(body?.split(/\r?\n/, 1)[0] ?? '');
    if (!post || queue.path !== DIRECTORY + '/' + post.id + '.email' ||
        !headers.split(/\r?\n/).includes('Message-ID: <' + post.id + '@reddit.com>')) throw failure('REDDIT_REFRESH_ID_MISMATCH');
    return savePost(post, client, vfs, signal, {...queue, existing});
}

async function refreshPosts(args, client, context) {
    if (args.replaceExisting) return {queue: [], written: 0, withDiscussion: 0};
    const {vfs} = context;
    const queue = vfs.publishMailRefresh ? await vfs.pendingMailRefresh?.(DIRECTORY, args.limit) ?? [] : [];
    return {queue, ...await saveBatch(queue, entry => fetchRefresh(entry, client, context), context.signal)};
}

function hasArchivedDiscussion(mail) {
    const discussion = /^## 热门讨论[ \t]*\r?\n\s*([\s\S]+)$/m.exec(mail)?.[1]?.trim();
    return Boolean(discussion && !discussion.startsWith('公开页面未提供可提取的评论。'));
}

function report(context, stage, result, started, metadata) {
    console.info('[RedditCollection]', JSON.stringify({operation: 'reddit.collect', operationId: context.operationId, stage,
        result, durationMs: Date.now() - started, ...metadata}));
}

export async function collectReddit(args, context, client = sharpSearchClient(context.signal), dataListing) {
    const {vfs, signal} = context, started = Date.now();
    if (!vfs?.writeFile || !vfs.readFile || !context.operationId) throw failure('REDDIT_WORKSPACE_REQUIRED');
    let stage = 'filter';
    try {
        if (args.replaceExisting && args.mode !== 'links') throw failure('REDDIT_REPLACE_REQUIRES_LINK');
        const filter = redditFilter(args);
        if (filter) return await collectFiltered(args, filter, client, dataListing, context, started);
        stage = 'connect';
        await client.connect();
        stage = 'refresh';
        const refresh = await refreshPosts(args, client, context);
        report(context, stage, refresh.failed ? 'failure' : 'success', started,
            {requested: refresh.queue.length, written: refresh.written, ...(refresh.failed ? {code: errorCode(refresh.failed.reason, signal)} : {})});
        stage = 'discover';
        const {posts, failedSource} = await discoverAfterRefresh(args, client, refresh.queue);
        if (!posts.length && failedSource) throw failedSource;
        report(context, stage, 'success', started, {posts: posts.length});
        stage = 'archive';
        if (!await readExisting(vfs, DIRECTORY + '/.mail-source.json', 8192)) await writeArchive(vfs, DIRECTORY + '/.mail-source.json', SOURCE);
        const saved = await saveBatch(posts, post => savePost(post, client, vfs, signal, undefined, args.replaceExisting), signal);
        if (saved.failed) throw saved.failed.reason;
        if (failedSource) throw failedSource;
        if (refresh.failed) {stage = 'refresh'; throw refresh.failed.reason;}
        return reportCoverage(context, started, saved, refresh, posts.length);
    } catch (error) {
        const code = errorCode(error, signal);
        report(context, stage, 'failure', started, {code});
        throw failure(code);
    }
}

async function collectFiltered(args, filter, client, dataListing, context, started) {
    const listings = args.sources.map(value => redditListing(value, 'new'));
    if (listings.some(source => !source.community || !source.url.endsWith('/new/'))) throw failure('REDDIT_FILTER_SOURCE_INVALID');
    const communities = [...new Set(listings.map(source => source.community))];
    const scans = await scanCandidates(communities, filter, started, client, args.connection, dataListing);
    const posts = unique(scans.flatMap(scan => scan.posts).sort((a, b) => a.createdAt - b.createdAt), Infinity);
    const {vfs, signal} = context;
    const selected = await selectUnarchived(posts, vfs, args.limit, signal);
    const listing = {scanned: scans.reduce((sum, scan) => sum + scan.scanned, 0), matched: posts.length,
        pages: scans.reduce((sum, scan) => sum + scan.pages, 0), coveredWindow: scans.every(scan => scan.coveredWindow),
        archiveLimitReached: selected.length > args.limit};
    const incomplete = scans.find(scan => !scan.coveredWindow);
    report(context, 'listing.filter', listing.coveredWindow ? 'success' : 'partial', started,
        {...listing, ...(incomplete ? {code: incomplete.reason ?? 'REDDIT_DATA_LISTING_PAGE_LIMIT'} : {})});
    const batch = selected.slice(0, args.limit);
    if (batch.length && args.connection) await client.connect();
    const saved = batch.length ? await archiveFiltered(batch, client, context) : {written: 0, withDiscussion: 0};
    return {...reportCoverage(context, started, saved, {queue: [], written: 0, withDiscussion: 0}, batch.length), listing};
}

async function scanCandidates(communities, filter, started, client, connection, dataListing) {
    if (!connection) {
        await client.connect();
        const scans = [];
        for (let first = 0; first < communities.length; first += 2) {
            scans.push(...await Promise.all(communities.slice(first, first + 2)
                .map(community => scanPublicReddit(community, filter, client, redditPost))));
        }
        return scans;
    }
    if (!dataListing) throw failure('REDDIT_DATA_CONNECTION_REQUIRED');
    const list = await dataListing();
    return Promise.all(communities.map(community => scanNewPosts(community, filter, started, list, redditPost)));
}

async function selectUnarchived(posts, vfs, limit, signal) {
    const shortlisted = [];
    for (let index = 0; index < posts.length && shortlisted.length <= limit; index += 8) {
        signal?.throwIfAborted();
        const choices = await Promise.all(posts.slice(index, index + 8).map(async post => {
            const path = DIRECTORY + '/' + post.id + '.email';
            const archived = vfs.stat ? await vfs.stat(path) : await readExisting(vfs, path, 512 * 1024) !== undefined;
            return !archived && !await vfs.isFileSuppressed?.(path) ? post : undefined;
        }));
        shortlisted.push(...choices.filter(Boolean));
    }
    return shortlisted;
}

async function archiveFiltered(posts, client, {vfs, signal}) {
    if (!await readExisting(vfs, DIRECTORY + '/.mail-source.json', 8192)) await writeArchive(vfs, DIRECTORY + '/.mail-source.json', SOURCE);
    const saved = await saveBatch(posts, post => savePost(post, client, vfs, signal), signal);
    if (saved.failed) throw saved.failed.reason;
    return saved;
}

async function discoverAfterRefresh(args, client, queue) {
    const limit = args.limit - queue.length;
    if (!limit) return {posts: []};
    const result = await discover({...args, limit}, client);
    const requested = new Set(queue.map(entry => entry.path));
    return {...result, posts: result.posts.filter(post => !requested.has(DIRECTORY + '/' + post.id + '.email'))};
}

function reportCoverage(context, started, saved, refresh, discovered) {
    const written = saved.written + refresh.written, withDiscussion = saved.withDiscussion + refresh.withDiscussion;
    const processed = discovered + refresh.queue.length;
    const coverage = {written, skipped: processed - written, withDiscussion, withoutDiscussion: written - withDiscussion};
    if (saved.replyCode) report(context, 'replies', 'partial', started, {code: saved.replyCode, count: saved.partialReplies});
    report(context, 'archive', 'success', started, coverage);
    return {...coverage, ...(saved.partialReplies ? {partialReplies: saved.partialReplies} : {}), collection: {version: 1, complete: true, processed, batchCount: written}};
}

function errorCode(error, signal) {
    if (/^(REDDIT|ARCHIVE)_[A-Z0-9_]+$/.test(error?.code)) return error.code;
    if (['ECONFLICT', 'EACCES', 'ENOENT', 'EIO', 'ENOSPC', 'EROFS'].includes(error?.code)) return 'REDDIT_REFRESH_' + error.code;
    return signal?.aborted ? 'REDDIT_COLLECTION_CANCELLED' : 'REDDIT_COLLECTION_FAILED';
}

async function saveBatch(posts, save, signal) {
    let written = 0, withDiscussion = 0;
    let failed, partialReplies = 0, replyCode;
    for (let index = 0; index < posts.length; index += 4) {
        signal?.throwIfAborted();
        const results = await Promise.allSettled(posts.slice(index, index + 4).map(save));
        const saved = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
        written += saved.length;
        withDiscussion += saved.filter(result => result.hasDiscussion).length;
        const partial = saved.filter(result => result.replyCode);
        partialReplies += partial.length;
        replyCode ??= partial[0]?.replyCode;
        failed ??= results.find(result => result.status === 'rejected');
    }
    return {written, withDiscussion, partialReplies, replyCode, failed};
}

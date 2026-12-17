import {collectionQueue} from './collection-queue.mjs';
import {blocked} from './server-queue.mjs';
import {archiveEmail, linksIn, mailHeaders, readExisting, writeArchive} from './mail-archive.mjs';
import {fetchPage, failure, sharpSearchClient} from './sharp-search.mjs';
import {isRedditGate, redditContent} from './reddit-content.mjs';
import {expandRedditReplies} from './reddit-replies.mjs';
import {redditFilter, scanHotPosts, scanPublicReddit} from './reddit-listing.mjs';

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

export function redditListing(value) {
    const bare = /^(?:r\/)?([a-z0-9_]{2,21})$/i.exec(value);
    if (bare) return communityListing(bare[1]);
    let url;
    try {url = new URL(value, HOST);} catch {throw failure('REDDIT_LISTING_INVALID');}
    if (!SOURCE_HOSTS.has(url.hostname) || url.protocol !== 'https:' || url.username || url.password || url.port)
        throw failure('REDDIT_LISTING_INVALID');
    const listing = /^\/r\/([a-z0-9_]{2,21})(?:\/(new|hot|top))?\/?$/i.exec(url.pathname);
    if (listing) return communityListing(listing[1]);
    if (url.pathname === '/' && url.searchParams.get('feed') === 'home') return {url: HOST + '/hot/'};
    throw failure('REDDIT_LISTING_INVALID');
}

function communityListing(value) {
    const community = value.toLowerCase();
    return {community, url: HOST + '/r/' + community + '/hot/'};
}

async function discover(args, client) {
    if (args.mode === 'links') {
        if (!args.urls?.length) throw failure('REDDIT_LINKS_REQUIRED');
        const posts = args.urls.map(url => redditPost(url));
        if (posts.some(post => !post)) throw failure('REDDIT_LINK_INVALID');
        return {posts: unique(posts, args.limit)};
    }
    if (args.mode === 'search' && !args.query) throw failure('REDDIT_QUERY_REQUIRED');
    const sources = [...new Map(args.sources.map(value => redditListing(value)).map(source => [source.url, source])).values()];
    const lists = [];
    for (const source of sources) lists.push(await sourcePosts(source, args, client));
    const interleaved = Array.from({length: args.limit}, (_, index) => lists.map(list => list[index])).flat();
    return {posts: unique(interleaved, args.limit)};
}

async function sourcePosts(source, args, client) {
    const scope = source.community ? 'reddit.com/r/' + source.community + '/comments' : 'reddit.com';
    const text = args.mode === 'search' ? await client.call('search', {query: 'site:' + scope + ' ' + args.query, limit: Math.min(20, args.limit)})
        : await hotHead(client, source.url);
    const posts = unique(redditLinks(text).map(url => redditPost(url, source.community)), args.limit);
    if (args.mode === 'search') return posts;
    if (source.community && posts.length < args.limit) return moreHot(posts, source.community, args.limit, client);
    if (!posts.length) throw failure('REDDIT_LISTING_EMPTY');
    return posts;
}

async function hotHead(client, url) {
    try {return (await fetchPage(client, url)).text;}
    catch (error) {
        if (error.code !== 'REDDIT_LISTING_EMPTY') throw error;
        return '';
    }
}

function unique(posts, limit) {
    const best = new Map();
    for (const post of posts.filter(Boolean)) {
        if (!best.has(post.id) || post.url.length > best.get(post.id).url.length) best.set(post.id, post);
    }
    return [...best.values()].slice(0, limit);
}

async function moreHot(initial, community, limit, client) {
    let posts = initial;
    const url = new URL('/svc/shreddit/community-more-posts/hot/', HOST);
    url.searchParams.set('name', community);
    while (posts.length < limit) {
        let page;
        try {page = await fetchPage(client, url.href);}
        catch (error) {
            if (!posts.length || error.code !== 'REDDIT_LISTING_EMPTY') throw error;
            break;
        }
        const rows = redditLinks(page.text).map(link => redditPost(link, community)).filter(Boolean);
        const next = unique([...posts, ...rows], limit);
        if (!rows.length || next.length === posts.length && url.searchParams.has('after')) break;
        url.searchParams.set('after', 't3_' + rows.at(-1).id);
        posts = next;
    }
    if (!posts.length) throw failure('REDDIT_LISTING_EMPTY');
    return posts;
}

async function savePost(post, client, vfs, signal, refresh, replaceExisting = false, hot = false) {
    const path = DIRECTORY + '/' + post.id + '.email';
    signal?.throwIfAborted();
    if (!replaceExisting && await vfs.isFileSuppressed?.(path)) return false;
    const existing = refresh?.existing ?? await readExisting(vfs, path, 512 * 1024);
    const headers = mailHeaders(existing, post.id + '@reddit.com');
    if (existing !== undefined && !headers.matches) {
        if (hot) return false;
        throw failure('REDDIT_REFRESH_ID_MISMATCH');
    }
    if (!hot && !refresh && !replaceExisting && headers.lines) return false;
    const page = await fetchPage(client, post.url + '?sort=top');
    if (isRedditGate(page.text)) throw failure('REDDIT_POST_BLOCKED');
    if (redditPost(page.url, post.community)?.id !== post.id) throw failure('REDDIT_POST_ID_MISMATCH');
    const content = redditContent(page);
    if (!content) throw failure('REDDIT_POST_BODY_UNAVAILABLE');
    const replies = await appendReplies(content, page, post, client, signal, !replaceExisting || existing === undefined);
    const result = {hasBody: content.hasBody, hasDiscussion: content.hasDiscussion, comments: replies.comments,
        replyCode: replies.code, retryAt: replies.retryAt};
    if (existing && losesContent(existing, content, replies)) {
        if (replaceExisting || refresh) throw failure('REDDIT_DISCUSSION_UNAVAILABLE');
        return {...result, written: false, incomplete: true};
    }
    const email = postEmail(post, content, headers, replies);
    signal?.throwIfAborted();
    const written = refresh ? await vfs.publishMailRefresh(path, refresh.operationId, email) === 'published'
        : await writeArchive(vfs, path, email, replaceExisting || hot ? {content: existing} : undefined);
    return {...result, written};
}

function postEmail(post, content, headers, replies) {
    const title = headers.subject || content.title;
    const date = headers.date ?? (post.createdAt === undefined ? undefined : new Date(post.createdAt).toISOString());
    return archiveEmail({...post, site: 'reddit.com'}, {...content, title}, 'r/' + post.community, 'Reddit', date,
        [REDDIT_FORMAT, 'X-NestOS-Comments: ' + replies.comments, 'X-NestOS-Partial: ' + Boolean(replies.code || !content.hasBody || !content.hasDiscussion)]);
}

function losesContent(existing, content, replies) {
    const count = Number(/^X-NestOS-Comments: (\d+)/m.exec(existing.split(/\r?\n\r?\n/, 1)[0])?.[1] ?? 0);
    const body = /## 帖子正文\s+([\s\S]*?)\n## 热门讨论/.exec(existing)?.[1]?.trim();
    if (body && !body.startsWith('此帖的公开页面未提供') && !content.hasBody) return true;
    if (!hasArchivedDiscussion(existing)) return false;
    return !content.hasDiscussion || replies.comments < count || blocked(replies.code);
}

async function appendReplies(content, page, post, client, signal, allowPartial) {
    const replies = await expandRedditReplies(page, post, client, signal, allowPartial);
    if (replies.text) {
        content.hasDiscussion = true;
        content.text = content.text.replace('公开页面未提供可提取的评论。', '') + '\n\n### 展开的回复\n\n' + replies.text;
    }
    if (replies.code) content.text += '\n\n> 部分折叠回复不可用。已保存可读取的评论。';
    if (Buffer.byteLength(content.text) > 480 * 1024) throw failure('REDDIT_POST_TOO_LARGE');
    return replies;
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

function hasArchivedDiscussion(mail) {
    const discussion = /^## 热门讨论[ \t]*\r?\n\s*([\s\S]+)$/m.exec(mail)?.[1]?.trim();
    return Boolean(discussion && !discussion.startsWith('公开页面未提供可提取的评论。'));
}

function report(context, stage, result, started, metadata) {
    console.info('[RedditCollection]', JSON.stringify({operation: 'reddit.collect', operationId: context.operationId, stage,
        result, durationMs: Date.now() - started, ...metadata}));
}

export async function collectReddit(args, context, client, dataListing) {
    const {vfs, signal} = context, started = Date.now();
    if (!vfs?.writeFile || !vfs.readFile || !context.operationId) throw failure('REDDIT_WORKSPACE_REQUIRED');
    const queue = collectionQueue(context);
    client ??= sharpSearchClient(signal, fetch, queue.waiting, context);
    let stage = 'filter';
    try {
        if (args.replaceExisting && args.mode !== 'links') throw failure('REDDIT_REPLACE_REQUIRES_LINK');
        const filter = redditFilter(args);
        let listing;
        stage = 'connect';
        if (!filter || !args.connection) await client.connect();
        stage = 'discover';
        if (!await queue.restore()) {
            if (filter) listing = await collectFiltered(args, filter, client, dataListing, context, started, queue);
            else await prepareQueue(args, context, client, queue, started);
        }
        if (filter && args.connection && (!listing || listing.matched)) await client.connect();
        stage = 'archive';
        await ensureSource(vfs);
        const saved = await queue.process(entry => archiveEntry(entry, client, context, args));
        report(context, stage, saved.collection.complete ? 'success' : 'partial', started, saved.collection);
        return listing ? {...saved, listing} : saved;
    } catch (error) {
        const code = errorCode(error, signal);
        report(context, stage, 'failure', started, {code});
        throw failure(code);
    }
}

function archiveEntry(entry, client, context, args) {
    if (entry.path) return fetchRefresh(entry, client, context);
    const hot = !['links', 'search'].includes(args.mode);
    return savePost(entry, client, context.vfs, context.signal, undefined, args.replaceExisting, hot);
}

async function ensureSource(vfs) {
    if (!await readExisting(vfs, DIRECTORY + '/.mail-source.json', 8192)) await writeArchive(vfs, DIRECTORY + '/.mail-source.json', SOURCE);
}

async function prepareQueue(args, context, client, queue, started) {
    const {vfs} = context;
    const refresh = !['hot', 'links'].includes(args.mode) && !args.replaceExisting && vfs.publishMailRefresh ? await vfs.pendingMailRefresh?.(DIRECTORY, args.limit) ?? [] : [];
    const limit = args.limit - refresh.length;
    await vfs.saveCollectionCheckpoint?.('', {version:1, processed:0, total:args.limit, complete:false, stage:'listing'});
    const {posts} = limit ? await discover({...args, limit}, client) : {posts: []};
    const requested = new Set(refresh.map(entry => entry.path));
    const selected = posts.filter(post => !requested.has(DIRECTORY + '/' + post.id + '.email'));
    await queue.begin([...refresh, ...selected]);
    report(context, 'discover', 'success', started, {posts: selected.length, refresh: refresh.length});
}

async function collectFiltered(args, filter, client, dataListing, context, started, queue) {
    const listings = args.sources.map(value => redditListing(value));
    if (listings.some(source => !source.community || !source.url.endsWith('/hot/'))) throw failure('REDDIT_FILTER_SOURCE_INVALID');
    const communities = [...new Set(listings.map(source => source.community))];
    const scans = await scanCandidates(communities, filter, started, client, args.connection, dataListing);
    const posts = unique(scans.flatMap(scan => scan.posts), Infinity);
    const selected = posts;
    const listing = {scanned: scans.reduce((sum, scan) => sum + scan.scanned, 0), matched: posts.length,
        pages: scans.reduce((sum, scan) => sum + scan.pages, 0), coveredWindow: scans.every(scan => scan.coveredWindow),
        archiveLimitReached: selected.length > args.limit};
    const incomplete = scans.find(scan => !scan.coveredWindow);
    report(context, 'listing.filter', listing.coveredWindow ? 'success' : 'partial', started,
        {...listing, ...(incomplete ? {code: incomplete.reason ?? 'REDDIT_DATA_LISTING_PAGE_LIMIT'} : {})});
    await queue.begin(selected.slice(0, args.limit));
    return listing;
}

async function scanCandidates(communities, filter, started, client, connection, dataListing) {
    if (connection && !dataListing) throw failure('REDDIT_DATA_CONNECTION_REQUIRED');
    const list = connection && await dataListing();
    const scans = [];
    for (const community of communities) scans.push(list
        ? await scanHotPosts(community, filter, started, list, redditPost)
        : await scanPublicReddit(community, filter, client, redditPost));
    return scans;
}

function errorCode(error, signal) {
    if (/^(REDDIT|ARCHIVE)_[A-Z0-9_]+$/.test(error?.code)) return error.code;
    if (['ECONFLICT', 'EACCES', 'ENOENT', 'EIO', 'ENOSPC', 'EROFS'].includes(error?.code)) return 'REDDIT_REFRESH_' + error.code;
    return signal?.aborted ? 'REDDIT_COLLECTION_CANCELLED' : 'REDDIT_COLLECTION_FAILED';
}

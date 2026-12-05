import {fetchPage, failure, sharpSearchClient} from './sharp-search.mjs';
import {isRedditGate, redditContent} from './reddit-content.mjs';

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

export function linksIn(text) {
    return text.match(/https?:\/\/[^\s<>"'()[\]]+/gi) ?? [];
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

export async function readExisting(vfs, path, maxBytes) {
    try {return await vfs.readFile(path, {maxBytes});}
    catch (error) {if (error?.code === 'ENOENT') return undefined; throw failure('REDDIT_ARCHIVE_READ_FAILED');}
}

export async function writeArchive(vfs, path, value) {
    try {await vfs.writeFile(path, value);}
    catch (error) {
        const code = ['EACCES', 'ENOENT', 'ENOSPC', 'EROFS', 'ECONFLICT'].includes(error?.code) ? '_' + error.code : '';
        throw failure('ARCHIVE_WRITE_FAILED' + code);
    }
}

export function header(value) {
    return String(value ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim().slice(0, 900);
}

export function archiveEmail(post, page, sender, account, date = new Date().toISOString(), extraHeaders = []) {
    const subject = header(page.title || post.url);
    return ['Subject: ' + subject, 'From: ' + header(sender), 'To: ' + header(account),
        'Date: ' + header(date), 'Message-ID: <' + post.id + '@' + post.site + '>', ...extraHeaders, '', post.url, '', page.text].join('\n');
}

async function savePost(post, client, vfs, signal) {
    const path = DIRECTORY + '/' + post.id + '.email';
    signal?.throwIfAborted();
    const existing = await readExisting(vfs, path, 512 * 1024);
    const headers = existing?.split(/\r?\n\r?\n/, 1)[0];
    if (headers && (headers.split(/\r?\n/).includes(REDDIT_FORMAT) || hasArchivedDiscussion(existing) ||
        !headers.includes('Message-ID: <' + post.id + '@reddit.com>'))) return false;
    const page = await fetchPage(client, post.url + '?sort=top');
    if (isRedditGate(page.text)) throw failure('REDDIT_POST_BLOCKED');
    if (redditPost(page.url, post.community)?.id !== post.id) throw failure('REDDIT_POST_ID_MISMATCH');
    const content = redditContent(page);
    if (!content) throw failure('REDDIT_POST_BODY_UNAVAILABLE');
    const subject = /^Subject: (.*)$/mi.exec(headers ?? '')?.[1] || content.title;
    const date = /^Date: (.*)$/mi.exec(headers ?? '')?.[1];
    signal?.throwIfAborted();
    await writeArchive(vfs, path, archiveEmail({...post, site: 'reddit.com'}, {...content, title: subject}, 'r/' + post.community, 'Reddit', date, [REDDIT_FORMAT]));
    return content.hasDiscussion ? 'with-discussion' : 'without-discussion';
}

function hasArchivedDiscussion(mail) {
    const discussion = /^## 热门讨论[ \t]*\r?\n\s*([\s\S]+)$/m.exec(mail)?.[1]?.trim();
    return Boolean(discussion && !discussion.startsWith('公开页面未提供可提取的评论。'));
}

function report(context, stage, result, started, metadata) {
    console.info('[RedditCollection]', JSON.stringify({operation: 'reddit.collect', operationId: context.operationId, stage,
        result, durationMs: Date.now() - started, ...metadata}));
}

export async function collectReddit(args, context, client = sharpSearchClient(context.signal)) {
    const {vfs, signal} = context, started = Date.now();
    if (!vfs?.writeFile || !vfs.readFile || !context.operationId) throw failure('REDDIT_WORKSPACE_REQUIRED');
    let stage = 'connect';
    try {
        await client.connect();
        stage = 'discover';
        const {posts, failedSource} = await discover(args, client);
        if (!posts.length && failedSource) throw failedSource;
        report(context, stage, 'success', started, {posts: posts.length});
        stage = 'archive';
        if (!await readExisting(vfs, DIRECTORY + '/.mail-source.json', 8192)) await writeArchive(vfs, DIRECTORY + '/.mail-source.json', SOURCE);
        const {written, withDiscussion} = await savePosts(posts, client, vfs, signal);
        if (failedSource) throw failedSource;
        const coverage = {written, skipped: posts.length - written, withDiscussion, withoutDiscussion: written - withDiscussion};
        report(context, stage, 'success', started, coverage);
        return {...coverage, collection: {version: 1, complete: true, processed: posts.length, batchCount: written}};
    } catch (error) {
        const code = /^(REDDIT|ARCHIVE)_[A-Z0-9_]+$/.test(error?.code) ? error.code
            : signal?.aborted ? 'REDDIT_COLLECTION_CANCELLED' : 'REDDIT_COLLECTION_FAILED';
        report(context, stage, 'failure', started, {code});
        throw failure(code);
    }
}

async function savePosts(posts, client, vfs, signal) {
    let written = 0, withDiscussion = 0;
    let failed;
    for (let index = 0; index < posts.length; index += 4) {
        signal?.throwIfAborted();
        const results = await Promise.allSettled(posts.slice(index, index + 4).map(post => savePost(post, client, vfs, signal)));
        const saved = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
        written += saved.length;
        withDiscussion += saved.filter(result => result === 'with-discussion').length;
        failed ??= results.find(result => result.status === 'rejected');
    }
    if (failed) throw failed.reason;
    return {written, withDiscussion};
}

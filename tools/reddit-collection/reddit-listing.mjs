import {requestScheduler, retryAt} from './server-queue.mjs';
import {failure} from './sharp-search.mjs';

const CONNECTION_TYPE = 'reddit-data-api';
const MAX_PAGES = 10;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const FILTER_KEYS = ['minAgeMinutes', 'maxAgeMinutes', 'minComments'];

export const redditConnection = {
    id: CONNECTION_TYPE, name: 'Reddit Data API',
    description: '使用获批的 Reddit 应用读取公开帖子列表及评论计数。',
    fields: [
        {name: 'clientId', label: 'Reddit Client ID', required: true},
        {name: 'clientSecret', label: 'Reddit Client Secret', secret: true, required: true},
        {name: 'username', label: 'Reddit 联系用户名', required: true},
    ],
};

export function redditFilter(args) {
    if (!FILTER_KEYS.some(key => args[key] !== undefined)) return;
    const {minAgeMinutes, maxAgeMinutes, minComments} = args;
    if (!['latest', 'hot'].includes(args.mode) || !Number.isSafeInteger(minAgeMinutes) || minAgeMinutes < 0
        || !Number.isSafeInteger(maxAgeMinutes) || maxAgeMinutes <= minAgeMinutes || maxAgeMinutes > 10080
        || !Number.isSafeInteger(minComments) || minComments < 1 || minComments > 1_000_000)
        throw failure('REDDIT_FILTER_INVALID');
    return {minAgeMinutes, maxAgeMinutes, minComments};
}

export async function scanPublicReddit(community, filter, client, parsePost) {
    if (client.hotFilter === false) throw failure('REDDIT_HOT_FILTER_UNAVAILABLE');
    const text = await client.call('reddit_filter', {community, ...filter});
    let result;
    try {result = JSON.parse(text);}
    catch {throw failure('REDDIT_PAGE_FILTER_INVALID_REPLY');}
    if (!Array.isArray(result?.posts) || result.posts.length > 800
        || !Number.isSafeInteger(result.scanned) || result.scanned < result.posts.length
        || !Number.isSafeInteger(result.pages) || result.pages < 1 || result.pages > 8
        || typeof result.coveredWindow !== 'boolean') throw failure('REDDIT_PAGE_FILTER_INVALID_REPLY');
    const posts = result.posts.map(row => {
        const post = typeof row?.url === 'string' && parsePost(row.url, community);
        if (!post || post.id !== row.id || !Number.isSafeInteger(row.createdAt) || row.createdAt <= 0
            || !Number.isSafeInteger(row.comments) || row.comments < filter.minComments)
            throw failure('REDDIT_PAGE_FILTER_INVALID_REPLY');
        return {...post, createdAt: row.createdAt};
    });
    const reason = /^REDDIT_PAGE_[A-Z0-9_]+$/.test(result.incompleteReason ?? '') ? result.incompleteReason : undefined;
    return {posts, scanned: result.scanned, pages: result.pages, coveredWindow: result.coveredWindow, reason};
}

export async function redditDataListing(connections, connection, signal, transport = fetch, context) {
    const schedule = requestScheduler(context);
    if (!connections) throw failure('REDDIT_DATA_CONNECTION_REQUIRED');
    const {clientId, clientSecret, username} = await connections.resolve(connection, CONNECTION_TYPE)
        .catch(() => {throw failure('REDDIT_DATA_CONNECTION_UNAVAILABLE');});
    if (!clientId || !clientSecret || !/^[A-Za-z0-9_-]{3,20}$/u.test(username ?? ''))
        throw failure('REDDIT_DATA_CREDENTIALS_INVALID');
    const userAgent = 'linux:nest-agentos.reddit-collection:0.1.10 (by /u/' + username + ')';
    const token = await redditJson(schedule, transport, 'https://www.reddit.com/api/v1/access_token', signal, 'AUTH', {
        method: 'POST', headers: {'user-agent': userAgent,
            authorization: 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64')},
        body: new URLSearchParams({grant_type: 'client_credentials'}),
    });
    if (typeof token?.access_token !== 'string' || !/^[\x21-\x7e]+$/u.test(token.access_token))
        throw failure('REDDIT_DATA_AUTH_RESPONSE_INVALID');
    return (community, after) => {
        const url = new URL('/r/' + encodeURIComponent(community) + '/hot', 'https://oauth.reddit.com');
        url.searchParams.set('limit', '100');
        if (after) url.searchParams.set('after', after);
        return redditJson(schedule, transport, url, signal, 'LISTING',
            {headers: {'user-agent': userAgent, authorization: 'Bearer ' + token.access_token}});
    };
}

async function redditJson(schedule, transport, url, signal, stage, options) {
    const request = () => requestJson(transport, url, signal, stage, options);
    return transport === fetch ? schedule(url, signal, request) : request();
}

async function requestJson(transport, url, signal, stage, options) {
    const timeout = AbortSignal.timeout(15000), requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
        response = await transport(url, {...options, signal: requestSignal, redirect: 'error'});
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw Object.assign(failure('REDDIT_DATA_' + stage + '_HTTP_' + response.status),
                {retryAt: retryAt(response.headers.get('retry-after'))});
        }
        return await readJson(response, stage);
    } catch (error) {
        signal?.throwIfAborted();
        if (error?.code?.startsWith('REDDIT_DATA_')) throw error;
        throw failure('REDDIT_DATA_' + stage + (timeout.aborted ? '_TIMEOUT' : '_NETWORK'));
    }
}

async function readJson(response, stage) {
    const reader = response.body?.getReader(), chunks = [];
    let bytes = 0;
    if (!reader) throw failure('REDDIT_DATA_' + stage + '_RESPONSE_INVALID');
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_RESPONSE_BYTES) throw failure('REDDIT_DATA_' + stage + '_RESPONSE_TOO_LARGE');
            chunks.push(value);
        }
        const text = Buffer.concat(chunks, bytes).toString('utf8');
        try {return JSON.parse(text);}
        catch {throw failure('REDDIT_DATA_' + stage + '_RESPONSE_INVALID');}
    } finally {await reader.cancel().catch(() => {});}
}

export async function scanHotPosts(community, filter, now, list, parsePost) {
    const newest = now - filter.minAgeMinutes * 60_000, oldest = now - filter.maxAgeMinutes * 60_000;
    let after, scanned = 0;
    const posts = [], seen = new Set();
    for (let pages = 1; pages <= MAX_PAGES; pages++) {
        const {rows, next} = listingPage(await list(community, after));
        for (const row of rows) {
            const createdAt = postTime(row);
            if (createdAt > newest || createdAt <= oldest) continue;
            if (!Number.isSafeInteger(row.num_comments) || row.num_comments < 0) throw failure('REDDIT_DATA_LISTING_METADATA_INVALID');
            if (row.num_comments < filter.minComments) continue;
            const post = typeof row.permalink === 'string' && parsePost(row.permalink, community);
            if (!post || typeof row.id !== 'string' || post.id !== row.id.toLowerCase()) throw failure('REDDIT_DATA_LISTING_METADATA_INVALID');
            posts.push({...post, createdAt});
        }
        scanned += rows.length;
        if (!next) return {posts, scanned, pages, coveredWindow: true};
        if (seen.has(next)) throw failure('REDDIT_DATA_LISTING_CURSOR_REPEATED');
        seen.add(next);
        after = next;
    }
    return {posts, scanned, pages: MAX_PAGES, coveredWindow: false};
}

function listingPage(result) {
    const {children, after} = result?.data ?? {};
    if (!Array.isArray(children) || children.length > 100 || after !== null && (typeof after !== 'string' || !/^t3_[a-z0-9]{1,32}$/i.test(after)))
        throw failure('REDDIT_DATA_LISTING_RESPONSE_INVALID');
    if (children.some(child => child?.kind !== 't3' || !child.data)) throw failure('REDDIT_DATA_LISTING_RESPONSE_INVALID');
    return {rows: children.map(child => child.data), next: after};
}

function postTime(row) {
    if (typeof row.created_utc !== 'number' || !Number.isFinite(row.created_utc) || row.created_utc <= 0)
        throw failure('REDDIT_DATA_LISTING_METADATA_INVALID');
    return row.created_utc * 1000;
}

import assert from 'node:assert/strict';
import test from 'node:test';
import {collectReddit, redditPost} from './archive.mjs';
import {redditDataListing, scanHotPosts} from './reddit-listing.mjs';

const filter = {mode: 'latest', sources: ['LocalLLaMA'], connection: 'fixture', limit: 4,
    minAgeMinutes: 120, maxAgeMinutes: 240, minComments: 21};
const fixed = Date.UTC(2026, 11, 5, 12);

function row(now, id, age, count, stickied = false) {
    return {kind: 't3', data: {id, created_utc: (now - age * 60_000) / 1000,
        num_comments: count, stickied, permalink: '/r/LocalLLaMA/comments/' + id + '/fixture/'}};
}
const page = (children, after = null) => ({data: {children, after}});

test('filters across listing pages before fetching body, preserves post date and skips mismatched identities and suppressed posts', async () => {
    const now = Date.now(), files = new Map([['reddit/already.email', 'Existing archive']]), listingCalls = [], visited = [];
    const list = async (community, after) => {
        assert.equal(community, 'localllama'); listingCalls.push(after);
        return after === undefined
            ? page([row(now, 'sticky', 500, 100, true), row(now, 'young', 80, 100), row(now, 'second', 124, 21)], 't3_second')
            : page([row(now, 'below', 140, 20), row(now, 'already', 180, 90), row(now, 'suppressed', 200, 25),
                row(now, 'first', 220, 35), row(now, 'old', 245, 100)]);
    };
    const vfs = {async stat(path) {return files.has(path) ? 'file' : null;},
        async isFileSuppressed(path) {return path === 'reddit/suppressed.email';},
        async readFile(path) {if (files.has(path)) return files.get(path); throw Object.assign(new Error(), {code: 'ENOENT'});},
        async writeFile(path, content) {files.set(path, content);}};
    const client = {async connect() {}, async call(tool, {url}) {
        assert.equal(tool, 'fetch'); visited.push(redditPost(url).id);
        return '# Sample post\n' + url + '\n\nBody';
    }};
    const result = await collectReddit(filter, {operationId: 'filtered', vfs}, client, async () => list);
    assert.deepEqual(listingCalls, [undefined, 't3_second']);
    assert.deepEqual(visited, ['second', 'first']);
    assert.equal(result.written, 2);
    assert.deepEqual(result.listing, {scanned: 8, matched: 4, pages: 2, coveredWindow: true, archiveLimitReached: false});
    assert.match(files.get('reddit/first.email'), new RegExp('Date: ' + new Date(now - 220 * 60_000).toISOString()));
    assert.equal(files.get('reddit/already.email'), 'Existing archive');
});

test('uses inclusive minimum and exclusive maximum age and starts a new scan at the listing head', async () => {
    const result = await scanHotPosts('localllama', filter, fixed, async (_community, after) => {
        assert.equal(after, undefined);
        return page([row(fixed, 'young', 119, 21), row(fixed, 'inside', 120, 21),
            row(fixed, 'low', 121, 20), row(fixed, 'outside', 240, 21)]);
    }, redditPost);
    assert.deepEqual(result.posts.map(post => post.id), ['inside']);
    assert.equal(result.coveredWindow, true);
});

test('stops an exhausted listing scan at ten pages and reports incomplete window coverage', async () => {
    let calls = 0;
    const result = await scanHotPosts('localllama', filter, fixed, async () =>
        page([row(fixed, 'p' + ++calls, 60, 21)], 't3_p' + calls), redditPost);
    assert.equal(calls, 10);
    assert.equal(result.coveredWindow, false);
});

test('uses private app credentials only on the two fixed Reddit API origins', async () => {
    const visits = [], clientSecret = crypto.randomUUID(), token = crypto.randomUUID();
    const connections = {async resolve(id, type) {
        assert.deepEqual([id, type], ['fixture', 'reddit-data-api']);
        return {clientId: 'fixture-id', clientSecret, username: 'fixture_user'};
    }};
    const transport = async (url, options) => {
        visits.push(new URL(url));
        assert.equal(options.redirect, 'error');
        assert.match(options.headers['user-agent'], /by \/u\/fixture_user/);
        if (visits.length === 1) {
            assert.equal(options.headers.authorization, 'Basic ' + Buffer.from('fixture-id:' + clientSecret).toString('base64'));
            assert.equal(String(options.body), 'grant_type=client_credentials');
            return Response.json({access_token: token});
        }
        assert.equal(options.headers.authorization, 'Bearer ' + token);
        return Response.json(page([]));
    };
    const list = await redditDataListing(connections, 'fixture', undefined, transport);
    await list('localllama', 't3_p1');
    assert.deepEqual(visits.map(url => url.href), [
        'https://www.reddit.com/api/v1/access_token',
        'https://oauth.reddit.com/r/localllama/hot?limit=100&after=t3_p1',
    ]);
});

test('uses public page filtering without an API connection and validates filter mode first', async () => {
    const vfs = {readFile() {}, writeFile() {}}, operationId = 'invalid';
    const unexpected = () => assert.fail('Unexpected network access');
    const calls = [];
    const client = {async connect() {}, async call(name, input) {
        calls.push([name, input]);
        return JSON.stringify({posts: [], pages: 3, scanned: 12, coveredWindow: false,
            incompleteReason: 'REDDIT_PAGE_WINDOW_INCOMPLETE'});
    }};
    const result = await collectReddit({...filter, connection: undefined}, {operationId, vfs}, client, unexpected);
    assert.equal(result.written, 0);
    assert.equal(result.listing.coveredWindow, false);
    assert.equal(calls[0][0], 'reddit_filter');
    assert.equal(calls[0][1].minComments, filter.minComments);
    await assert.rejects(collectReddit({...filter, mode: 'links'}, {operationId, vfs},
        {connect: unexpected}, unexpected), {code: 'REDDIT_FILTER_INVALID'});
});

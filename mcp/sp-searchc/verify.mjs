import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {availableParallelism, loadavg} from 'node:os';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {discussionLines, redditContent} from '../../tools/reddit-collection/reddit-content.mjs';
import {replyLink} from '../../tools/reddit-collection/reddit-replies.mjs';
import {fetchPage, sharpSearchClient} from '../../tools/reddit-collection/sharp-search.mjs';

const returnedUrl = 'https://example.com/';
const rfcUrl = 'https://www.rfc-editor.org/rfc/rfc9111.txt';
const tableUrl = 'https://www.iana.org/domains/root/db';
const redditUrl = 'https://www.reddit.com/r/LocalLLaMA/comments/1uc3wg9/local_llm_inference_optimization_the_complete/?sort=top';
const replyId = '19txm5vroccp0';
const replyPost = {community: 'devops', id: '1yhu6us'};
const replyUrl = `https://www.reddit.com/r/devops/comments/1yhu6us/comment/${replyId}/`;
const legacyReplyUrl = `https://www.reddit.com/r/devops/comments/1yhu6us/what_separates_a_junior_engineer_that_uses_al/${replyId}/`;
const {values, positionals} = parseArgs({options: {
    live: {type: 'boolean'}, web: {type: 'boolean'}, reddit: {type: 'boolean'}, endpoint: {type: 'string'},
}, allowPositionals: true});
const liveWeb = values.live || values.web;
const liveReddit = values.live || values.reddit;
const binary = positionals[0] ??
    fileURLToPath(new URL('target/release/sp-searchc', import.meta.url));
assert.ok(positionals.length <= 1 && (!values.endpoint || !positionals.length), 'Pass a binary or --endpoint');

function fixture() {
    const server = createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/search' || url.searchParams.get('format') !== 'json') {
            response.writeHead(400).end();
            return;
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({results: [
            {url: returnedUrl, title: 'Example Domain', content: 'Fixture result'},
            {url: rfcUrl, title: 'RFC 9111', content: 'Second result'}
        ]}));
    });
    server.listen(0, '127.0.0.1');
    return server;
}

async function endpoint(child) {
    const lines = createInterface({input: child.stdout});
    return new Promise((resolve, reject) => {
        lines.on('line', line => {
            const address = /address=(127\.0\.0\.1:\d+)/.exec(line)?.[1];
            if (address) resolve(`http://${address}/mcp`);
            else process.stderr.write(line + '\n');
        });
        lines.once('close', () => reject(new Error('SP_SEARCHC_START_FAILED')));
        child.once('error', reject);
    });
}

async function verify(client, counts) {
    await client.connect();
    const result = await client.call('search', {query: 'fixture query', limit: 1});
    assert.ok(result.includes(returnedUrl));
    assert.ok(!result.includes(rfcUrl));
    await assert.rejects(client.call('fetch', {url: 'http://127.0.0.1'}), {code: 'REDDIT_FETCH_FAILED'});
    assert.ok(counts.methods.includes('notifications/initialized'));
}

async function listTools(exchange) {
    const response = await exchange(process.env.NESTOS_SP_SEARCH_MCP_URL, {
        method: 'POST',
        headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-11-25'},
        body: JSON.stringify({jsonrpc: '2.0', id: 'tool-discovery', method: 'tools/list'})
    });
    assert.equal(response.status, 200);
    const {result} = await response.json();
    assert.deepEqual(result.tools.map(tool => tool.name).sort(), ['fetch', 'reddit_filter', 'search']);
}

async function verifyLive(client, counts) {
    const short = await fetchPage(client, returnedUrl);
    assert.equal(short.title, 'Example Domain');
    const before = counts.methods.length;
    const rfc = await fetchPage({call: client.call}, rfcUrl);
    assert.match(rfc.text, /HTTP Caching/i);
    assert.ok(counts.methods.length - before > 1);
    return {rfcCharacters: [...rfc.text].length,
        rfcFetchCalls: counts.methods.length - before, httpRequests: counts.methods.length};
}

async function verifyLargeTable(client, counts) {
    const before = counts.methods.length;
    const page = await fetchPage(client, tableUrl);
    const rows = page.text.split('\n').filter(line => line.startsWith('|'));
    assert.ok(rows.length > 1_000, 'IANA table has too few rows');
    for (const domain of ['aaa', 'zw']) {
        const target = new RegExp(`/domains/root/db/${domain}(?:\\.html)?(?=[)"'\\s])`);
        assert.ok(rows.some(row => row.includes(`.${domain}`) && target.test(row)),
            `IANA table is missing .${domain} or its registry link`);
    }
    const fetchCalls = counts.methods.length - before;
    assert.ok(fetchCalls < Math.ceil([...page.text].length / 40_000), 'Large page capability did not reduce fetch calls');
    return {rows: rows.length, bytes: Buffer.byteLength(page.text), fetchCalls};
}

async function verifyReddit(client) {
    const checks = [
        ['reddit-listing', async () => {
            const page = await fetchPage(client, 'https://www.reddit.com/r/rust/new/');
            const posts = new Set(page.text.match(/\/r\/rust\/comments\/[a-z0-9]+\//gi));
            assert.ok(posts.size > 0);
            return {posts: posts.size};
        }],
        ['reddit-filter', async () => {
            const filter = {community: 'rust', minAgeMinutes: 0, maxAgeMinutes: 120, minComments: 1};
            const result = JSON.parse(await client.call('reddit_filter', filter));
            const {pages, scanned, posts, coveredWindow} = result;
            assert.ok(pages > 0 && pages <= 8 && scanned > 0 && Array.isArray(posts));
            assert.equal(coveredWindow, true);
            return {pages, scanned, posts: posts.length};
        }],
        ['reddit-post', async () => verifyRedditPost(await fetchPage(client, redditUrl))],
        ['reddit-comment', async () => verifyRedditComment(await fetchPage(client, replyUrl))],
        ['reddit-legacy-comment', async () => verifyRedditComment(await fetchPage(client, legacyReplyUrl))],
    ];
    let passed = true;
    for (const [name, check] of checks) {
        passed = await reportCheck(name, check) && passed;
    }
    return passed;
}

function verifyRedditComment(page) {
    assert.equal(replyLink(page.url, replyPost)?.id, replyId);
    const content = redditContent(page);
    assert.equal(content?.hasDiscussion, true);
    const discussion = discussionLines(page.text.split('\n'));
    assert.ok(discussion.some(line => {
        const match = /^\s*\[([^\]]+)\]\(([^\s)]+)\)\s*$/.exec(line);
        return match && !/\bmore (?:replies|comments)\b/i.test(match[1]) && replyLink(match[2], replyPost)?.id === replyId;
    }), 'Target comment missing');
    return {archiveCharacters: [...content.text].length};
}

function verifyRedditPost(page) {
    assert.ok(new URL(page.url).pathname.includes('/comments/1uc3wg9/'));
    const content = redditContent(page);
    assert.ok(content?.title?.toLowerCase().includes('inference optimization'));
    assert.equal(content.hasDiscussion, true);
    return {archiveCharacters: [...content.text].length};
}

async function reportCheck(name, check) {
    const started = performance.now();
    let result;
    try {result = {result: 'success', ...await check()};}
    catch (error) {result = {result: 'failure', code: error.code ?? error.name};}
    console.log(JSON.stringify({case: name, ...result, elapsedMs: Math.round(performance.now() - started)}));
    return result.result === 'success';
}

function measuredClient() {
    const counts = {methods: []};
    const exchange = (url, request) => {
        counts.methods.push(JSON.parse(request.body).method);
        return fetch(url, request);
    };
    return {counts, exchange, client: sharpSearchClient(undefined, exchange)};
}

async function runLiveChecks(client, counts) {
    const publicPassed = !liveWeb || await reportCheck('public-pages', () => verifyLive(client, counts));
    const tablePassed = !liveWeb || await reportCheck('large-table', () => verifyLargeTable(client, counts));
    const redditPassed = !liveReddit || await verifyReddit(client);
    assert.ok(publicPassed && tablePassed && redditPassed, 'Live verification failed');
}

async function checkFixture(client, counts, exchange, start) {
    await verify(client, counts);
    await listTools(exchange);
    console.log(JSON.stringify({case: 'cold-mcp', elapsedMs: Math.round(performance.now() - start),
        httpRequests: counts.methods.length, rpcRequests: counts.methods.filter(x => x !== 'notifications/initialized').length}));
    const warm = performance.now();
    await client.call('search', {query: 'fixture query', limit: 2});
    console.log(JSON.stringify({case: 'warm-search', elapsedMs: Math.round(performance.now() - warm), rpcRequests: 1, httpRequests: 1}));
}

async function verifyBinary() {
    const server = fixture();
    await once(server, 'listening');
    const start = performance.now();
    const env = {...process.env, NO_COLOR: '1', SP_SEARCHC_BIND: '127.0.0.1:0',
        SP_SEARCHC_SEARXNG_URL: `http://127.0.0.1:${server.address().port}`};
    delete env.SP_SEARCHC_LOCAL_SEARXNG_DIR;
    const child = spawn(binary, [], {env, stdio: ['ignore', 'pipe', 'inherit']});
    try {
        process.env.NESTOS_SP_SEARCH_MCP_URL = await endpoint(child);
        console.log(JSON.stringify({case: 'environment', fixtureRows: 2,
            loadAverage: loadavg(), cpus: availableParallelism(), node: process.version}));
        const {client, counts, exchange} = measuredClient();
        await checkFixture(client, counts, exchange, start);
        await runLiveChecks(client, counts);
    } finally {
        child.kill('SIGTERM');
        server.close();
    }
}

if (values.endpoint) {
    assert.ok(liveWeb || liveReddit, 'Pass --web, --reddit or --live with --endpoint');
    process.env.NESTOS_SP_SEARCH_MCP_URL = values.endpoint;
    const {client, counts} = measuredClient();
    await client.connect();
    await runLiveChecks(client, counts);
} else await verifyBinary();

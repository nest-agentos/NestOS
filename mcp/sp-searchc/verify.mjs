import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {availableParallelism, loadavg} from 'node:os';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {fetchPage, sharpSearchClient} from '../../tools/reddit-collection/sharp-search.mjs';

const returnedUrl = 'https://example.com/';
const rfcUrl = 'https://www.rfc-editor.org/rfc/rfc9111.txt';
const redditUrl = 'https://www.reddit.com/r/rust/comments/1iu3l0a/?sort=top';
const args = process.argv.slice(2);
const live = args.includes('--live');
const liveReddit = live || args.includes('--reddit');
const binary = args.find(arg => !arg.startsWith('--')) ??
    fileURLToPath(new URL('target/release/sp-searchc', import.meta.url));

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
    const rfc = await fetchPage(client, rfcUrl);
    assert.match(rfc.text, /HTTP Caching/i);
    assert.ok(counts.methods.length - before > 1);
    console.log(JSON.stringify({case: 'public-pages', rfcCharacters: [...rfc.text].length,
        rfcFetchCalls: counts.methods.length - before, httpRequests: counts.methods.length}));
}

async function verifyReddit(client) {
    const start = performance.now();
    const posts = await fetchPage(client, 'https://www.reddit.com/r/rust/new/');
    assert.match(posts.text, /\/r\/rust\/comments\//i);
    const filtered = JSON.parse(await client.call('reddit_filter', {community: 'rust', minAgeMinutes: 0, maxAgeMinutes: 120, minComments: 1}));
    assert.ok(filtered.pages > 0 && filtered.scanned > 0 && Array.isArray(filtered.posts));
    const post = await fetchPage(client, redditUrl);
    assert.match(post.title ?? '', /Rust 1\.85/i);
    assert.match(post.text, /## Comments Section/);
    console.log(JSON.stringify({case: 'reddit-live', result: 'success', pages: filtered.pages, scanned: filtered.scanned,
        elapsedMs: Math.round(performance.now() - start)}));
}

const server = fixture();
await once(server, 'listening');
const start = performance.now();
const child = spawn(binary, [], {env: {...process.env, NO_COLOR: '1',
    SP_SEARCHC_BIND: '127.0.0.1:0',
    SP_SEARCHC_SEARXNG_URL: `http://127.0.0.1:${server.address().port}`},
stdio: ['ignore', 'pipe', 'inherit']});
try {
    process.env.NESTOS_SP_SEARCH_MCP_URL = await endpoint(child);
    console.log(JSON.stringify({case: 'environment', fixtureRows: 2,
        loadAverage: loadavg(), cpus: availableParallelism(), node: process.version}));
    const counts = {methods: []};
    const exchange = (url, request) => {
        counts.methods.push(JSON.parse(request.body).method);
        return fetch(url, request);
    };
    const client = sharpSearchClient(undefined, exchange);
    await verify(client, counts);
    await listTools(exchange);
    console.log(JSON.stringify({case: 'cold-mcp', elapsedMs: Math.round(performance.now() - start),
        httpRequests: counts.methods.length, rpcRequests: counts.methods.filter(x => x !== 'notifications/initialized').length}));
    const warm = performance.now();
    await client.call('search', {query: 'fixture query', limit: 2});
    console.log(JSON.stringify({case: 'warm-search', elapsedMs: Math.round(performance.now() - warm), rpcRequests: 1, httpRequests: 1}));
    if (live) await verifyLive(client, counts);
    if (liveReddit) await verifyReddit(client);
} finally {
    child.kill('SIGTERM');
    server.close();
}

import {requestScheduler, retryAt} from './server-queue.mjs';
import {randomUUID} from 'node:crypto';

const PROTOCOL = '2025-11-25';
const FETCH_BYTE_LIMIT = 480 * 1024;
const FETCH_LARGE_PAGE_CHARS = 120_000;
// A 480 KiB ASCII document can span 13 replies of 40,000 characters each.
const FETCH_PAGE_LIMIT = 13;
export const failure = code => Object.assign(new Error(code), {code});

export function sharpSearchClient(signal, transport = fetch, progress, context) {
    const schedule = requestScheduler(context);
    const endpoint = process.env.NESTOS_SP_SEARCH_MCP_URL || 'http://127.0.0.1:18881/mcp';
    const request = (method, params, notification = false) => exchange(transport, endpoint, signal, method, params, notification);
    let maxFetchCharacters, hotFilter = false;
    return {
        get hotFilter() {return hotFilter;},
        get maxFetchCharacters() {return maxFetchCharacters;},
        async connect() {
            const result = await request('initialize', {protocolVersion: PROTOCOL, capabilities: {}, clientInfo: {name: 'nestos-reddit-collection', version: '1'}});
            if (result?.protocolVersion !== PROTOCOL || !result.capabilities?.tools) throw failure('REDDIT_MCP_PROTOCOL_INVALID');
            hotFilter = result.capabilities.experimental?.['sp-searchc.fetch']?.hotFilter === true;
            const advertised = result.capabilities.experimental?.['sp-searchc.fetch']?.maxCharacters;
            maxFetchCharacters = Number.isSafeInteger(advertised) && advertised > 40_000 ? Math.min(advertised, FETCH_LARGE_PAGE_CHARS) : undefined;
            await request('notifications/initialized', undefined, true);
        },
        call(name, args) {
            const url = args.url ?? (name === 'reddit_filter' ? 'https://www.reddit.com' : undefined);
            const invoke = () => this.invoke(name, args);
            return url && transport === fetch ? schedule(url, signal, invoke, (time, blocked) => progress?.(time, blocked, url.includes('/comment/'))) : invoke();
        },
        async invoke(name, args) {
            const result = await request('tools/call', {name, arguments: args});
            if (result?.isError) throw toolFailure(name, result.content);
            if (result?.content?.length !== 1 || result.content[0]?.type !== 'text' || typeof result.content[0].text !== 'string')
                throw failure('REDDIT_MCP_RESPONSE_INVALID');
            return result.content[0].text;
        }
    };
}

async function exchange(transport, endpoint, signal, method, params, notification) {
    const id = notification ? undefined : randomUUID();
    const deadline = AbortSignal.timeout(35000);
    let response;
    try {
        response = await transport(endpoint, {method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL},
            body: JSON.stringify({jsonrpc: '2.0', id, method, params})});
    } catch (error) {
        signal?.throwIfAborted();
        throw failure(deadline.aborted || error?.name === 'TimeoutError' ? 'REDDIT_MCP_TIMEOUT' : 'REDDIT_MCP_UNREACHABLE');
    }
    if (!response.ok) throw Object.assign(failure('REDDIT_MCP_HTTP_' + response.status), {retryAt: retryAt(response.headers.get('retry-after'))});
    if (notification) {await response.body?.cancel(); return;}
    const payload = await response.json().catch(() => {throw failure('REDDIT_MCP_RESPONSE_INVALID');});
    if (payload?.jsonrpc !== '2.0' || payload.id !== id || payload.error) throw failure('REDDIT_MCP_REQUEST_FAILED');
    return payload.result;
}

function toolFailure(name, content) {
    const message = content?.[0]?.text ?? '';
    if (name === 'reddit_filter') {
        const code = /^(REDDIT_(?:PAGE|FILTER)_[A-Z0-9_]+)\b/.exec(message)?.[1];
        return failure(code ?? 'REDDIT_PAGE_FILTER_FAILED');
    }
    const status = /\bHTTP (401|403|404|429)\b/i.exec(message)?.[1];
    const reddit = /^(REDDIT_(?:POST_BLOCKED|LISTING_EMPTY|POST_BODY_UNAVAILABLE|REPLY_BRANCH_UNAVAILABLE))\b/.exec(message)?.[1];
    if (name === 'fetch' && reddit) return failure(reddit);
    return failure(status ? 'REDDIT_UPSTREAM_HTTP_' + status : name === 'fetch' ? 'REDDIT_FETCH_FAILED' : 'REDDIT_SEARCH_FAILED');
}

function splitPage(text) {
    const continuation = /\n\[Characters (\d+)-(\d+) of \d+\. Use offset=(\d+) to continue\]\s*$/.exec(text);
    if (!continuation) return {text};
    const next = Number(continuation[3]);
    const start = Number(continuation[1]);
    if (!Number.isSafeInteger(next) || next !== Number(continuation[2]) || next <= start) throw failure('REDDIT_MCP_PAGE_INVALID');
    const part = text.slice(0, continuation.index);
    return {text: removeLegacySeparator(part, start, next), start, next};
}

function removeLegacySeparator(part, start, end) {
    if (!part.endsWith('\n')) return part;
    const header = start === 0 ? PAGE_HEADER.exec(part)?.[0] ?? '' : '';
    const length = Array.from(part.slice(header.length)).length;
    return length === end - start + 1 ? part.slice(0, -1) : part;
}

const PAGE_HEADER = /^(?:# ([^\n]*)\n)?(https?:\/\/[^\n]+)\n\n/i;

export async function fetchPage(client, url) {
    const args = client.maxFetchCharacters ? {url, maxCharacters: client.maxFetchCharacters} : {url};
    let text = '', offset = 0;
    for (let part = 0; part < FETCH_PAGE_LIMIT; part++) {
        const page = splitPage(await client.call('fetch', offset ? {...args, offset} : args));
        text += page.text;
        if (Buffer.byteLength(text) > FETCH_BYTE_LIMIT) throw failure('REDDIT_POST_TOO_LARGE');
        if (page.next === undefined) return extractPage(text);
        if (page.start !== offset) throw failure('REDDIT_MCP_PAGE_INVALID');
        offset = page.next;
    }
    throw failure('REDDIT_POST_TOO_LARGE');
}

function extractPage(text) {
    const head = PAGE_HEADER.exec(text);
    if (!head || !text.slice(head[0].length).trim()) throw failure('REDDIT_MCP_PAGE_INVALID');
    let url;
    try {url = new URL(head[2]);} catch {throw failure('REDDIT_MCP_PAGE_INVALID');}
    if (!['http:', 'https:'].includes(url.protocol)) throw failure('REDDIT_SOURCE_REDIRECTED');
    return {title: head[1]?.trim(), text: text.slice(head[0].length), url: url.href};
}

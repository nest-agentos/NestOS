import {createHash, randomUUID} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {availableParallelism, loadavg} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parse} from 'yaml';
import {collectReddit} from '../../tools/reddit-collection/archive.mjs';
import {failure, sharpSearchClient} from '../../tools/reddit-collection/sharp-search.mjs';
import {collectWeb} from '../../tools/reddit-collection/web-archive.mjs';

const articles = [
    ['iana-example', 'https://www.iana.org/help/example-domains', /example domains/i, true],
    ['iana-table', 'https://www.iana.org/domains/root/db', null, false],
    ['rfc-text', 'https://www.rfc-editor.org/rfc/rfc9111.txt', /HTTP Caching/, true],
    ['rfc-html', 'https://www.rfc-editor.org/rfc/rfc9111.html', /HTTP Caching/, false],
    ['python-types', 'https://docs.python.org/3/library/stdtypes.html', /built-in types/i, false],
];
const queries = ['RFC 9111 HTTP Caching', 'Rust 所有权与借用', 'Tokio runtime documentation'];
const filterFields = ['minAgeMinutes', 'maxAgeMinutes', 'minComments'];
const toolNames = ['fetch', 'reddit_filter', 'search'];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const codeOf = error => /^[A-Z][A-Z0-9_]+$/.test(error?.code) ? error.code : 'ACCEPT_CHECK_FAILED';

function clientFor(endpoint) {
    const metrics = {httpRequests: 0, rpcRequests: 0, toolCalls: 0};
    const info = {};
    const exchange = async (request) => {
        const {id, method} = JSON.parse(request.body);
        metrics.httpRequests++;
        if (id !== undefined) metrics.rpcRequests++;
        if (method === 'tools/call') metrics.toolCalls++;
        const response = await fetch(endpoint, request);
        if (method === 'initialize' && response.ok) {
            const {result} = await response.clone().json();
            info.name = result?.serverInfo?.name;
            info.version = result?.serverInfo?.version;
            info.protocol = result?.protocolVersion;
        }
        return response;
    };
    return {client: sharpSearchClient(undefined, (_url, request) => exchange(request)), metrics, info, exchange};
}

function memoryWorkspace() {
    const files = new Map();
    return {
        files,
        vfs: {
            async readFile(path) {
                if (!files.has(path)) throw Object.assign(new Error('Missing fixture file'), {code: 'ENOENT'});
                return files.get(path);
            },
            async writeFile(path, value) {files.set(path, value);},
        },
    };
}

async function check(operationId, name, side, endpoint, action) {
    const started = performance.now();
    const session = clientFor(endpoint);
    let result;
    try {result = {status: 'passed', ...await action(session)};}
    catch (error) {result = {status: 'failed', code: codeOf(error)};}
    const item = {operationId, name, side, ...result, ...session.metrics,
        server: session.info, elapsedMs: Math.round(performance.now() - started)};
    console.log(JSON.stringify(item));
    return item;
}

async function discover({client, exchange, info}) {
    await client.connect();
    const response = await exchange({
        method: 'POST',
        headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': info.protocol},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}),
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
    });
    if (!response.ok) throw failure('ACCEPT_MCP_DISCOVERY_HTTP');
    const tools = (await response.json()).result?.tools;
    if (!Array.isArray(tools) || !info.name || !info.version) throw failure('ACCEPT_MCP_DISCOVERY_INVALID');
    const contract = tools.map(({name, inputSchema}) => ({
        name, required: [...inputSchema?.required ?? []].sort(),
        properties: Object.keys(inputSchema?.properties ?? {}).sort(),
    })).sort((a, b) => a.name.localeCompare(b.name));
    if (toolNames.some(name => !contract.some(tool => tool.name === name))) throw failure('ACCEPT_MCP_TOOLS_MISSING');
    return {contract};
}

function acceptsContract(baseline, candidate) {
    if (!baseline || !candidate) return false;
    return baseline.every(tool => {
        const current = candidate.find(other => other.name === tool.name);
        return current && current.required.every(key => tool.required.includes(key))
            && tool.properties.every(key => current.properties.includes(key));
    });
}

async function searchSample({client}, query) {
    await client.connect();
    const text = await client.call('search', {query, limit: 3});
    return {results: searchResultCount(text)};
}

export function searchResultCount(text) {
    // Both the numbered and legacy result formats put each result URL on its own line.
    const links = text.split(/\r?\n/).map(line => line.trim()).filter(line => /^https?:\/\/[^\s<>]+$/i.test(line));
    return new Set(links).size;
}

function emailEntries(files) {
    return [...files].filter(([path]) => path.endsWith('.email'));
}

function emailBody(email) {
    const boundary = email.indexOf('\n\n');
    const id = /^Message-ID: (.+)$/m.exec(email.slice(0, boundary))?.[1];
    const content = email.slice(boundary + 2);
    if (boundary < 0 || !id || !content.trim()) throw failure('ACCEPT_INVALID_EMAIL');
    return {id, content};
}

function domains(content) {
    const rows = content.split('\n').filter(row => row.startsWith('|'));
    return [...new Set(rows.flatMap(row => [...row.matchAll(/\/domains\/root\/db\/([\w-]+)(?:\.html)?(?=[)>"'\s])/g)]
        .map(match => match[1])))].sort();
}

async function webSample({client}, [name, url, marker], operationId, output, side) {
    const workspace = memoryWorkspace();
    const args = {site: new URL(url).hostname, mode: 'links', urls: [url], limit: 1};
    const receipt = await collectWeb(args, {vfs: workspace.vfs, operationId}, client);
    const emails = emailEntries(workspace.files);
    if (receipt.written !== 1 || emails.length !== 1) throw failure('ACCEPT_WEB_ARCHIVE_MISSING');
    const [[, email]] = emails;
    const {id, content} = emailBody(email);
    const prefix = join(output, name + '.' + side);
    await writeFile(prefix + '.email', email, {flag: 'wx'});
    await writeFile(prefix + '.md', content, {flag: 'wx'});
    if (marker && !marker.test(content)) throw failure('ACCEPT_WEB_CONTENT_MISSING');
    const registry = name === 'iana-table' ? domains(content) : [];
    if (name === 'iana-table' && (registry.length <= 1000 || !registry.includes('aaa') || !registry.includes('zw'))) {
        throw failure('ACCEPT_IANA_TABLE_INCOMPLETE');
    }
    return {messageId: id, bodyBytes: Buffer.byteLength(content), bodySha256: sha256(content),
        domains: registry.length, domainSetSha256: sha256(JSON.stringify(registry))};
}

async function scheduleSample({client}, args, filtered, operationId) {
    const workspace = memoryWorkspace();
    const result = await collectReddit(filtered ? args : {...args, limit: 1},
        {vfs: workspace.vfs, operationId}, client);
    const ids = emailEntries(workspace.files).map(([, email]) => emailBody(email).id).sort();
    if (ids.length !== result.written) throw failure('ACCEPT_SCHEDULE_RECEIPT_MISMATCH');
    return {listing: result.listing, written: result.written, withDiscussion: result.withDiscussion,
        archiveSetSha256: sha256(JSON.stringify(ids))};
}

export function scheduleVerdict(baseline, candidate, filtered) {
    if (baseline.status !== 'passed' || candidate.status !== 'passed') return 'ACCEPT_SCHEDULE_FAILED';
    if (filtered && [baseline, candidate].some(({listing}) => listing?.coveredWindow !== true || !listing.scanned)) {
        return 'ACCEPT_WINDOW_INCOMPLETE';
    }
    if (!baseline.written) return 'ACCEPT_BASELINE_ARCHIVE_MISSING';
    if (!candidate.written) return 'ACCEPT_CANDIDATE_ARCHIVE_MISSING';
    if (filtered && (baseline.archiveSetSha256 !== candidate.archiveSetSha256
        || baseline.listing.matched !== candidate.listing.matched)) return 'ACCEPT_SCHEDULE_ARCHIVES_DIFFER';
}

function webVerdict(baseline, candidate, article) {
    if (baseline.status !== 'passed' || candidate.status !== 'passed') return 'ACCEPT_WEB_ARCHIVE_FAILED';
    if (baseline.messageId !== candidate.messageId) return 'ACCEPT_WEB_IDENTITY_CHANGED';
    if (article[3] && baseline.bodySha256 !== candidate.bodySha256) return 'ACCEPT_WEB_BODY_DIFFERENT';
    if (article[0] === 'iana-table' && baseline.domainSetSha256 !== candidate.domainSetSha256) return 'ACCEPT_IANA_DOMAINS_DIFFER';
}

async function readSchedules() {
    const url = new URL('../sp-search/schedules.yaml', import.meta.url);
    const config = parse(await readFile(url, 'utf8'));
    const schedules = config.schedules.filter(row => row.enabled && row.tool === 'reddit.collect');
    if (!schedules.some(row => filterFields.some(key => key in row.parameters))) {
        throw failure('ACCEPT_FILTERED_SCHEDULE_MISSING');
    }
    return schedules;
}

function compare(operationId, endpointMap, checks) {
    return async (name, sides, action, verdict) => {
        const observed = await Promise.all(sides.map(side => check(operationId, name, side,
            endpointMap[side], session => action(session, side))));
        const code = verdict(...observed);
        const result = {operationId, name, status: code ? 'failed' : 'passed', code, observed};
        checks.push(result);
        console.log(JSON.stringify({operationId, name, phase: 'compare', status: result.status, code}));
    };
}

async function compareSchedules(comparePair, schedules, operationId) {
    for (const [index, {name, parameters}] of schedules.entries()) {
        if (parameters.connection) throw failure('ACCEPT_DATA_CONNECTION_REQUIRED');
        const filtered = filterFields.some(key => key in parameters);
        for (const attempt of filtered ? [1, 2] : [1]) {
            await comparePair(`schedule:${name}:${attempt}`, ['baseline', 'candidate'],
                (session, side) => scheduleSample(session, parameters, filtered, `${operationId}-${side}-${index}-${attempt}`),
                (baseline, candidate) => scheduleVerdict(baseline, candidate, filtered));
        }
    }
}

export async function compareServices({baseline, python, candidate, output}) {
    const operationId = randomUUID();
    const comparisons = [];
    const pair = compare(operationId, {baseline, python, candidate}, comparisons);
    const schedules = await readSchedules();
    await pair('mcp-tools', ['baseline', 'candidate'], discover,
        (old, next) => acceptsContract(old.contract, next.contract) ? undefined : 'ACCEPT_MCP_CONTRACT_DIFFERENT');
    if (comparisons[0].observed.every(item => item.status === 'passed')) {
        await compareSamples(pair, schedules, operationId, output);
    }
    const report = {operationId, environment: {cpus: availableParallelism(), loadAverage: loadavg(), node: process.version},
        status: comparisons.every(item => item.status === 'passed') ? 'passed' : 'failed', comparisons};
    await writeFile(join(output, 'comparison.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    return report.status === 'passed';
}

async function compareSamples(pair, schedules, operationId, output) {
    for (const query of queries) {
        await pair('search:' + query, ['baseline', 'candidate'], session => searchSample(session, query),
            (old, next) => old.results === 3 && next.results === 3 ? undefined : 'ACCEPT_SEARCH_FAILED');
    }
    for (const article of articles) {
        await pair('web:' + article[0], ['python', 'candidate'],
            (session, side) => webSample(session, article, operationId + '-' + side + '-' + article[0], output, side),
            (old, next) => webVerdict(old, next, article));
    }
    await compareSchedules(pair, schedules, operationId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [baseline, python, candidate, output] = process.argv.slice(2);
    try {process.exitCode = await compareServices({baseline, python, candidate, output}) ? 0 : 1;}
    catch (error) {
        console.error(JSON.stringify({operation: 'sp-search.accept', stage: 'compare', status: 'failed', code: codeOf(error)}));
        process.exitCode = 1;
    }
}

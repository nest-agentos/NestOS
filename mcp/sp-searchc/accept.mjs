import {randomUUID} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {processOutput, withTemporaryScope} from '../../tools/temporary-process/node/index.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const manifest = 'mcp/sp-searchc/Cargo.toml';
const verify = 'mcp/sp-searchc/verify.mjs';
const node = process.execPath;
const usage = `node mcp/sp-searchc/accept.mjs
node mcp/sp-searchc/accept.mjs --live --baseline URL --python URL --candidate URL --output DIRECTORY`;

function endpoint(value) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
        throw Object.assign(new Error('Invalid MCP endpoint'), {code: 'ACCEPT_INVALID_ENDPOINT'});
    }
    return url.href;
}

function liveOptions(values) {
    const endpoints = [values.baseline, values.python, values.candidate].map(endpoint);
    if (new Set(endpoints).size !== 3 || !values.output) {
        throw Object.assign(new Error('Expected distinct endpoints and a new output directory'), {code: 'ACCEPT_INVALID_COMPARISON'});
    }
    return {endpoints, output: resolve(values.output)};
}

async function runStage(scope, name, command, args, timeoutMs) {
    const started = performance.now();
    const handle = await scope.start(command, args, {cwd: root, timeoutMs});
    const receipt = await handle.result;
    const output = await processOutput(undefined, receipt.id);
    process.stdout.write(output.output);
    const stage = {name, status: receipt.outcome === 'succeeded' ? 'passed' : 'failed', code: receipt.code,
        elapsedMs: Math.round(performance.now() - started), output: output.output};
    console.log(JSON.stringify({operation: 'sp-search.accept', phase: 'stage', ...stage, output: undefined}));
    return stage;
}

async function quick(scope, stages) {
    const cargo = ['--locked', '--manifest-path', manifest];
    const collection = ['archive.test.mjs', 'reddit-listing.test.mjs'].map(file => 'tools/reddit-collection/' + file);
    const jobs = [
        ['rust-format', 'cargo', ['fmt', '--check', '--manifest-path', manifest]],
        ['rust-tests', 'cargo', ['test', ...cargo]],
        ['collection-tests', node, ['--test', ...collection]],
        ['replacement-gate-tests', node, ['--test', 'mcp/sp-searchc/tests/replacement-gate.test.mjs']],
        ['build', 'cargo', ['build', ...cargo]],
        ['mcp-smoke', node, [verify, 'mcp/sp-searchc/target/debug/sp-searchc']],
    ];
    for (const [name, command, args] of jobs) {
        const result = await runStage(scope, name, command, args, 180000);
        stages.push(result);
        if (result.status === 'failed') break;
    }
}

async function live(scope, {endpoints, output}, stages) {
    const comparison = await runStage(scope, 'replacement-parity', node,
        ['mcp/sp-searchc/compare-services.mjs', ...endpoints, output], 420000);
    stages.push(comparison);
    await writeFile(join(output, comparison.name + '.log'), comparison.output, {flag: 'wx'});
    const reddit = await runStage(scope, 'reddit-smoke', node,
        [verify, '--endpoint', endpoints[2], '--reddit'], 210000);
    stages.push(reddit);
    await writeFile(join(output, reddit.name + '.log'), reddit.output, {flag: 'wx'});
}

async function runSuite(options) {
    const operationId = 'sp-search-accept-' + randomUUID();
    const stages = [];
    let cleanup = 'unconfirmed';
    let code;
    try {
        await withTemporaryScope({scopeId: operationId, log: event => console.log(JSON.stringify(event))},
            scope => options ? live(scope, options, stages) : quick(scope, stages));
        cleanup = 'confirmed';
    } catch (error) {
        code = error.code ?? 'ACCEPT_RUN_FAILED';
    }
    const passed = !code && stages.length > 0 && stages.every(stage => stage.status === 'passed');
    return {operationId, mode: options ? 'live' : 'quick', cleanup, status: passed ? 'passed' : 'failed',
        code, stages: stages.map(({output, ...stage}) => stage)};
}

async function main() {
    const {values} = parseArgs({options: {
        live: {type: 'boolean'}, help: {type: 'boolean', short: 'h'}, baseline: {type: 'string'},
        python: {type: 'string'}, candidate: {type: 'string'}, output: {type: 'string'},
    }});
    if (values.help) {console.log(usage); return;}
    if (!values.live && Object.keys(values).length) throw Object.assign(new Error(usage), {code: 'ACCEPT_INVALID_OPTIONS'});
    const options = values.live ? liveOptions(values) : undefined;
    if (options) {
        await mkdir(dirname(options.output), {recursive: true});
        await mkdir(options.output);
    }
    const summary = await runSuite(options);
    if (options) await writeFile(join(options.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', {flag: 'wx'});
    console.log(JSON.stringify(summary));
    process.exitCode = summary.status === 'passed' ? 0 : 1;
}

try {await main();} catch (error) {
    console.error(JSON.stringify({operation: 'sp-search.accept', phase: 'run', status: 'failed',
        code: error.code ?? 'ACCEPT_RUN_FAILED'}));
    process.exitCode = 1;
}

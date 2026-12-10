import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve, sep} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {collectReddit} from '../../tools/reddit-collection/archive.mjs';
import {collectWeb} from '../../tools/reddit-collection/web-archive.mjs';
import {sharpSearchClient} from '../../tools/reddit-collection/sharp-search.mjs';

const [outputArg, binary = fileURLToPath(new URL('target/release/sp-searchc', import.meta.url))] = process.argv.slice(2);
assert.ok(outputArg, 'Pass a new output directory');
const output = resolve(outputArg);
const python = process.env.SP_SEARCH_COMPARE_PYTHON_URL;
assert.ok(python, 'Set SP_SEARCH_COMPARE_PYTHON_URL to the separate Python MCP endpoint');
const deployed = process.env.SP_SEARCH_COMPARE_RUST_URL;
const rust = deployed ?? 'http://127.0.0.1:18883/mcp';
const cases = [
    ['iana', collectWeb, {site: 'iana.org', urls: ['https://www.iana.org/help/example-domains']}],
    ['rfc', collectWeb, {site: 'rfc-editor.org', urls: ['https://www.rfc-editor.org/rfc/rfc9111.txt']}],
    ['reddit', collectReddit, {urls: [
        'https://www.reddit.com/r/LocalLLaMA/comments/1uc3wg9/local_llm_inference_optimization_the_complete/',
        'https://www.reddit.com/r/LocalLLaMA/comments/1q82l7m/show_us_your_llamacpp_command_line_arguments/'
    ]}]
];
const hash = text => createHash('sha256').update(text).digest('hex');
const body = value => value.slice(value.indexOf('\n\n') + 2);

function workspace(directory, files) {
    const filePath = path => {
        const target = resolve(directory, path);
        assert.ok(target.startsWith(directory + sep), 'Archive path must stay in the comparison workspace');
        return target;
    };
    return {
        readFile: path => readFile(filePath(path), 'utf8'),
        async writeFile(path, text) {
            const file = filePath(path);
            await mkdir(dirname(file), {recursive: true});
            await writeFile(file, text, 'utf8');
            files.set(path, text);
        }
    };
}

async function ready(child) {
    for (let attempt = 0; attempt < 30 && child.exitCode === null; attempt++) {
        try {
            const response = await fetch(rust, {signal: AbortSignal.timeout(500)});
            await response.body?.cancel();
            return;
        } catch { await delay(150); }
    }
    throw new Error('SP_SEARCHC_START_FAILED');
}

async function collect(endpoint, directory) {
    const files = new Map();
    const client = sharpSearchClient(undefined, (_url, request) => fetch(endpoint, request));
    const vfs = workspace(directory, files);
    const casesRun = await Promise.all(cases.map(async ([name, tool, args]) => {
        try {
            const result = await tool({...args, mode: 'links', limit: args.urls.length},
                {vfs, operationId: randomUUID()}, client);
            return {name, result};
        } catch (error) {
            return {name, error: error.code ?? error.message};
        }
    }));
    return {files, cases: casesRun};
}

function describe(text) {
    return text === undefined ? null : {bytes: Buffer.byteLength(text), sha256: hash(text)};
}

function compare(path, left, right) {
    const entry = {path, python: describe(left), rust: describe(right)};
    if (left === undefined || right === undefined) return {...entry, identical: false};
    if (!path.endsWith('.email')) return {...entry, identical: left === right};
    const omitDate = text => text.replace(/^Date: [^\n]*\n/m, '');
    return {...entry, identical: left === right, identicalExcludingDate: omitDate(left) === omitDate(right),
        identicalBody: body(left) === body(right), pythonBodyChars: [...body(left)].length,
        rustBodyChars: [...body(right)].length};
}

function comparison(previous, next) {
    const files = [...new Set([...previous.files.keys(), ...next.files.keys()])].sort()
        .map(path => compare(path, previous.files.get(path), next.files.get(path)));
    const count = side => ({files: side.files.size, emails: [...side.files.keys()].filter(path => path.endsWith('.email')).length});
    return {inputs: cases.flatMap(([, , args]) => args.urls),
        python: {...count(previous), cases: previous.cases}, rust: {...count(next), cases: next.cases}, files};
}

await mkdir(output);
const child = deployed ? undefined : spawn(binary, [], {env: {...process.env, SP_SEARCHC_BIND: '127.0.0.1:18883',
    SP_SEARCHC_SEARXNG_URL: 'http://127.0.0.1:1'},
stdio: ['ignore', 'inherit', 'inherit']});
try {
    if (child) await ready(child);
    const pair = await Promise.all([collect(python, resolve(output, 'sp-search')), collect(rust, resolve(output, 'sp-searchc'))]);
    const result = comparison(...pair);
    const summary = resolve(output, 'summary.json');
    await writeFile(summary, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({summary, python: result.python, rust: result.rust}));
    assert.equal(result.python.emails, cases.reduce((sum, [, , args]) => sum + args.urls.length, 0));
    assert.equal(result.rust.emails, result.python.emails);
    assert.ok(result.files.every(entry => entry.identicalExcludingDate ?? entry.identical), 'Archive contents differ');
} finally {
    child?.kill('SIGTERM');
}

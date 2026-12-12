import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {sourceFingerprint} from './httpd-runtime.mjs';
import {digest, fileHash, readJSON} from './httpd-build-cache.mjs';

const run = promisify(execFile);
const editable = /^(?:ui|shared|backend|apps|tools)\/[^/]+\/src\/.+\.(?:[cm]?[jt]sx?|css)$/;

async function checksum(file) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

// pnpm deploy includes workspace sources. Never ship stale copies from its virtual store.
function updateCopies(source, staging, file, previous) {
    const [group, project, ...parts] = file.split('/');
    if (group === 'apps' && project === 'http-app') return; // Host sources are stripped before archiving.
    const {name} = readJSON(path.join(source, group, project, 'package.json'));
    const store = path.join(staging, 'node_modules/.pnpm');
    const prefix = name.replace('/', '+') + '@file+' + group + '+' + project;
    const copies = readdirSync(store).filter(id => id === prefix || id.startsWith(prefix + '_'));
    if (!copies.length) throw new Error('Unmapped workspace');
    for (const copy of copies) {
        const output = path.join(store, copy, 'node_modules', name, ...parts);
        if (!output.startsWith(store + path.sep) || realpathSync(output) !== output
            || !lstatSync(output).isFile() || fileHash(output) !== previous) throw new Error('Unverified source');
        // Break any package-manager hard links before replacing this particular file.
        const tmp = output + '.' + randomUUID();
        writeFileSync(tmp, readFileSync(path.join(source, file)), {mode: lstatSync(output).mode});
        renameSync(tmp, output);
    }
}

function inputsFor(context, source) {
    const fixed = [], modules = {};
    for (const file of context.inputs) {
        const target = path.join(source, file);
        if (editable.test(file) && lstatSync(target).isFile()) modules[file] = fileHash(target);
        else fixed.push(file);
    }
    const key = digest(JSON.stringify([1, context.dependencyKey, context.environment, sourceFingerprint(source, fixed), Object.keys(modules)]));
    return {key, modules};
}

async function restore(directory, inputs, source, staging) {
    const archive = path.join(directory, 'tree.tar');
    const {key, modules, sha256, receipt} = readJSON(path.join(directory, 'manifest.json'));
    if (key !== inputs.key) return {hit: false, reason: 'inputs-changed'};
    if (digest(JSON.stringify({key, modules, sha256})) !== receipt || await checksum(archive) !== sha256)
        throw new Error('Invalid archive');
    mkdirSync(staging);
    await run('tar', ['-xf', archive, '-C', staging]);
    const changed = Object.keys(inputs.modules).filter(file => inputs.modules[file] !== modules[file]);
    for (const file of changed) updateCopies(source, staging, file, modules[file]);
    return {hit: true, changed: changed.length};
}

async function publish(directory, inputs, staging) {
    const tmp = directory + '.writing-' + randomUUID();
    try {
        mkdirSync(tmp, {recursive: true});
        const archive = path.join(tmp, 'tree.tar');
        await run('tar', ['-cf', archive, '-C', staging, 'package.json', 'node_modules']);
        const record = {...inputs, sha256: await checksum(archive)};
        writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({...record, receipt: digest(JSON.stringify(record))}));
        rmSync(directory, {recursive: true, force: true});
        renameSync(tmp, directory);
    } finally {rmSync(tmp, {recursive: true, force: true});}
}

export async function deployProduction(context, source, staging, deploy) {
    if (!context.cache) return deploy();
    const directory = path.resolve(context.cacheDirectory, 'production');
    const started = Date.now(), inputs = inputsFor(context, source);
    const report = fields => console.log(JSON.stringify({operation: 'httpd.build', operationId: context.operationId,
        stage: 'deploy.dependencies', durationMs: Date.now() - started, ...fields}));
    if (existsSync(directory)) {
        try {
            const result = await restore(directory, inputs, source, staging);
            report({result: result.hit ? 'hit' : 'miss', ...result});
            if (result.hit) return;
        } catch {
            rmSync(staging, {recursive: true, force: true});
            report({result: 'fallback', code: 'HTTP_DEPLOY_CACHE_INVALID'});
        }
    }
    await deploy();
    try {await publish(directory, inputs, staging); report({result: 'stored'});}
    catch {report({result: 'fallback', code: 'HTTP_DEPLOY_CACHE_WRITE_FAILED'});}
}

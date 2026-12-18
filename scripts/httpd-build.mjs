import {deployProduction} from './httpd-production-cache.mjs';
import {ensureNativeRuntime} from './httpd-native-runtime.mjs';
import {isHttpBuildSource} from './build-source-policy.mjs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pinSnapshotManifests, copyLibrarySnapshot, copyNativeRuntimes, copySource, freezeWorkspaceDependencies, sourceFiles, sourceFingerprint, verifyRelease, requiredHttpAuth } from './httpd-runtime.mjs';
import { acquireBuildLock, markPendingRelease, artifactContext, buildEnvironment, dependencyInputs, digest, fileHash, graphInputs, readJSON, restoreArtifact, storeArtifact, treeRecords } from './httpd-build-cache.mjs';
import state from './local-library-state.mjs';
import {acquireLibraryLock} from './local-library-lock.mjs';
import { preparedSnapshot } from './local-library-plan.mjs';
import {retainUiAssets} from './httpd-ui-assets.mjs';
import {captureBuildRevision} from './build-source-revision.mjs';
import {recordBuildTag} from './build-tags.mjs';
import {pruneBuildBackups} from './build-retention.mjs';

const run = (command, args, cwd, env = process.env) => execFileSync(command, args, {cwd, env, stdio: 'inherit'});
/** Run a command asynchronously while preserving inherited stdio and exit code errors. */
const runAsync = (command, args, cwd, env = process.env) => new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd, env, stdio: 'inherit'});
    child.once('error', reject);
    child.once('close', (code, signal) => {
        if (code === 0) return resolve();
        const error = new Error(`Command failed (${code ?? signal}): ${command} ${args.join(' ')}`);
        reject(Object.assign(error, {status: code ?? 1, signal}));
    });
});
/** Run a command while keeping its output readable for failure classification. */
const runCaptured = (command, args, cwd, env) => {
    const result = spawnSync(command, args, {cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) throw result.error;
    return {status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`};
};
export const isOfflineStoreMiss = output => /ERR_PNPM_NO_OFFLINE_(?:META|TARBALL)|is missing from the store but cannot download it in offline mode|Failed to resolve .+ in package mirror/.test(output);
/** Package specs named by pnpm when the offline store cannot resolve them. */
export const missingOfflinePackages = output => [...new Set([
    ...[...output.matchAll(/registry\.npmjs\.org\/((?:@[^/\s]+\/)?[^/\s:]+)\/-\//g)].map(match => match[1]),
    ...[...output.matchAll(/Failed to resolve (\S+) in package mirror/g)].map(match => match[1])
])];
const installFailure = status => Object.assign(new Error(`Dependency install failed: pnpm exited with code ${status}.`), {code: 'HTTP_BUILD_INSTALL_FAILED'});
/** Installation roots must belong to the capture, including cached workspace roots. */
export function assertDependencyRoots(source) {
    const capture = path.join(source, '.httpd-captured.json');
    const inputs = existsSync(capture) ? readJSON(capture) : [];
    const directories = new Set(['.', ...inputs.filter(file => /(^|\/)package\.json$/.test(file)).map(file => path.dirname(file))]);
    for (const directory of directories) {
        const relative = path.join(directory, 'node_modules'), target = path.join(source, relative);
        let stat;
        try { stat = lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (stat.isSymbolicLink()) throw Object.assign(new Error(`Dependency installation root is a symbolic link: ${relative}`),
            {code: 'HTTP_BUILD_DEPENDENCY_ROOT_LINK', dependencyRoot: relative});
    }
}
/** Reuse the local pnpm store first; fetch only the packages it cannot resolve. */
export function installDependencies(source, env, {operationId = 'unknown', log = console.log, runCommand = runCaptured} = {}) {
    assertDependencyRoots(source);
    env = {...env, CI: 'true'};
    const offline = runCommand('pnpm', ['install', '--offline', '--ignore-scripts', '--no-frozen-lockfile'], source, env);
    if (offline.status === 0) return;
    if (!isOfflineStoreMiss(offline.output)) throw installFailure(offline.status);
    const packages = missingOfflinePackages(offline.output).join(',') || 'unknown';
    log(`[HTTPBuild] operationId=${operationId} stage=install result=store-miss packages=${packages} retry=prefer-offline`);
    const retried = runCommand('pnpm', ['install', '--prefer-offline', '--ignore-scripts', '--no-frozen-lockfile'], source, env);
    if (retried.status !== 0) throw installFailure(retried.status);
    log(`[HTTPBuild] operationId=${operationId} stage=install result=store-warmed packages=${packages}`);
}
const inputsAt = root => {
    const files = sourceFiles(root);
    const toolPackages = new Set(files.filter(file => /^tools\/[^/]+\/package\.json$/.test(file)).map(file => file.slice(0, -'/package.json'.length)));
    return files.filter(file => isHttpBuildSource(file, toolPackages));
};
/** Keep the existing release fence and report paths, never source contents. */
export function captureSourceGuard(root, inputs = inputsAt(root)) {
    const fingerprint = sourceFingerprint(root, inputs);
    const revisions = new Map(inputs.map(file => [file, sourceFingerprint(root, [file])]));
    return {fingerprint, check() {
        const files = inputsAt(root);
        if (fingerprint === sourceFingerprint(root, files)) return;
        const current = new Map(files.map(file => [file, sourceFingerprint(root, [file])]));
        const changedFiles = [...new Set([...revisions.keys(), ...current.keys()])]
            .filter(file => revisions.get(file) !== current.get(file)).sort();
        const details = changedFiles.slice(0, 8).join(', ') || 'inputs changed during initial capture';
        throw Object.assign(new Error(`Business source changed during the build: ${details}. Retry after saving your changes.`),
            {code: 'HTTP_BUILD_SOURCE_CHANGED', changedFiles});
    }};
}
function reporter(operationId) {
    const logFailure = (stage, started, error) => {
        console.error(`[HTTPBuild] operationId=${operationId} stage=${stage} result=failure durationMs=${Date.now() - started} code=${error.code ?? error.status ?? 'HTTP_BUILD_FAILED'}`);
    };
    return (stage, work) => {
        const started = Date.now(); console.log(`[HTTPBuild] operationId=${operationId} stage=${stage} result=start`);
        try {
            const result = work();
            if (result && typeof result.then === 'function') {
                return result.then(
                    value => { console.log(`[HTTPBuild] operationId=${operationId} stage=${stage} result=success durationMs=${Date.now() - started}`); return value; },
                    error => { logFailure(stage, started, error); throw error; }
                );
            }
            console.log(`[HTTPBuild] operationId=${operationId} stage=${stage} result=success durationMs=${Date.now() - started}`);
            return result;
        } catch (error) { logFailure(stage, started, error); throw error; }
    };
}
function installationHit(directory, key) {
    try {
        const receipt = readJSON(path.join(directory, 'installed.json'));
        return receipt.key === key && receipt.lock === fileHash(path.join(directory, 'installed-lock.yaml'))
            && receipt.modules === fileHash(path.join(directory, 'source/node_modules/.modules.yaml'))
            && existsSync(path.join(directory, 'source/node_modules/.bin/vite')) && existsSync(path.join(directory, 'source/node_modules/.bin/tsup'));
    } catch { return false; }
}
function capture(root, source, inputs) {
    const file = path.join(source, '.httpd-captured.json');
    const previous = existsSync(file) ? readJSON(file) : [];
    for (const old of previous) if (!inputs.includes(old)) rmSync(path.join(source, old), {force: true});
    for (const input of inputs) {
        const target = path.join(source, input);
        if (existsSync(target) && lstatSync(target).isSymbolicLink()) rmSync(target);
    }
    copySource(root, source, inputs);
    writeFileSync(file, JSON.stringify(inputs));
}
function workspace(context) {
    const {root, cacheDirectory, dependencyKey, inputs, snapshot, cache, stage, env} = context;
    const directory = path.join(cacheDirectory, 'dependencies', cache ? dependencyKey : randomUUID());
    const source = path.join(directory, 'source');
    assertDependencyRoots(source);
    const hit = cache && installationHit(directory, dependencyKey);
    if (!hit) rmSync(directory, {recursive: true, force: true});
    stage('capture', () => { capture(root, source, inputs); if (!hit) copyLibrarySnapshot(root, source, snapshot); });
    pinSnapshotManifests(source, state.readSelection(source), inputs);
    const manifest = path.join(source, 'apps/http-app/package.json');
    const pkg = readJSON(manifest); pkg.dependencies = {...pkg.dependencies, ...state.snapshotOverrides(state.readSelection(source))};
    writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n');
    console.log(`[HTTPBuild] operationId=${context.operationId} stage=install cache=${hit ? 'hit' : 'miss'}`);
    stage('install', () => {
        if (hit) writeFileSync(path.join(source, 'pnpm-lock.yaml'), readFileSync(path.join(directory, 'installed-lock.yaml')));
        else {
            installDependencies(source, env, {operationId: context.operationId});
            writeFileSync(path.join(directory, 'installed-lock.yaml'), readFileSync(path.join(source, 'pnpm-lock.yaml')));
        }
    });
    ensureNativeRuntime(source,{operationId:context.operationId,env,log:console.log});
    writeFileSync(path.join(directory,'installed.json'),JSON.stringify({key:dependencyKey,
        lock:fileHash(path.join(directory,'installed-lock.yaml')),modules:fileHash(path.join(source,'node_modules/.modules.yaml'))}));
    return {source, directory};
}
function assertDependencies(directory, snapshot, visited = new Set()) {
    const actual = realpathSync(directory); if (visited.has(actual)) return; visited.add(actual);
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const file = path.join(directory, entry.name);
        if (!lstatSync(file).isSymbolicLink()) { if (entry.isDirectory()) assertDependencies(file, snapshot, visited); continue; }
        const relative = path.relative(snapshot, realpathSync(file));
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error(`External release dependency: ${file}`);
    }
}
async function deployment(context, source, staging) {
    await context.stage('deploy', async () => {
        await deployProduction(context, source, staging, async () => {
            await runAsync('pnpm', ['--config.package-import-method=copy', '--config.prefer-offline=true', '--ignore-scripts', '--filter', '@nestos/http-app', 'deploy', '--prod', '--legacy', staging], source, context.env);
            freezeWorkspaceDependencies(staging);
            for (const entry of readdirSync(staging)) if (!['package.json', 'node_modules'].includes(entry)) rmSync(path.join(staging, entry), {recursive: true, force: true});
        });
        copyNativeRuntimes(path.join(source, 'apps/http-app'), staging);
        await runAsync(process.execPath, [path.join(context.root, 'scripts/check-node-native-runtime.mjs'), staging], staging);
    });
}
async function compile(context, source, output, kind) {
    const {cacheDirectory, dependencyKey, environment, inputs, cache, stage, operationId, env} = context;
    const directory = path.join(cacheDirectory, 'artifacts', kind);
    const common = artifactContext(source, inputs, dependencyKey, environment);
    const restored = cache ? restoreArtifact(directory, output, source, common) : {hit: false, reason: 'disabled'};
    console.log(`[HTTPBuild] operationId=${operationId} stage=${kind} cache=${restored.hit ? 'hit' : 'miss'} reason=${restored.reason ?? 'validated'}`);
    await stage(kind, async () => {
        if (restored.hit) return;
        const app = path.join(source, 'apps/http-app'), graph = path.join(source, '.httpd-ui-inputs.json');
        let files;
        if (kind === 'ui') {
            const compiler = {directory: path.join(cacheDirectory, 'ui-compiler'), context: common, operationId};
            await runAsync('pnpm', ['exec', 'vite', 'build', '--outDir', output, '--emptyOutDir'], app, {
                ...env, NESTOS_HTTPD_BUILD_GRAPH: graph, NESTOS_HTTPD_COMPILER_CACHE: cache ? JSON.stringify(compiler) : '',
            });
            files = readJSON(graph); rmSync(graph);
        } else {
            await runAsync('pnpm', ['exec', 'tsup', 'src/server/main.ts', 'src/server/tool-worker.ts', '--format', 'esm', '--platform', 'node', '--out-dir', output, '--splitting', '--clean', '--metafile'], app, env);
            const metafile = path.join(output, 'metafile-esm.json');
            const metadata = readJSON(metafile);
            files = Object.keys(metadata.inputs).map(file => path.resolve(app, file));
            const external = [...new Set(Object.values(metadata.outputs).flatMap(output => output.imports.filter(item => item.external).map(item => item.path)))].sort();
            writeFileSync(path.join(output, 'runtime-dependencies.json'), JSON.stringify(external, null, 2) + '\n');
            rmSync(metafile);
        }
        if (cache) storeArtifact(directory, output, source, common, graphInputs(source, files));
    });
}
function reuseRelease(releases, key, root, operationId) {
    for (const pointer of ['current.json', '.build-cache/last-release.json']) {
        try {
            const id = readJSON(path.join(releases, pointer)).id;
            if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(id)) continue;
            const directory = path.join(releases, id), manifest = verifyRelease(directory);
            if (manifest.buildKey !== key || !existsSync(path.join(directory, 'node_modules'))) continue;
            const checked=runCaptured(process.execPath,[path.join(root,'scripts/check-node-native-runtime.mjs'),directory],root,process.env);
            if(checked.status===0)return id;
            console.warn(`[HTTPBuild] operationId=${operationId} stage=release cache=miss id=${id} reason=native-binding-unavailable`);
        } catch { /* A removed or modified release is rebuilt. */ }
    }
}
function channelRevision(root, inputs) {
    if (!inputs.includes('channel/package-lock.json')) return;
    const cwd = path.join(root, 'channel');
    return execFileSync('git', ['rev-parse', 'HEAD'], {cwd, encoding: 'utf8'}).trim();
}

async function compileChannel(context, source) {
    if (!context.channel) return;
    await context.stage('channel', async () => {
        const cwd = path.join(source, 'channel'), lock = fileHash(path.join(cwd, 'package-lock.json'));
        const marker = path.join(cwd, 'node_modules/.nestos-lock');
        if (!existsSync(marker) || !existsSync(path.join(cwd, 'node_modules/.bin/esbuild')) || readFileSync(marker, 'utf8') !== lock) {
            await runAsync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', path.join(context.cacheDirectory, 'npm')], cwd, context.env);
            writeFileSync(marker, lock);
        }
        await runAsync(process.execPath, ['deploy/build.mjs', '--captured', context.commit, context.channel, String(!context.dirty)], cwd, context.env);
    });
}

function packageChannel(source, staging) {
    const directory = path.join(staging, 'channel');
    mkdirSync(directory);
    for (const file of ['host.mjs', 'build.json']) copyFileSync(path.join(source, 'channel/dist', file), path.join(directory, file));
}

async function publishRelease(context, id, activate) {
    const {root, releases, revision, dependencyKey} = context;
    context.sourceGuard.check();
    recordBuildTag(root, revision, 'httpd', id, {librarySnapshot:context.snapshot.id});
    if (activate) activate(id);
    else markPendingRelease(releases, id);
    await pruneBuildBackups(root, {target:'httpd', releases, keep:[dependencyKey]});
    return id;
}

async function assembleRelease(context, source, staging, id) {
    const {releases, snapshot, stage, key, commit, dirty, operationId} = context;
    const steps = [
        () => deployment(context, source, staging),
        () => compile(context, source, staging + '.ui', 'ui'),
        () => compile(context, source, staging + '.server', 'server'),
        () => compileChannel(context, source),
    ];
    if (context.env.NESTOS_BUILD_CONCURRENCY === '1') {
        for (const step of steps) await step();
    } else await Promise.all(steps.map(step => step()));
    if (context.channel) stage('package-channel', () => packageChannel(source, staging));
    renameSync(staging + '.ui', path.join(staging, 'dist'));
    renameSync(staging + '.server', path.join(staging, 'server'));
    stage('stamp-ui-release', () => stampUiRelease(staging, id));
    const retained = stage('retain-ui-assets', () => retainUiAssets(releases, staging));
    console.log(`[HTTPBuild] operationId=${operationId} stage=retain-ui-assets result=retained count=${retained.retained} generations=${retained.generations}`);
    stage('validate', () => {
        assertDependencies(path.join(staging, 'node_modules'), staging);
        run(process.execPath, [path.join(staging, 'server/main.js'), '--help'], staging);
        context.sourceGuard.check();
    });
    const files = ['server', 'dist', ...(context.channel ? ['channel'] : [])].flatMap(folder => treeRecords(staging, folder));
    writeFileSync(path.join(staging, 'release.json'), JSON.stringify({id, commit, dirty, channelRevision: context.channel, builtAt: new Date().toISOString(),
        httpAuthProtocol: requiredHttpAuth, buildKey: key, librarySnapshot: snapshot.id, nodeMajor: Number(process.versions.node.split('.')[0]), uiAssets: retained.uiAssets, previousUiAssets: retained.previousUiAssets, files}, null, 2) + '\n');
    verifyRelease(staging);
}

async function buildRelease(context, activate) {
    const {root, releases, stage, key, commit, dirty, cache, operationId} = context;
    const reused = cache && reuseRelease(releases, key, root, operationId);
    if (reused) {
        stage('validate-reuse', () => run(process.execPath, [path.join(releases, reused, 'server/main.js'), '--help'], path.join(releases, reused)));
        console.log(`[HTTPBuild] operationId=${operationId} stage=release cache=hit id=${reused}`);
        return publishRelease(context, reused, activate);
    }
    const id = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '') + '-' + commit.slice(0, 8) + (dirty ? '-dirty' : '');
    const staging = path.join(releases, '.building-' + operationId);
    const uiStaging = `${staging}.ui`, serverStaging = `${staging}.server`;
    let captured;
    try {
        captured = workspace(context);
        await assembleRelease(context, captured.source, staging, id);
        renameSync(staging, path.join(releases, id));
        await publishRelease(context, id, activate);
        writeFileSync(path.join(context.cacheDirectory, 'last-release.json'), JSON.stringify({id}));
        return id;
    } finally {
        rmSync(uiStaging, {recursive: true, force: true});
        rmSync(serverStaging, {recursive: true, force: true});
        rmSync(staging, {recursive: true, force: true});
        if (!cache && captured) rmSync(captured.directory, {recursive: true, force: true});
    }
}
function stampUiRelease(staging, id) {
    const entry = path.join(staging, 'dist/index.html');
    const html = readFileSync(entry, 'utf8');
    if (!html.includes('</head>')) throw new Error('HTTPD_UI_RELEASE_STAMP_MISSING_HEAD');
    writeFileSync(entry, html.replace('</head>', `<meta name="nestos-http-release" content="${id}">\n</head>`));
}
export async function buildHttpRelease(root, {cache = true, activate, revision = captureBuildRevision(root),
    releases = path.join(root, 'release/httpd')} = {}) {
    const cacheDirectory = path.join(releases, '.build-cache');
    const unlock = acquireBuildLock(cacheDirectory), operationId = randomUUID(), stage = reporter(operationId);
    let unlockLibraries;
    try { return await stage('total', async () => {
        if (path.resolve(releases) !== path.resolve(root, 'release/httpd')) {
            unlockLibraries = acquireLibraryLock(state.localRoot(root), operationId);
        }
        const snapshot = preparedSnapshot(root);
        if (!snapshot) throw new Error('LOCAL_LIBRARIES_SNAPSHOT_REQUIRED: run pnpm lib:build first');
        console.log(`HTTP build libraries: ${snapshot.id}`);
        const inputs = inputsAt(root), sourceGuard = captureSourceGuard(root, inputs), fingerprint = sourceGuard.fingerprint, environment = buildEnvironment();
        const {head:commit, dirty} = revision;
        const pnpm = execFileSync('pnpm', ['--version'], {cwd: root, encoding: 'utf8'}).trim();
        const dependencyKey = digest(JSON.stringify({format: 2, snapshot: snapshot.id, node: process.version, abi: process.versions.modules,
            platform: process.platform, arch: process.arch, pnpm,
            inputs: sourceFingerprint(root, dependencyInputs(inputs))}));
        const channel = channelRevision(root, inputs);
        const key = digest(JSON.stringify({fingerprint, dependencyKey, environment, commit, dirty, channel, source:revision.commit}));
        return await buildRelease({root, releases, cacheDirectory, snapshot, inputs, fingerprint, environment, dependencyKey, key, channel, revision,
            cache, stage, sourceGuard, operationId, commit, dirty, env: {...process.env, NESTOS_LIBRARY_DEPLOYMENT: '1'}}, activate);
    }); } finally { try {unlockLibraries?.();} finally {unlock();} }
}

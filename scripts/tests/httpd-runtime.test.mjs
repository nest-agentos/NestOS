import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { pinSnapshotManifests, hostArguments, hostEnvironment, runtimePaths, releaseDirectory, releasesRoot, verifyRelease, runtimeLog, freezeWorkspaceDependencies, sourceFingerprint, copySource, copyNativeRuntimes, requiredHttpAuth } from '../httpd-runtime.mjs';
import {captureSourceGuard} from '../httpd-build.mjs';

test('deployment retains native runtime files and rejects incompatible package builds', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'httpd-native-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const source = path.join(root, 'source'), destination = path.join(root, 'deployment');
    for (const directory of [source, destination]) {
        const pkg = path.join(directory, 'node_modules/addon'); mkdirSync(pkg, {recursive: true});
        writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({name: 'addon', version: '1.0.0'}));
    }
    const built = path.join(source, 'node_modules/addon/build/Release');
    mkdirSync(path.join(built, 'obj.target'), {recursive: true});
    writeFileSync(path.join(built, 'addon.node'), 'compiled native runtime');
    writeFileSync(path.join(built, 'obj.target/intermediate.o'), 'build-only');
    copyNativeRuntimes(source, destination, ['addon']);
    const installed = path.join(destination, 'node_modules/addon');
    assert.equal(readFileSync(path.join(installed, 'build/Release/addon.node'), 'utf8'), 'compiled native runtime');
    assert.equal(existsSync(path.join(installed, 'build/Release/obj.target')), false);
    writeFileSync(path.join(installed, 'package.json'), JSON.stringify({name: 'addon', version: '2.0.0'}));
    assert.throws(() => copyNativeRuntimes(source, destination, ['addon']), /NATIVE_RUNTIME_VERSION_MISMATCH.*installed=1.0.0 deployed=2.0.0/);
});

test('inherits proxy settings and honors explicit activation or opt-out without changing the parent', () => {
    for (const name of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) {
        const env = { [name]: 'http://127.0.0.1:7890', no_proxy: 'localhost,192.168.31.10' };
        assert.deepEqual(hostEnvironment(env), { ...env, NODE_USE_ENV_PROXY: '1' });
        assert.equal(env.NODE_USE_ENV_PROXY, undefined);
        for (const value of ['0', '1']) assert.equal(hostEnvironment({ ...env, NODE_USE_ENV_PROXY: value }).NODE_USE_ENV_PROXY, value);
    }
    assert.deepEqual(hostEnvironment({ no_proxy: 'localhost', http_proxy: '' }), { no_proxy: 'localhost', http_proxy: '' });
});

test('Node fetch uses the inherited lowercase proxy and bypasses it for no_proxy', async () => {
    const requests = [];
    const proxy = createServer((request, response) => { requests.push(request.url); response.end('proxied'); });
    const target = createServer((_request, response) => response.end('direct'));
    await Promise.all([proxy, target].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
    try {
        const env = { http_proxy: `http://127.0.0.1:${proxy.address().port}` };
        const url = `http://127.0.0.1:${target.address().port}/proxy-check`;
        const run = overrides => promisify(execFile)(process.execPath,
            ['-e', 'fetch(process.argv[1]).then(r => r.text()).then(console.log)', url],
            { env: hostEnvironment({ ...env, ...overrides }), timeout: 10_000 });
        assert.equal((await run({})).stdout.trim(), 'proxied');
        assert.deepEqual(requests, [url]);
        assert.equal((await run({ no_proxy: '127.0.0.1' })).stdout.trim(), 'direct');
        assert.equal((await run({ NODE_USE_ENV_PROXY: '0' })).stdout.trim(), 'direct');
        assert.deepEqual(requests, [url]);
    } finally {
        await Promise.all([proxy, target].map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })));
    }
});

test('captures source bytes independently and detects edits during a release build', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-source-'));
    try {
        const source = path.join(directory, 'source'), snapshot = path.join(directory, 'snapshot'); mkdirSync(source);
        execFileSync('git', ['init', '--quiet'], { cwd: source });
        writeFileSync(path.join(source, 'main.ts'), 'first'); writeFileSync(path.join(source, '.gitignore'), 'generated/\n');
        const fingerprint = sourceFingerprint(source); copySource(source, snapshot);
        const guard = captureSourceGuard(source);
        mkdirSync(path.join(source, 'generated')); writeFileSync(path.join(source, 'generated/output.js'), 'ignored');
        assert.equal(sourceFingerprint(source), fingerprint);
        guard.check();
        writeFileSync(path.join(source, 'main.ts'), 'second');
        assert.notEqual(sourceFingerprint(source), fingerprint); assert.equal(readFileSync(path.join(snapshot, 'main.ts'), 'utf8'), 'first');
        assert.throws(() => guard.check(), error => error.code === 'HTTP_BUILD_SOURCE_CHANGED'
            && error.changedFiles.includes('main.ts') && !error.message.includes('second'));
        writeFileSync(path.join(source, 'main.ts'), 'first'); guard.check();
        writeFileSync(path.join(source, 'new.ts'), 'private source text');
        assert.throws(() => guard.check(), error => error.code === 'HTTP_BUILD_SOURCE_CHANGED'
            && error.changedFiles.includes('new.ts') && !error.message.includes('private source text'));
    } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('release and development isolate logs, credentials, ports and development data', () => {
    const env = { XDG_CONFIG_HOME: '/tmp/nestos-config' };
    const release = runtimePaths('release', env), development = runtimePaths('dev', env);
    assert.equal(release.runtime, '/var/log/nestos/httpd.runtime.log');
    assert.equal(release.audit, '/var/log/nestos/httpd.audit.jsonl');
    assert.equal(development.runtime, '/var/log/nestos/httpd.debug.runtime.log');
    assert.equal(development.audit, '/var/log/nestos/httpd.debug.audit.jsonl');
    assert.notEqual(release.audit, development.audit); assert.notEqual(release.auth, development.auth);
    const dev = hostArguments('dev', [], env), prod = hostArguments('release', [], env);
    assert.equal(dev[dev.indexOf('--port') + 1], '2001');
    assert.equal(dev[dev.indexOf('--root') + 1], development.developmentRoot);
    assert.ok(!prod.includes('--root')); assert.ok(!prod.includes('--port'));
    const overridden = hostArguments('dev', ['--port=3000', '--root', '/tmp/explicit'], env);
    assert.equal(overridden.filter(value => value.startsWith('--port')).length, 1);
    assert.equal(overridden.filter(value => value === '--root').length, 1);
});
test('redirects both httpd logs without moving config and preserves an explicit audit file', () => {
    const env = { XDG_CONFIG_HOME: '/tmp/nestos-config', NESTOS_HTTPD_LOG_DIR: '/tmp/nestos-logs' };
    for (const mode of ['release', 'dev']) {
        const paths = runtimePaths(mode, env), defaults = runtimePaths(mode, { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME });
        assert.equal(paths.logs, env.NESTOS_HTTPD_LOG_DIR);
        assert.equal(path.dirname(paths.runtime), paths.logs); assert.equal(path.dirname(paths.audit), paths.logs);
        assert.equal(paths.auth, defaults.auth); assert.equal(paths.config, defaults.config);
        const args = hostArguments(mode, [], env);
        assert.equal(args[args.indexOf('--audit-file') + 1], paths.audit);
        for (const explicit of [['--audit-file', '/tmp/custom.jsonl'], ['--audit-file=/tmp/custom.jsonl']]) {
            const overridden = hostArguments(mode, explicit, env);
            assert.equal(overridden.filter(value => value.startsWith('--audit-file')).length, 1);
            assert.deepEqual(overridden.slice(0, explicit.length), explicit);
        }
    }
});
function writeEntry(directory, source = requiredHttpAuth) {
    mkdirSync(path.join(directory, 'server'), {recursive: true});
    const file = path.join('server', 'main.js');
    writeFileSync(path.join(directory, file), source);
    return {file, sha256: createHash('sha256').update(source).digest('hex')};
}
test('requires the explicit authentication protocol in both the manifest and hashed entry', t => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-auth-manifest-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const record = (entry, httpAuthProtocol) => writeFileSync(path.join(directory, 'release.json'), JSON.stringify({
        nodeMajor: Number(process.versions.node.split('.')[0]), files: [entry], httpAuthProtocol
    }));
    const rejected = () => assert.throws(() => verifyRelease(directory), {code: 'HTTPD_AUTH_PROTOCOL_REQUIRED'});
    record(writeEntry(directory, 'legacy'), requiredHttpAuth);
    rejected();
    const valid = writeEntry(directory);
    record(valid);
    rejected();
    record(valid, 'nestos-http-explicit-auth-v2');
    rejected();
    record(valid, requiredHttpAuth);
    assert.equal(verifyRelease(directory).httpAuthProtocol, requiredHttpAuth);
    writeEntry(directory, 'legacy');
    assert.throws(() => verifyRelease(directory), /changed/);
});
test('rejects modified release bytes and path traversal before startup', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-manifest-'));
    try {
        writeFileSync(path.join(directory, 'server.js'), 'original');
        writeFileSync(path.join(directory, 'release.json'), JSON.stringify({ nodeMajor: Number(process.versions.node.split('.')[0]),
            httpAuthProtocol: requiredHttpAuth, files: [writeEntry(directory), { file: 'server.js', sha256: createHash('sha256').update('original').digest('hex') }] }));
        assert.ok(verifyRelease(directory)); writeFileSync(path.join(directory, 'server.js'), 'development edit');
        assert.throws(() => verifyRelease(directory), /changed/);
        for (const id of ['../escape', '/absolute', '..', 'a/b']) assert.throws(() => releaseDirectory(directory, id));
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
test('verifies the bundled Channel against the HTTP release revisions', t => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-channel-manifest-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    mkdirSync(path.join(directory, 'channel'));
    const commit = 'a'.repeat(40), channelRevision = 'b'.repeat(40);
    const host = {file: 'channel/host.mjs', sha256: createHash('sha256').update('export {};').digest('hex')};
    writeFileSync(path.join(directory, host.file), 'export {};');
    const write = (revision, includeHost = true) => {
        const metadata = JSON.stringify({hostRevision: commit, channelRevision: revision, committed: true});
        writeFileSync(path.join(directory, 'channel/build.json'), metadata);
        const build = {file: 'channel/build.json', sha256: createHash('sha256').update(metadata).digest('hex')};
        writeFileSync(path.join(directory, 'release.json'), JSON.stringify({commit, channelRevision, dirty: false,
            httpAuthProtocol: requiredHttpAuth, files: [writeEntry(directory), ...(includeHost ? [host, build] : [build])], nodeMajor: Number(process.versions.node.split('.')[0])}));
    };
    write(channelRevision);
    assert.equal(verifyRelease(directory).channelRevision, channelRevision);
    write('c'.repeat(40));
    assert.throws(() => verifyRelease(directory), /Channel release revisions/);
    write(channelRevision, false);
    assert.throws(() => verifyRelease(directory), /Channel release files/);
});
test('release staging stays inside the checkout unless another root is requested', () => {
    assert.equal(releasesRoot('/checkout', {}), path.join('/checkout', 'release', 'httpd'));
    assert.equal(releasesRoot('/checkout', {NESTOS_HTTPD_RELEASE_ROOT: '  '}), path.join('/checkout', 'release', 'httpd'));
    assert.equal(releasesRoot('/checkout', {NESTOS_HTTPD_RELEASE_ROOT: '/main/release/httpd'}), '/main/release/httpd');
    assert.equal(releasesRoot('/checkout', {NESTOS_HTTPD_RELEASE_ROOT: 'release/shared'}), path.join('/checkout', 'release', 'shared'));
});
test('freezes workspace links to the deployment copy rather than the development tree', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-dependencies-'));
    try {
        const source = path.join(directory, 'source'), snapshot = path.join(directory, 'snapshot');
        const nested = path.join(snapshot, 'node_modules/.pnpm/parent/node_modules/@nestos');
        const copied = path.join(snapshot, 'node_modules/.pnpm/pkg/node_modules/@nestos/core');
        mkdirSync(source, { recursive: true }); mkdirSync(nested, { recursive: true }); mkdirSync(copied, { recursive: true });
        writeFileSync(path.join(snapshot, 'package.json'), JSON.stringify({ name: '@nestos/http-app', version: '1' }));
        for (const where of [source, copied]) {
            writeFileSync(path.join(where, 'package.json'), JSON.stringify({ name: '@nestos/core', version: '1' }));
            writeFileSync(path.join(where, 'index.js'), 'snapshot');
        }
        const link = path.join(nested, 'core'); symlinkSync(source, link, 'dir'); freezeWorkspaceDependencies(snapshot);
        assert.equal(realpathSync(link), copied); writeFileSync(path.join(source, 'index.js'), 'development edit');
        assert.equal(readFileSync(path.join(link, 'index.js'), 'utf8'), 'snapshot');
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
test('bounds runtime log rotation and protects the log file', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-output-'));
    try {
        const file = path.join(directory, 'runtime.log'), log = runtimeLog(file, 16);
        for (let index = 0; index < 12; index++) log.write(Buffer.from('output\n'));
        log.close();
        assert.ok(statSync(file).size <= 16); assert.ok(statSync(file + '.3').size <= 16);
        assert.equal(statSync(file).mode & 0o077, 0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
test('interleaved lifecycle and server writers follow rotation without losing terminal receipts', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'httpd-multiple-logs-'));
    const file = path.join(directory, 'runtime.log'), server = runtimeLog(file, 20), lifecycle = runtimeLog(file, 20);
    try {
        server.write(Buffer.from('server-output\n'));
        lifecycle.write(Buffer.from('child-exit\n'));
        server.write(Buffer.from('launcher-exit\n'));
        lifecycle.write(Buffer.from('new-start\n'));
        assert.equal(readFileSync(file, 'utf8'), 'new-start\n');
        assert.equal(readFileSync(file + '.1', 'utf8'), 'launcher-exit\n');
        assert.equal(readFileSync(file + '.2', 'utf8'), 'child-exit\n');
        assert.equal(readFileSync(file + '.3', 'utf8'), 'server-output\n');
    } finally {server.close();lifecycle.close();rmSync(directory, {recursive: true, force: true});}
});

test('deployment materializes snapshot edges for every workspace peer without changing unrelated dependencies', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'httpd-peers-')); t.after(() => rmSync(root, {recursive:true,force:true}));
    const file = path.join(root,'package.json');
    writeFileSync(file,JSON.stringify({peerDependencies:{'@nestos/example':'^1.0.0','external':'^2.0.0'},peerDependenciesMeta:{'@nestos/example':{optional:true}},dependencies:{external:'^2.0.0'}}));
    const directory = path.join(root,'artifacts'); mkdirSync(directory);
    const snapshot={directory,packages:[{name:'@nestos/example',version:'0.5.1',file:'example.tgz'}]};
    pinSnapshotManifests(root,snapshot,['package.json']);
    const actual=JSON.parse(readFileSync(file));
    assert.equal(actual.peerDependencies['@nestos/example'],'0.5.1');assert.equal(actual.peerDependencies.external,'^2.0.0');assert.equal(actual.dependencies.external,'^2.0.0');
    assert.match(actual.optionalDependencies['@nestos/example'],/^file:/);assert.ok(actual.optionalDependencies['@nestos/example'].endsWith('/artifacts/example.tgz'));
});

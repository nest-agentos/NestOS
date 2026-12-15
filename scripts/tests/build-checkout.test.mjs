import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {assertBuildSources, checkoutLinks, withBuildCheckout} from '../build-checkout.mjs';

function git(cwd, ...args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return execFileSync('git', ['-c', 'user.name=Tests', '-c', 'user.email=test@example.invalid', ...args],
        {cwd, encoding: 'utf8', env: {...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'}}).trim();
}

function repository(directory) {
    mkdirSync(directory, {recursive: true});
    git(directory, 'init', '-q', '--template=');
    return directory;
}

function fixture(t) {
    const base = mkdtempSync(join(tmpdir(), 'checkout-test-'));
    const temporary = join(base, 'temporary');
    mkdirSync(temporary);
    t.after(() => rmSync(base, {recursive: true, force: true}));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    t.after(() => {if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;});
    return {root: repository(join(base, 'work tree')), temporary};
}

function commit(root, content) {
    writeFileSync(join(root, 'source'), content);
    git(root, 'add', '--', 'source');
    git(root, 'commit', '-qm', content);
    return git(root, 'rev-parse', 'HEAD');
}

function gitlink(root, path, version) {
    git(root, 'update-index', '--add', '--cacheinfo', '160000', version, path);
}

function snapshot(root) {
    return [git(root, 'rev-parse', 'HEAD'), ...['config', 'index'].map(file => readFileSync(join(root, '.git', file)))];
}

test('detaches the requested tree and exact nested gitlinks, preserving local refs, indexes and edits', async t => {
    const {root, temporary} = fixture(t);
    const child = repository(join(root, 'tools', 'module one')), nested = repository(join(child, 'vendor', 'nested'));
    const pinned = commit(nested, 'nested version');
    gitlink(child, 'vendor/nested', pinned);
    const revision = commit(child, 'module version');
    gitlink(root, 'tools/module one', revision);
    for (const name of ['kernel/linux', 'kernel/qemu']) gitlink(root, name, '1'.repeat(40));
    const initial = commit(root, 'root version');
    for (const directory of [nested, child, root]) {
        commit(directory, 'later');
        writeFileSync(join(directory, 'source'), 'staged');
        git(directory, 'add', '--', 'source');
        writeFileSync(join(directory, 'source'), 'dirty');
    }
    const originals = [root, child, nested].map(snapshot);
    assert.deepEqual(checkoutLinks(root, initial), [{path: 'tools/module one', commit: revision}]);
    assertBuildSources(root, initial);
    const value = await withBuildCheckout(root, initial, async directory => {
        const module = join(directory, 'tools/module one');
        checkCopy(directory, initial, 'root version');
        checkCopy(module, revision, 'module version');
        checkCopy(join(module, 'vendor/nested'), pinned, 'nested version');
        return Promise.resolve(42);
    });
    assert.equal(value, 42);
    assert.deepEqual([root, child, nested].map(snapshot), originals);
    for (const dir of [root, child, nested]) assert.equal(readFileSync(join(dir, 'source'), 'utf8'), 'dirty');
    assert.deepEqual(readdirSync(temporary), []);
});

function checkCopy(directory, expected, content) {
    assert.equal(git(directory, 'rev-parse', 'HEAD'), expected);
    assert.equal(git(directory, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    assert.equal(git(directory, 'remote'), '');
    assert.equal(readFileSync(join(directory, 'source'), 'utf8'), content);
    writeFileSync(join(directory, 'source'), 'build mutation');
}

test('rejects missing commits without looking up untrusted module URLs and cleans partial trees', async t => {
    const {root, temporary} = fixture(t);
    const missing = 'f'.repeat(40);
    const child = repository(join(root, 'module'));
    commit(child, 'existing');
    writeFileSync(join(root, '.gitmodules'), '[submodule "module"]\n path = module\n url = ext::false\n');
    git(root, 'add', '.gitmodules');
    gitlink(root, 'module', missing);
    const target = commit(root, 'missing gitlink');
    assert.throws(() => assertBuildSources(root, missing), {code: 'BUILD_CHECKOUT_COMMIT_MISSING', location: '.'});
    await assert.rejects(withBuildCheckout(root, missing, assert.fail), {code: 'BUILD_CHECKOUT_COMMIT_MISSING', location: '.'});
    await assert.rejects(withBuildCheckout(root, target, assert.fail),
        {code: 'BUILD_CHECKOUT_COMMIT_MISSING', location: 'module', commit: missing});
    rmSync(child, {recursive: true});
    await assert.rejects(withBuildCheckout(root, target, assert.fail), {code: 'BUILD_CHECKOUT_SOURCE_MISSING'});
    symlinkSync(temporary, child);
    await assert.rejects(withBuildCheckout(root, target, assert.fail), {code: 'BUILD_CHECKOUT_INVALID_LINK'});
    assert.deepEqual(readdirSync(temporary), []);
});

test('uses the retained local object database of a deinitialized submodule without touching its checkout', async t => {
    const {root, temporary} = fixture(t);
    const upstream = repository(join(temporary, 'origin'));
    const revision = commit(upstream, 'cached version');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'tools/other');
    const target = commit(root, 'host');
    git(root, 'submodule', 'deinit', '-q', '-f', '--', 'tools/other');
    rmSync(upstream, {recursive: true});
    const original = snapshot(root);
    assertBuildSources(root, target);
    await withBuildCheckout(root, target, directory => {
        checkCopy(join(directory, 'tools/other'), revision, 'cached version');
    });
    assert.deepEqual(snapshot(root), original);
    assert.deepEqual(readdirSync(join(root, 'tools/other')), []);
    assert.deepEqual(readdirSync(temporary), []);
});

test('source preflight checks pinned nested commits and their blobs even when the current tree is usable', t => {
    const {root, temporary} = fixture(t);
    const child = repository(join(root, 'tools/a')), nested = repository(join(child, 'vendor/b'));
    const before = commit(nested, 'prior'), current = commit(nested, 'current');
    const missing = 'a'.repeat(40);
    gitlink(child, 'vendor/b', missing);
    gitlink(root, 'tools/a', commit(child, 'unavailable'));
    const broken = commit(root, 'invalid');
    gitlink(child, 'vendor/b', before);
    gitlink(root, 'tools/a', commit(child, 'usable'));
    const target = commit(root, 'pinned');
    const original = [root, child, nested].map(snapshot);
    assertBuildSources(root, target);
    assert.throws(() => assertBuildSources(root, broken),
        {code: 'BUILD_CHECKOUT_COMMIT_MISSING', location: 'tools/a/vendor/b', commit: missing});
    const blob = git(nested, 'rev-parse', before + ':source');
    rmSync(join(nested, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    assert.equal(git(nested, 'rev-parse', 'HEAD'), current);
    assert.throws(() => assertBuildSources(root, target),
        {code: 'BUILD_CHECKOUT_OBJECT_MISSING', location: 'tools/a/vendor/b', commit: before});
    assert.deepEqual([root, child, nested].map(snapshot), original);
    assert.deepEqual(readdirSync(temporary), []);
});

test('isolates Git and lifecycle variables and cleans after a rejected callback', async t => {
    const {root, temporary} = fixture(t);
    const revision = commit(root, 'source');
    const overrides = {GIT_DIR: '/missing', GIT_INDEX_FILE: '/unrelated', GIT_WORK_TREE: '/outside',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'never', INIT_CWD: root};
    const saved = Object.keys(overrides).map(key => [key, process.env[key]]);
    Object.assign(process.env, overrides);
    t.after(() => {
        for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    });
    let used;
    const failed = new Error('build failed');
    await assert.rejects(withBuildCheckout(root, revision, async (directory, env) => {
        used = directory;
        assert.equal(env.INIT_CWD, directory);
        assert.equal(env.npm_config_local_prefix, directory);
        assert.equal(execFileSync('git', ['rev-parse', '--show-toplevel'], {cwd: directory, env, encoding: 'utf8'}).trim(), directory);
        await Promise.resolve();
        throw failed;
    }), error => error === failed);
    assert.ok(used);
    assert.equal(existsSync(used), false);
    assert.deepEqual(readdirSync(temporary), []);
});

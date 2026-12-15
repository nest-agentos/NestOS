import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {captureBuildRevision} from '../build-source-revision.mjs';

function git(cwd, ...args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
        '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    {cwd, env, encoding: 'utf8', stdio: 'pipe'}).trim();
}
const put = (root, name, content) => writeFileSync(path.join(root, name), content);
const index = root => readFileSync(path.join(root, '.git/index'));

function fixture(t) {
    const root = mkdtempSync(path.join(tmpdir(), 'build-source-test-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    git(root, 'init', '-q');
    mkdirSync(path.join(root, 'src'));
    put(root, 'src/a.ts', 'original');
    put(root, 'b.ts', 'remove me');
    put(root, '.gitignore', 'ignored.ts\n');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'initial');
    return root;
}

test('clean inputs reuse HEAD and ignore excluded files, even in linked worktrees', t => {
    const root = fixture(t);
    const linked = path.join(root, 'linked');
    git(root, 'worktree', 'add', '--detach', '-q', linked);
    put(linked, 'ignored.ts', 'untracked');
    const first = captureBuildRevision(linked);
    assert.equal(first.head, git(root, 'rev-parse', 'HEAD'));
    assert.equal(first.commit, first.head);
    assert.equal(first.dirty, false);
    assert.deepEqual(first.links, []);
    first.check();
    put(linked, 'b.ts', 'changed');
    assert.throws(first.check, {code: 'BUILD_SOURCE_CHANGED'});
    const second = captureBuildRevision(linked);
    assert.equal(git(linked, 'show', second.commit + ':b.ts'), 'changed');
    git(linked, 'commit', '--allow-empty', '-qm', 'moved HEAD');
    assert.throws(second.check, {code: 'BUILD_SOURCE_CHANGED'});
});

test('dirty snapshots use worktree bytes and keep the branch, tags and real index intact', t => {
    const root = fixture(t);
    put(root, 'src/a.ts', 'staged');
    git(root, 'add', 'src/a.ts');
    put(root, 'src/a.ts', 'worktree');
    put(root, 'src/新 文件.ts', 'new source');
    rmSync(path.join(root, 'b.ts'));
    const before = index(root);
    const revision = captureBuildRevision(root);
    assert.equal(revision.dirty, true);
    assert.equal(revision.commit, captureBuildRevision(root).commit);
    revision.check();
    assert.deepEqual(index(root), before);
    assert.equal(git(root, 'rev-parse', 'HEAD'), revision.head);
    assert.equal(git(root, 'rev-parse', revision.commit + '^'), revision.head);
    assert.equal(git(root, 'tag', '--list'), '');
    assert.equal(git(root, 'show', ':src/a.ts'), 'staged');
    assert.equal(git(root, 'show', revision.commit + ':src/a.ts'), 'worktree');
    assert.equal(git(root, 'show', revision.commit + ':src/新 文件.ts'), 'new source');
    assert.equal(git(root, 'ls-tree', revision.commit, '--', 'b.ts'), '');
    put(root, 'src/新 文件.ts', 'another edit');
    assert.throws(revision.check, {code: 'BUILD_SOURCE_CHANGED'});
});

test('scoped revisions only record and recheck selected inputs', t => {
    const root = fixture(t);
    put(root, 'b.ts', 'unrelated');
    assert.equal(captureBuildRevision(root, {paths: ['src']}).dirty, false);
    put(root, 'src/a.ts', 'selected');
    const revision = captureBuildRevision(root, {paths: ['src']});
    assert.equal(git(root, 'show', revision.commit + ':src/a.ts'), 'selected');
    assert.equal(git(root, 'show', revision.commit + ':b.ts'), 'remove me');
    put(root, 'b.ts', 'another change');
    revision.check();
    assert.throws(() => captureBuildRevision(root, {paths: ['../src']}), {code: 'BUILD_SOURCE_UNSAFE'});
});

test('submodule changes use pinned gitlinks and propagate drift to the parent', t => {
    const root = fixture(t), source = fixture(t);
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'tools/cells');
    git(root, 'commit', '-qm', 'initial gitlink');
    const child = path.join(root, 'tools/cells');
    const original = git(child, 'rev-parse', 'HEAD');
    const options = {paths: ['tools/cells']};
    assert.deepEqual(captureBuildRevision(root, options).links, []);
    put(child, 'src/a.ts', 'dirty child');
    const revision = captureBuildRevision(root, options);
    const commit = git(root, 'rev-parse', revision.commit + ':tools/cells');
    assert.deepEqual(revision.links, [{path: 'tools/cells', head: original, commit, dirty: true}]);
    assert.equal(git(child, 'rev-parse', 'HEAD'), original);
    assert.equal(git(child, 'show', commit + ':src/a.ts'), 'dirty child');
    assert.equal(revision.commit, captureBuildRevision(root, options).commit);
    revision.check();
    put(child, 'src/a.ts', 'changed child');
    assert.throws(revision.check, {code: 'BUILD_SOURCE_CHANGED'});
});

test('nested submodule snapshots pin every new commit and detect new source files', t => {
    const root = fixture(t), middle = fixture(t), leaf = fixture(t);
    git(middle, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', leaf, 'nested');
    git(middle, 'commit', '-qm', 'nested gitlink');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', middle, 'parent');
    git(root, 'commit', '-qm', 'parent gitlink');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive');
    const parent = path.join(root, 'parent'), child = path.join(parent, 'nested');
    put(child, 'src/b.ts', 'inner source');
    const revision = captureBuildRevision(root);
    const parentCommit = git(root, 'rev-parse', revision.commit + ':parent');
    const childCommit = git(parent, 'rev-parse', parentCommit + ':nested');
    assert.deepEqual(revision.links.map(link => [link.path, link.commit, link.dirty]),
        [['parent/nested', childCommit, true], ['parent', parentCommit, true]]);
    assert.equal(git(child, 'show', childCommit + ':src/b.ts'), 'inner source');
    revision.check();
    put(child, 'new.ts', 'inner source');
    assert.throws(revision.check, {code: 'BUILD_SOURCE_CHANGED'});
});

test('refuse unknown, sensitive, binary and symlink inputs without exposing their contents', t => {
    const root = fixture(t);
    const objects = git(root, 'count-objects');
    for (const [name, bytes] of [['.env', 'sample'], ['notes.txt', 'sample'], ['src/secrets.ts', 'sample'],
        ['src/code.ts', ['const password', JSON.stringify('placeholder')].join(' = ')], ['new.js', 'a\0b']]) {
        put(root, name, bytes);
        assert.throws(() => captureBuildRevision(root), {code: 'BUILD_SOURCE_UNSAFE', message: 'BUILD_SOURCE_UNSAFE'});
        rmSync(path.join(root, name));
    }
    symlinkSync('b.ts', path.join(root, 'link.ts'));
    assert.throws(() => captureBuildRevision(root), {code: 'BUILD_SOURCE_UNSAFE'});
    assert.equal(git(root, 'count-objects'), objects);
});

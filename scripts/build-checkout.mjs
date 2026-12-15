import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const skipped = new Set(['kernel/linux', 'kernel/qemu']);
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function failure(code, location, commit) {
    return Object.assign(new Error(`${code}: ${location} @ ${commit}`), {code, location, commit});
}

function environment(directory) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return {...env, PWD: directory, INIT_CWD: directory, npm_config_local_prefix: directory,
        npm_package_json: path.join(directory, 'package.json')};
}

function git(directory, ...args) {
    const env = {...environment(directory), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0'};
    return execFileSync('git', args, {cwd: directory, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe']});
}

function verifyCommit(directory, commit, location) {
    if (!objectId.test(commit)) throw failure('BUILD_CHECKOUT_INVALID_COMMIT', location, 'invalid');
    try {
        if (git(directory, 'cat-file', '-t', commit).trim() === 'commit') return;
    } catch {
        // An absent object must never fall back to HEAD or a network fetch.
    }
    throw failure('BUILD_CHECKOUT_COMMIT_MISSING', location, commit);
}

function gitlinks(directory, commit, prefix) {
    const entries = git(directory, 'ls-tree', '--full-tree', '-rz', commit).split('\0');
    const links = [];
    for (const entry of entries) {
        if (!entry.startsWith('160000 ')) continue;
        const [, id, name] = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(entry) ?? [];
        if (!name || /[\\\x00-\x1f\x7f]/.test(name) || name.split('/').some(part => ['', '.', '..', '.git'].includes(part)))
            throw failure('BUILD_CHECKOUT_INVALID_LINK', prefix || '.', commit);
        if (!skipped.has(path.posix.join(prefix, name))) links.push({path: name, commit: id});
    }
    return links;
}

export function checkoutLinks(root, commit) {
    verifyCommit(root, commit, '.');
    return gitlinks(root, commit, '');
}

// Resolve only existing local repositories. Never initialize URLs from .gitmodules.
function localSource(parent, link, location) {
    const directory = path.join(parent.directory, link.path);
    if (existsSync(directory) && realpathSync(directory) !== directory)
        throw failure('BUILD_CHECKOUT_INVALID_LINK', location, link.commit);
    if (existsSync(path.join(directory, '.git'))) return source(directory);
    const cached = path.join(parent.gitDir, 'modules', link.path);
    if (existsSync(path.join(cached, 'HEAD')) && realpathSync(cached) === cached)
        return {directory, gitDir: cached};
    throw failure('BUILD_CHECKOUT_SOURCE_MISSING', location, link.commit);
}

function source(directory) {
    return {directory, gitDir: git(directory, 'rev-parse', '--absolute-git-dir').trimEnd()};
}

function checkTree(origin, commit, prefix) {
    const location = prefix || '.';
    verifyCommit(origin.gitDir, commit, location);
    let objects;
    try {
        objects = git(origin.gitDir, 'rev-list', '--objects', '--missing=print', '--no-object-names', commit + '^{tree}');
    } catch {
        throw failure('BUILD_CHECKOUT_OBJECT_MISSING', location, commit);
    }
    if (/^\?/m.test(objects)) throw failure('BUILD_CHECKOUT_OBJECT_MISSING', location, commit);
    for (const link of gitlinks(origin.gitDir, commit, prefix)) {
        const child = path.posix.join(prefix, link.path);
        checkTree(localSource(origin, link, child), link.commit, child);
    }
}

/** Verify all source objects before retiring an artifact, without creating a checkout. */
export function assertBuildSources(root, commit) {
    checkTree(source(realpathSync(root)), commit, '');
}

function populate(origin, directory, commit, prefix) {
    const location = prefix || '.';
    try {
        git(path.dirname(directory), 'clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout',
            '--no-tags', '--no-recurse-submodules', '--template=', '--', origin.gitDir, directory);
        verifyCommit(directory, commit, location);
        git(directory, 'checkout', '--quiet', '--detach', '--no-recurse-submodules', commit, '--');
        git(directory, 'remote', 'remove', 'origin');
    } catch (error) {
        if (error.code === 'BUILD_CHECKOUT_COMMIT_MISSING') throw error;
        throw failure('BUILD_CHECKOUT_FAILED', location, commit);
    }
    for (const link of gitlinks(directory, commit, prefix)) {
        const child = path.posix.join(prefix, link.path);
        populate(localSource(origin, link, child), path.join(directory, link.path), link.commit, child);
    }
}

/** Run against detached, disposable copies of the exact local Git objects. */
export async function withBuildCheckout(root, commit, run) {
    const directory = realpathSync(root);
    verifyCommit(directory, commit, '.');
    const temporary = mkdtempSync(path.join(realpathSync(tmpdir()), 'nestos-build-'));
    try {
        const checkout = path.join(temporary, 'source');
        populate(source(directory), checkout, commit, '');
        return await run(checkout, environment(checkout));
    } finally {
        rmSync(temporary, {recursive: true, force: true, maxRetries: 3});
    }
}

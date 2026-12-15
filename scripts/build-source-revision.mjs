import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const failure = code => Object.assign(new Error(code), {code});
const unsafe = () => { throw failure('BUILD_SOURCE_UNSAFE'); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Never refresh the real index or inherit a caller's alternate repository/index.
function git(root, args, {input, env} = {}) {
    const variables = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    try {
        return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
            '-c', 'core.splitIndex=false', ...args], {
            cwd: root, env: {...variables, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', ...env},
            input, encoding: 'utf8', stdio: 'pipe', maxBuffer: 64 * 1024 * 1024,
        });
    } catch { throw failure('BUILD_SOURCE_GIT_FAILED'); }
}

function safePath(name) {
    if (typeof name !== 'string' || /[\x00-\x1f\\\ufffd]/.test(name)) unsafe();
    if (name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) unsafe();
    return name;
}

const sourceDirectory = /^(?:apps|assets|backend|bin|cmd|crates|frontend|include|internal|lib|libraries|mcp|packages|public|scripts|shared|src|test|tests|tools|ui)\//;
const sourceName = /(?:\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html|rs|go|py|sh|c|cpp|h|hpp|java|kt|swift|sql|proto)|^(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum))$/;
const sensitiveName = /(?:^|[/._-])(?:env|npmrc|netrc|ssh|aws|gnupg|secrets?|credentials?|passwords?|tokens?|api[_-]?keys?|id_rsa|id_ed25519)(?:$|[/._-])|\.(?:key|pem|p12|pfx|jks)$/i;
const secretMarker = /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:AKIA|ASIA)[A-Z0-9]{16}|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}/i;
const credentialAssignment = /(?:^|[\s,;{])["']?[\w-]*(?:password|api[_-]?key|secret|access[_-]?token)["']?\s*[:=]\s*["'][^"'\n]{8,}["']/i;

function allowedNewSource(name) {
    if (!sourceName.test(path.basename(name)) || /(^|\/)\./.test(name)) return false;
    return !name.includes('/') || sourceDirectory.test(name);
}

function sourceBytes(file, stat) {
    if (realpathSync(file) !== file) unsafe();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const current = fstatSync(fd);
        if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) unsafe();
        const bytes = readFileSync(fd);
        const text = bytes.toString('utf8');
        if (bytes.length !== stat.size || bytes.includes(0) || secretMarker.test(text) || credentialAssignment.test(text)) unsafe();
        return bytes;
    } finally { closeSync(fd); }
}

function fileChange(root, name, stat, tracked, budget) {
    if (!stat.isFile() || sensitiveName.test(name)) unsafe();
    if (!tracked && !allowedNewSource(name)) unsafe();
    if (stat.size > 8 * 1024 * 1024 || stat.size > budget.remaining) unsafe();
    const bytes = sourceBytes(path.join(root, name), stat);
    budget.remaining -= bytes.length;
    return {name, mode: stat.mode & 0o100 ? '100755' : '100644', bytes};
}

function changedNames(root, paths) {
    const status = git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
        '--ignore-submodules=none', '--', ...paths]);
    const names = new Set();
    for (const record of status.split('\0').filter(Boolean)) {
        if (/^(?:DD|AA|U.|.U)/.test(record)) unsafe();
        names.add(safePath(record.slice(3)));
    }
    return [...names].sort();
}

function trackedFiles(root, head, paths) {
    const entries = git(root, ['ls-tree', '-rz', head, '--', ...paths]).split('\0').filter(Boolean);
    return new Map(entries.map(entry => {
        const [info, name] = entry.split('\t');
        const [mode, , oid] = info.split(' ');
        return [name, {mode, oid}];
    }));
}

function change(root, name, previous, budget) {
    const file = path.join(root, name);
    const stat = lstatSync(file, {throwIfNoEntry: false});
    if (!stat) return {name, mode: '0'};
    if (previous?.mode !== '160000') return fileChange(root, name, stat, previous, budget);
    if (!stat.isDirectory() || realpathSync(file) !== file) unsafe();
    return {name, mode: '160000', previous: previous.oid, repo: inspect(file, [], budget)};
}

function inspect(root, paths, budget = {remaining: 64 * 1024 * 1024}) {
    const metadata = lstatSync(path.join(root, '.git'), {throwIfNoEntry: false});
    if (!metadata || metadata.isSymbolicLink()) unsafe();
    const [head, tree, time] = git(root, ['show', '-s', '--no-show-signature', '--format=%H %T %ct', 'HEAD']).trim().split(' ');
    const names = changedNames(root, paths);
    const tracked = names.length ? trackedFiles(root, head, paths) : null;
    const changes = names.map(name => change(root, name, tracked.get(name), budget));
    const records = changes.map(({name, mode, bytes, repo}) => [name, mode, repo?.signature ?? (bytes && hash(bytes))]);
    return {root, head, tree, time, changes, signature: hash(JSON.stringify([head, records]))};
}

// Build the entire tree from HEAD and the reviewed bytes, never from the user's index.
function writeTree(repo, entries) {
    const directory = mkdtempSync(path.join(tmpdir(), 'nestos-build-index-'));
    const env = {GIT_INDEX_FILE: path.join(directory, 'index')};
    try {
        git(repo.root, ['read-tree', repo.head], {env});
        git(repo.root, ['update-index', '-z', '--index-info'], {env, input: entries.join('')});
        return git(repo.root, ['write-tree'], {env}).trim();
    } finally { rmSync(directory, {recursive: true, force: true}); }
}

function writeCommit(repo, tree) {
    const env = {};
    for (const role of ['AUTHOR', 'COMMITTER']) {
        env['GIT_' + role + '_NAME'] = 'NestOS Build';
        env['GIT_' + role + '_EMAIL'] = 'build@nestos.invalid';
        env['GIT_' + role + '_DATE'] = '@' + repo.time + ' +0000';
    }
    return git(repo.root, ['commit-tree', tree, '-p', repo.head, '-m', 'NestOS local build source snapshot'], {env}).trim();
}

function materialize(repo, links, prefix = '') {
    if (!repo.changes.length) return repo.head;
    const entries = repo.changes.map(({name, mode, previous, repo: child, bytes}) => {
        let oid = '0'.repeat(repo.head.length);
        if (child) {
            const relative = prefix + name;
            oid = materialize(child, links, relative + '/');
            if (oid !== previous) links.push({path: relative, head: child.head, commit: oid, dirty: oid !== child.head});
        } else if (bytes) oid = git(repo.root, ['hash-object', '-w', '--stdin'], {input: bytes}).trim();
        return mode + ' ' + oid + '\t' + name + '\0';
    });
    const tree = writeTree(repo, entries);
    return tree === repo.tree ? repo.head : writeCommit(repo, tree);
}

/** Create local Git objects only. The caller protects the verified revision with build tags. */
export function captureBuildRevision(root, options = {}) {
    const paths = (options.paths ?? []).map(safePath);
    const directory = realpathSync(root);
    const repo = inspect(directory, paths);
    const {head, signature} = repo;
    const links = [], commit = materialize(repo, links);
    return {head, commit, dirty: commit !== head, links, check() {
        if (inspect(directory, paths).signature !== signature) throw failure('BUILD_SOURCE_CHANGED');
    }};
}

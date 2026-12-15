import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {assertBuildSources} from './build-checkout.mjs';

const targets = ['workspace', 'libs', 'npm', 'httpd', 'cells', 'vmm', 'cli', 'tauri', 'codemcp',
    'sp-searchc', 'anki-cli', 'deb-all', 'deb-httpd', 'deb-cells', 'deb-vmm'];
export const cargoProjects = Object.freeze({'sp-searchc':'mcp/sp-searchc','anki-cli':'tools/anki-cli'});
const schema = 'nestos.build/1';
const fail = code => Object.assign(new Error(code), {code});

function git(root, args, input) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(env, {GIT_COMMITTER_NAME:'NestOS Build', GIT_COMMITTER_EMAIL:'build@nestos.local',
        GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1'});
    const result = spawnSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args],
        {encoding: 'utf8', input, env, timeout: 15000});
    if (result.status !== 0) throw fail('BUILD_TAG_GIT_FAILED');
    return result.stdout.trim();
}

export function buildTagName(target, version) {
    if (!targets.includes(target) || typeof version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.+_~-]{0,180}$/.test(version))
        throw fail('BUILD_TAG_INVALID');
    const suffix = version.replaceAll('~', '%7E').replace(/\.(?=\.|lock$|$)/g, '%2E');
    return `build/${target}/${suffix}`;
}

function tagObject(root, name) {
    const ref = 'refs/tags/' + name;
    const row = git(root, ['for-each-ref', '--format=%(objecttype) %(objectname) %(refname)', ref])
        .split('\n').find(line => line.split(' ')[2] === ref);
    if (!row) return;
    if (!row.startsWith('tag ')) throw fail('BUILD_TAG_CONFLICT');
    return row.split(' ')[1];
}

export function readBuildTag(root, name) {
    if (!/^build\/[a-z-]+\/[A-Za-z0-9+%_.-]+$/.test(name)) throw fail('BUILD_TAG_INVALID');
    const oid = tagObject(root, name);
    if (!oid) throw fail('BUILD_TAG_MISSING');
    const raw = git(root, ['cat-file', 'tag', oid]);
    const commit = git(root, ['rev-parse', '--verify', oid + '^{commit}']);
    let info;
    try { info = JSON.parse(raw.slice(raw.indexOf('\n\n') + 2)); } catch { throw fail('BUILD_TAG_CONFLICT'); }
    if (info?.schema !== schema || info.commit !== commit || buildTagName(info.target, info.version) !== name)
        throw fail('BUILD_TAG_CONFLICT');
    return info;
}

export function assertTagAvailable(root, target, version, commit) {
    const name = buildTagName(target, version);
    if (!tagObject(root, name)) return false;
    if (readBuildTag(root, name).commit !== commit) throw fail('BUILD_TAG_CONFLICT');
    return true;
}

function createTag(root, name, record) {
    const {target, version, commit} = record;
    if (assertTagAvailable(root, target, version, commit)) return 'reused';
    try {
        git(root, ['tag', '--no-sign', '-a', '--cleanup=verbatim', '-F', '-', name, commit], JSON.stringify(record) + '\n');
    } catch (error) {
        if (assertTagAvailable(root, target, version, commit)) return 'reused';
        throw error;
    }
    return 'created';
}

/** Publish the parent reference last, after any uncommitted submodule snapshots are pinned. */
export function recordBuildTag(root, revision, target, version, metadata = {}) {
    const name = buildTagName(target, version);
    const {commit, head = commit, links = []} = revision;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw fail('BUILD_TAG_INVALID');
    revision.check?.();
    assertTagAvailable(root, target, version, commit);
    const record = {...metadata, schema, target, version, commit, head, node: process.version,
        platform: process.platform, arch:process.arch};
    for (const link of links) {
        createTag(path.join(root, link.path), name, {...record, commit:link.commit, head:link.head ?? link.commit});
    }
    const result = createTag(root, name, record);
    console.log(JSON.stringify({operation:'build.tag', result, tag:name, commit, dirty:commit !== head}));
    return name;
}

export function canRebuild(root, target, version, digest) {
    try {
        const info = readBuildTag(root, buildTagName(target, version));
        const expected = info.sha256 ?? (info.recovered && info.packages?.[0]?.sha256);
        if (digest && expected !== digest) return false;
        assertBuildSources(root, info.commit);
        return info.target === target && info.version === version;
    } catch { return false; }
}

export function workspaceVersion(root, revision) {
    const {version} = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    return version + '-' + revision.commit.slice(0, 12);
}

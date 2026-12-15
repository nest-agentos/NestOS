import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, readSync,
    renameSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {acquireBuildLock} from './httpd-build-cache.mjs';

const cacheKey = /^[0-9a-f]{64}$/;
const debName = /^nestos-(httpd|cells|vmm)_(\d[0-9A-Za-z.+~]*)_amd64\.deb$/;
const debTarget = /^deb-(httpd|cells|vmm)$/;
const currentFile = (target, version) => `nestos-${target.slice(4)}_${version}_amd64.deb`;
const stat = file => lstatSync(file, {throwIfNoEntry: false});
const isDirectory = file => stat(file)?.isDirectory() === true;
const regular = info => info?.isFile() && info.nlink === 1;
const invalid = code => Object.assign(new Error(code), {code});

// pnpm hard links can be shared with the live workspace or another cache generation.
function cacheBytes(directory, seen = new Map()) {
    let bytes = 0;
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) bytes += cacheBytes(file, seen);
        if (!entry.isFile()) continue;
        const info = stat(file);
        if (info.nlink === 1) bytes += info.size;
        else {
            const key = `${info.dev}:${info.ino}`, count = (seen.get(key) ?? 0) + 1;
            seen.set(key, count);
            if (count === info.nlink) bytes += info.size;
        }
    }
    return bytes;
}

// The caller holds the HTTP build lock. Nothing outside dependencies is eligible.
function pruneDependencies(releases, keep, result) {
    const valid = key => typeof key === 'string' && cacheKey.test(key);
    if (!releases || !Array.isArray(keep) || !keep.length || !keep.every(valid)) return;
    const cache = path.join(releases, '.build-cache'), directory = path.join(cache, 'dependencies');
    if (![releases, cache, directory].every(isDirectory)) return;
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
        if (!entry.isDirectory() || !cacheKey.test(entry.name) || keep.includes(entry.name)) continue;
        const old = path.join(directory, entry.name);
        const bytes = cacheBytes(old);
        rmSync(old, {recursive: true});
        result.removed++;
        result.bytes += bytes;
    }
}

function sha256(file) {
    const hash = createHash('sha256'), block = Buffer.allocUnsafe(1024 * 1024);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        for (let n; (n = readSync(fd, block)) > 0;) hash.update(block.subarray(0, n));
        return hash.digest('hex');
    } finally {closeSync(fd);}
}

function checksumRows(original, name) {
    const rows = original.split(/(?<=\n)/);
    const matches = rows.filter(line => line.trimEnd().endsWith(' ' + name) || line.trimEnd().endsWith('*' + name));
    if (!matches.length) return {remaining: original};
    if (matches.length > 1) return;
    const row = matches[0], expected = row.match(/^([0-9a-f]{64}) [ *](.+?)(?:\r?\n)?$/);
    if (expected?.[2] !== name) return;
    return {expected: expected[1], remaining: rows.filter(line => line !== row).join('')};
}

function packageInfo(directory, name, version) {
    const file = path.join(directory, name), sums = path.join(directory, 'SHA256SUMS-' + version);
    const info = stat(file), manifest = stat(sums);
    if (!regular(info) || !regular(manifest)) return;
    const original = readFileSync(sums, 'latin1'), rows = checksumRows(original, name);
    if (!rows?.expected || sha256(file) !== rows.expected) return;
    return {file, sums, original, remaining: rows.remaining, info, manifest, sha256:rows.expected};
}

function replaceSums(file, content, mode) {
    if (!content) return unlinkSync(file);
    const temporary = file + '.tmp-' + randomUUID();
    try {
        writeFileSync(temporary, content, {flag: 'wx', encoding: 'latin1', mode: mode & 0o777, flush: true});
        renameSync(temporary, file);
    } finally {rmSync(temporary, {force: true});}
}

function unchanged(file, previous) {
    const current = stat(file);
    return regular(current) && current.dev === previous.dev && current.ino === previous.ino
        && current.size === previous.size && current.ctimeMs === previous.ctimeMs;
}

function stillVerified(pkg) {
    return unchanged(pkg.file, pkg.info) && unchanged(pkg.sums, pkg.manifest);
}

function debPaths(root, target, version) {
    if (!debTarget.test(target)) throw invalid('DEB_PACKAGE_TARGET_INVALID');
    const name = currentFile(target, version);
    if (typeof version !== 'string' || !debName.test(name)) throw invalid('DEB_PACKAGE_VERSION_INVALID');
    const release = path.join(root, 'release'), directory = path.join(release, 'deb');
    if (![release, directory].every(isDirectory)) throw invalid('DEB_RELEASE_DIRECTORY_INVALID');
    return {directory, name};
}

/** Never overwrite an existing version if either its checksum or its source receipt changed. */
export function publishedDeb(root, target, version, canRebuild) {
    const {directory,name} = debPaths(root,target,version);
    if (!stat(path.join(directory,name))) return;
    const previous = packageInfo(directory,name,version);
    if (!previous || !canRebuild(target,version,previous.sha256) || !stillVerified(previous))
        throw invalid('DEB_EXISTING_PACKAGE_CONFLICT');
    return previous.sha256;
}

/** The packager holds the release/deb build lock through rename and checksum publication. */
export function recordDebChecksum(root, target, version) {
    const {directory, name} = debPaths(root, target, version);
    const file = path.join(directory, name), sums = path.join(directory, 'SHA256SUMS-' + version);
    const info = stat(file), manifest = stat(sums);
    if (!regular(info) || (manifest && !regular(manifest))) throw invalid('DEB_RELEASE_FILE_INVALID');
    const original = manifest ? readFileSync(sums, 'latin1') : '';
    const rows = checksumRows(original, name);
    if (!rows) throw invalid('DEB_CHECKSUM_AMBIGUOUS');
    const digest = sha256(file);
    if (!unchanged(file, info)) throw invalid('DEB_RELEASE_FILE_CHANGED');
    if (manifest ? !unchanged(sums, manifest) : stat(sums)) throw invalid('DEB_CHECKSUM_CHANGED');
    if (rows.expected === digest) return digest;
    const separator = rows.remaining && !rows.remaining.endsWith('\n') ? '\n' : '';
    replaceSums(sums, rows.remaining + separator + digest + '  ' + name + '\n', manifest?.mode ?? 0o644);
    return digest;
}

function retirePackage(old, current, result) {
    if (!stillVerified(old) || !stillVerified(current)) return;
    // A missing checksum may leave an extra package, never a dangling checksum.
    replaceSums(old.sums, old.remaining, old.manifest.mode);
    try {unlinkSync(old.file);}
    catch (error) {
        replaceSums(old.sums, old.original, old.manifest.mode);
        throw error;
    }
    result.removed++;
    result.bytes += old.info.size;
}

function previousVersion(entry, target, version) {
    const match = entry.isFile() && entry.name.match(debName);
    if (!match || 'deb-' + match[1] !== target || match[2] === version) return;
    const comparison = spawnSync('dpkg', ['--compare-versions', match[2], 'lt', version], {stdio: 'ignore'});
    if (comparison.status === 0) return match[2];
}

function pruneDebs(root, {target, version, canRebuild, keep}, result) {
    if (typeof canRebuild !== 'function' || !Array.isArray(keep)) return;
    const {directory, name} = debPaths(root, target, version);
    if (stat(path.join(directory, 'lock'))) throw invalid('DEB_RETENTION_BUSY');
    const unlock = acquireBuildLock(directory);
    try {
        const current = packageInfo(directory, name, version);
        if (!current) throw invalid('DEB_CURRENT_UNVERIFIED');
        for (const entry of readdirSync(directory, {withFileTypes: true})) {
            const previous = previousVersion(entry, target, version);
            if (!previous || keep.includes(previous)) continue;
            const old = packageInfo(directory, entry.name, previous);
            if (old && canRebuild(target, previous, old.sha256) === true) retirePackage(old, current, result);
        }
    } finally {unlock();}
}

function newestPackages(directory) {
    const versions = new Map();
    for (const entry of readdirSync(directory, {withFileTypes:true})) {
        const match = entry.isFile() && entry.name.match(debName);
        if (!match) continue;
        const target = 'deb-' + match[1], version = match[2], current = versions.get(target);
        if (!current || spawnSync('dpkg',['--compare-versions',version,'gt',current],{stdio:'ignore'}).status === 0)
            versions.set(target,version);
    }
    return versions;
}

// A workspace build may follow an interrupted packaging run. Require a verifiable successor as well.
export async function pruneWorkspaceBackups(root, canRebuild) {
    const directory = path.join(root,'release/deb');
    if (!isDirectory(path.dirname(directory)) || !isDirectory(directory)) return;
    if (stat(path.join(directory,'.build-cache/lock'))) return;
    try {
        for (const [target,version] of newestPackages(directory)) {
            const newest = packageInfo(directory,currentFile(target,version),version);
            if (!newest || !canRebuild(target,version,newest.sha256)) continue;
            await pruneBuildBackups(root,{target,version,canRebuild});
        }
    } catch (error) {
        console.warn(JSON.stringify({operation:'build.retention',target:'workspace',stage:'scan',
            result:'failed',code:error.code ?? 'BUILD_RETENTION_FAILED'}));
    }
}

/** Called only after successful builds. A cleanup failure must not undo a published build. */
export async function pruneBuildBackups(root, {target, version, releases, keep = [], canRebuild}) {
    const result = {removed: 0, bytes: 0};
    const operationId = randomUUID(), started = Date.now();
    try {
        if (target === 'httpd') pruneDependencies(releases, keep, result);
        else if (debTarget.test(target)) pruneDebs(root, {target, version, canRebuild, keep}, result);
        else return result;
        console.info(JSON.stringify({operation: 'build.retention', operationId, target, stage: 'prune',
            result: 'success', ...result, durationMs: Date.now() - started}));
    } catch (error) {
        console.warn(JSON.stringify({operation: 'build.retention', operationId, target, stage: 'prune',
            result: 'failed', code: error.code ?? 'BUILD_RETENTION_FAILED', ...result, durationMs: Date.now() - started}));
    }
    return result;
}

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
    renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {acquireBuildLock} from '../httpd-build-cache.mjs';
import {pruneBuildBackups, pruneWorkspaceBackups, publishedDeb, recordDebChecksum} from '../build-retention.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const empty = {removed: 0, bytes: 0};
const read = file => readFileSync(file, 'utf8');
const current = '0.5.3+20261215.100000';
const previous = '0.5.3+20261214.100000';

function fixture(t) {
    const root = mkdtempSync(path.join(tmpdir(), 'nestos-retention-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const releases = path.join(root, 'shared-httpd'), cache = path.join(releases, '.build-cache/dependencies');
    const deb = path.join(root, 'release/deb');
    mkdirSync(cache, {recursive: true});
    mkdirSync(deb, {recursive: true});
    const sums = version => path.join(deb, 'SHA256SUMS-' + version);
    const name = (kind, version) => path.join(deb, `nestos-${kind}_${version}_amd64.deb`);
    const pack = (kind, version, data = 'package') => {
        const file = name(kind, version);
        writeFileSync(file, data);
        const unlock = acquireBuildLock(deb);
        try {assert.equal(recordDebChecksum(root, 'deb-' + kind, version), digest(data));}
        finally {unlock();}
        return file;
    };
    const prune = (opts = {}) => pruneBuildBackups(root, {target: 'deb-httpd', version: current,
        canRebuild: () => true, ...opts});
    const http = keep => pruneBuildBackups(root, {target: 'httpd', releases, keep});
    return {root, releases, cache, deb, sums, name, pack, prune, http};
}

test('a repeat build reuses the original verified package and detects replacement', t => {
    const {root,pack} = fixture(t);
    const verify = () => publishedDeb(root,'deb-cells',current,(_kind,_version,sha) => sha === digest('first'));
    assert.equal(verify(),undefined);
    const file = pack('cells',current,'first');
    assert.equal(verify(),digest('first'));
    writeFileSync(file,'changed');
    assert.throws(verify,{code:'DEB_EXISTING_PACKAGE_CONFLICT'});
    pack('cells',current,'changed');
    assert.throws(verify,{code:'DEB_EXISTING_PACKAGE_CONFLICT'});
});

test('HTTP removes only superseded dependency directories and never follows links', async t => {
    const {cache, releases, root, http} = fixture(t);
    const active = digest('active'), extra = digest('extra'), old = digest('old');
    const preserved = [active, extra, 'a'.repeat(63), 'F'.repeat(64), '.temporary'];
    for (const key of [...preserved, old]) mkdirSync(path.join(cache, key));
    const outside = path.join(root, 'unrelated');
    writeFileSync(outside, 'outside');
    writeFileSync(path.join(cache, old, 'file'), '12345');
    linkSync(path.join(cache, old, 'file'), path.join(cache, old, 'second'));
    linkSync(outside, path.join(cache, old, 'shared'));
    symlinkSync(root, path.join(cache, old, 'nested-link'));
    symlinkSync(root, path.join(cache, digest('linked')));
    writeFileSync(path.join(cache, digest('regular')), 'file');
    const protectedFiles = ['current.json', '.pending-acceptance/candidate', 'deployed/release.json', 'snapshots/' + old];
    for (const key of protectedFiles) {
        mkdirSync(path.dirname(path.join(releases, key)), {recursive: true});
        writeFileSync(path.join(releases, key), key);
    }
    assert.deepEqual(await http([active, extra]), {removed: 1, bytes: 5});
    assert.deepEqual(await http([active, extra]), empty);
    assert.equal(existsSync(path.join(cache, old)), false);
    for (const key of preserved) assert.ok(existsSync(path.join(cache, key)));
    assert.ok(lstatSync(path.join(cache, digest('linked'))).isSymbolicLink());
    assert.equal(read(path.join(cache, digest('regular'))), 'file');
    assert.equal(read(outside), 'outside');
    for (const key of protectedFiles) assert.equal(read(path.join(releases, key)), key);
});

test('HTTP refuses an empty or malformed keep list and a redirected cache', async t => {
    const {root, cache, http} = fixture(t);
    const key = digest('old'), other = path.join(root, 'other');
    mkdirSync(path.join(cache, key));
    for (const keep of [undefined, [], ['x'], [[key]], [key, '../']]) assert.deepEqual(await http(keep), empty);
    renameSync(cache, other);
    symlinkSync(other, cache);
    assert.deepEqual(await http([digest('active')]), empty);
    assert.ok(existsSync(path.join(other, key)));
});

test('Debian checksum publication is idempotent and updates only the corresponding row', t => {
    const {pack, sums, root} = fixture(t);
    const cells = pack('cells', current, 'cells');
    pack('httpd', current, 'first');
    const first = read(sums(current));
    pack('httpd', current, 'first');
    assert.equal(read(sums(current)), first);
    const rebuilt = pack('httpd', current, 'second');
    const text = read(sums(current));
    assert.equal(text, digest('cells') + '  ' + path.basename(cells) + '\n' +
        digest('second') + '  ' + path.basename(rebuilt) + '\n');
    writeFileSync(sums(current), text + text);
    assert.throws(() => recordDebChecksum(root, 'deb-cells', current), /DEB_CHECKSUM_AMBIGUOUS/);
    assert.equal(read(sums(current)), text + text);
    assert.throws(() => recordDebChecksum(root, 'deb-../', current), /DEB_PACKAGE_TARGET_INVALID/);
    assert.throws(() => recordDebChecksum(root, 'deb-cells', '../'), /DEB_PACKAGE_VERSION_INVALID/);
});

test('only older, same-package, tagged and verified Debian copies are retired', async t => {
    const {pack, sums, prune} = fixture(t);
    const selected = pack('httpd', current);
    const cells = pack('cells', previous);
    const otherRow = read(sums(previous));
    const old = pack('httpd', previous, '12345');
    const untagged = pack('httpd', '0.5.2');
    const kept = pack('httpd', '0.5.1');
    const future = pack('httpd', '0.5.10');
    const currentRows = read(sums(current));
    const seen = [];
    const run = () => prune({keep: ['0.5.1'], canRebuild: (target, version) => {
        assert.equal(target, 'deb-httpd');
        seen.push(version);
        return version === previous;
    }});
    assert.deepEqual(await run(), {removed: 1, bytes: 5});
    assert.deepEqual(seen.sort(), ['0.5.2', previous]);
    assert.deepEqual(await run(), empty);
    assert.equal(existsSync(old), false);
    for (const file of [selected, cells, untagged, kept, future]) assert.ok(existsSync(file));
    assert.equal(read(sums(previous)), otherRow);
    assert.equal(read(sums(current)), currentRows);
});

test('Debian ordering respects prereleases, leaves newer and equal versions and removes empty sums', async t => {
    const {pack, sums, prune} = fixture(t);
    const older = pack('vmm', '1.2~rc1');
    const same = pack('vmm', '1.02');
    const future = pack('vmm', '1.10');
    pack('vmm', '1.2');
    assert.equal((await prune({target: 'deb-vmm', version: '1.2'})).removed, 1);
    assert.ok(!existsSync(older) && !existsSync(sums('1.2~rc1')));
    assert.ok(existsSync(same) && existsSync(future));
});

test('incomplete current builds, failed tag lookups and concurrent publication do not remove a backup', async t => {
    const {pack, sums, prune, deb} = fixture(t);
    const old = pack('httpd', previous);
    assert.deepEqual(await prune(), empty);
    const selected = pack('httpd', current);
    writeFileSync(selected, 'changed');
    assert.deepEqual(await prune(), empty);
    pack('httpd', current);
    const unlock = acquireBuildLock(deb);
    try {assert.deepEqual(await prune(), empty);}
    finally {unlock();}
    for (const canRebuild of [undefined, () => 'yes', () => {throw new Error('tag check failed');}]) {
        assert.deepEqual(await prune({canRebuild}), empty);
    }
    assert.ok(existsSync(old) && existsSync(sums(previous)));
    assert.equal((await prune()).removed, 1);
});

test('malformed, absent or ambiguous sums and invalid file types are never pruned', async t => {
    const {pack, sums, name, prune, deb, root} = fixture(t);
    const outside = path.join(root, 'external');
    writeFileSync(outside, 'package');
    pack('cells', current);
    writeFileSync(pack('cells', '1'), 'changed');
    pack('cells', '2'); unlinkSync(sums('2'));
    pack('cells', '3'); writeFileSync(sums('3'), read(sums('3')).repeat(2));
    pack('cells', '4'); writeFileSync(sums('4'), 'bad\n');
    pack('cells', '5'); unlinkSync(sums('5')); symlinkSync(outside, sums('5'));
    for (const version of ['6', '7', '8']) unlinkSync(pack('cells', version));
    symlinkSync(outside, name('cells', '6'));
    mkdirSync(name('cells', '7'));
    linkSync(outside, name('cells', '8'));
    writeFileSync(name('cells', '8') + '.tmp', 'unfinished');
    const files = readdirSync(deb);
    assert.deepEqual(await prune({target: 'deb-cells', version: '9'}), empty);
    pack('cells', '9');
    assert.deepEqual(await prune({target: 'deb-cells', version: '9', keep: [current]}), empty);
    for (const file of files) assert.ok(existsSync(path.join(deb, file)));
    assert.equal(read(outside), 'package');
});

test('a replacement during the rebuild check is not deleted', async t => {
    const {pack, prune, sums} = fixture(t);
    pack('httpd', current);
    const old = pack('httpd', previous);
    const original = read(sums(previous));
    assert.deepEqual(await prune({canRebuild: () => {
        renameSync(old, old + '.bak');
        writeFileSync(old, 'other');
        return true;
    }}), empty);
    assert.equal(read(old), 'other');
    assert.equal(read(sums(previous)), original);
});

test('a changed current checksum and a redirected package root block retirement', async t => {
    const {pack, prune, sums, root, deb} = fixture(t);
    pack('httpd', current);
    const old = pack('httpd', previous);
    assert.deepEqual(await prune({canRebuild: () => {
        writeFileSync(sums(current), 'changed');
        return true;
    }}), empty);
    assert.equal(read(old), 'package');
    writeFileSync(sums(current), digest('package') + '  nestos-httpd_' + current + '_amd64.deb\n');
    const moved = path.join(root, 'external');
    renameSync(deb, moved);
    symlinkSync(moved, deb);
    assert.deepEqual(await prune(), empty);
    assert.throws(() => recordDebChecksum(root, 'deb-httpd', current), /DEB_RELEASE_DIRECTORY_INVALID/);
    assert.equal(read(old), 'package');
});

test('removing one checksum preserves other rows verbatim across line endings', async t => {
    const {pack, sums, prune} = fixture(t);
    pack('cells', current);
    const old = pack('cells', previous);
    const first = digest('vmm') + '  nestos-vmm_' + previous + '_amd64.deb\r\n';
    const last = digest('httpd') + '  nestos-httpd_' + previous + '_amd64.deb';
    writeFileSync(sums(previous), first + digest('package') + ' *' + path.basename(old) + '\r\n' + last);
    assert.deepEqual(await prune({target: 'deb-cells'}), {removed: 1, bytes: 7});
    assert.equal(read(sums(previous)), first + last);
});

test('workspace sweep keeps the newest verified package per component and skips unverified successors', async t => {
    const {root,pack,deb} = fixture(t);
    const oldest = pack('cells','1.1','old'), newest = pack('cells','1.10','successor');
    const middle = pack('cells','1.9','user-modified'), different = pack('vmm','1.0','old');
    const untagged = pack('vmm','1.1','untagged');
    const prune = () => pruneWorkspaceBackups(root, (_target, _version, sha) =>
        [digest('old'),digest('successor')].includes(sha));
    const unlock = acquireBuildLock(path.join(deb,'.build-cache'));
    try {await prune(); assert.ok(existsSync(oldest));} finally {unlock();}
    await prune();
    assert.ok(!existsSync(oldest));
    for (const file of [newest,middle,different,untagged]) assert.ok(existsSync(file));
});

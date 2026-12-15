import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
    realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {collectRebuild} from '../rebuild-output.mjs';

const version = '0.5.3+20261215.084709';
const kinds = ['httpd', 'cells', 'vmm'];
const invalid = {code: 'BUILD_REBUILD_INVALID_OUTPUT'};
const debTools = {skip: ['dpkg-deb', 'sha256sum'].some(tool =>
    spawnSync(tool, ['--version'], {stdio: 'ignore'}).status !== 0) && 'Requires dpkg-deb and sha256sum'};

function fixture(t) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'nestos-rebuild-')));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const source = path.join(root, 'checkout'), deb = path.join(source, 'release/deb');
    mkdirSync(deb, {recursive: true});
    const collect = (target, verifyOnly = false) => collectRebuild(root, source, {target, version}, verifyOnly);
    return {root, source, deb, collect};
}

function buildPackage({root, deb}, kind, overrides = {}) {
    const stage = mkdtempSync(path.join(root, 'stage-')), name = 'nestos-' + kind;
    const control = path.join(stage, 'DEBIAN'), payload = path.join(stage, 'usr/share', name);
    mkdirSync(control);
    chmodSync(control, 0o755);
    mkdirSync(payload, {recursive: true});
    const fields = {Package: name, Version: version, Architecture: 'amd64',
        Maintainer: 'NestOS Test <test@example.test>', Description: 'Rebuild fixture', ...overrides};
    writeFileSync(path.join(control, 'control'), Object.entries(fields).map(([k, v]) => k + ': ' + v + '\n').join(''));
    writeFileSync(path.join(payload, 'fixture'), kind);
    const file = name + '_' + version + '_amd64.deb', full = path.join(deb, file);
    execFileSync('dpkg-deb', ['--build', '--root-owner-group', '-Znone', stage, full], {stdio: 'pipe'});
    const bytes = readFileSync(full), line = createHash('sha256').update(bytes).digest('hex') + '  ' + file;
    return {file, bytes, line};
}

test('deb-all verifies all three real package archives without publishing in verify-only mode', debTools, async t => {
    const f = fixture(t);
    const packages = kinds.map(kind => buildPackage(f, kind));
    const expected = {verifyOnly: true, count: 3, sums: packages.map(row => row.line)};
    assert.deepEqual(await f.collect('deb-all', true), expected);
    assert.deepEqual(await f.collect('deb-cells', true), {verifyOnly: true, count: 1, sums: [packages[1].line]});
    assert.ok(!existsSync(path.join(f.root, 'release')));
    assert.deepEqual(readdirSync(f.deb).sort(), packages.map(row => row.file).sort());
});

test('repeated deb-all publication writes independent outputs and exact checksum rows', debTools, async t => {
    const f = fixture(t);
    const packages = kinds.map(kind => buildPackage(f, kind)), sums = packages.map(row => row.line);
    const parent = path.join(f.root, 'release/rebuilt/deb-all');
    const first = await f.collect('deb-all');
    const marker = path.join(first.output, 'keep');
    writeFileSync(marker, 'prior output');
    const second = await f.collect('deb-all');
    assert.notEqual(first.output, second.output);
    assert.equal(readFileSync(marker, 'utf8'), 'prior output');
    assert.ok(!existsSync(path.join(second.output, 'keep')));
    for (const result of [first, second]) {
        assert.equal(path.dirname(result.output), parent);
        assert.ok(path.basename(result.output).startsWith(version + '-'));
        assert.equal(result.count, 3);
        assert.deepEqual(result.sums, sums);
        assert.equal(readFileSync(path.join(result.output, 'SHA256SUMS'), 'utf8'), sums.join('\n') + '\n');
        for (const {file, bytes} of packages) assert.deepEqual(readFileSync(path.join(result.output, file)), bytes);
    }
    assert.equal(readdirSync(parent).length, 2);
});

test('a plausible filename cannot hide the wrong package, version or architecture', debTools, async t => {
    const f = fixture(t);
    buildPackage(f, 'httpd');
    buildPackage(f, 'cells');
    for (const fields of [{Package: 'other-package'}, {Version: '0.5.2'}, {Architecture: 'arm64'}]) {
        buildPackage(f, 'vmm', fields);
        await assert.rejects(f.collect('deb-all'), invalid);
        await assert.rejects(f.collect('deb-vmm', true), invalid);
        assert.ok(!existsSync(path.join(f.root, 'release')));
    }
});

test('a package with valid control metadata and missing payload fails verification', debTools, async t => {
    const f = fixture(t), {file, bytes} = buildPackage(f, 'cells');
    const full = path.join(f.deb, file), payload = bytes.indexOf('data.tar');
    assert.ok(payload > 0);
    writeFileSync(full, bytes.subarray(0, payload));
    assert.equal(execFileSync('dpkg-deb', ['--field', full, 'Package'], {encoding: 'utf8'}).trim(), 'nestos-cells');
    await assert.rejects(f.collect('deb-cells', true));
    assert.ok(!existsSync(path.join(f.root, 'release')));
});

test('output directories redirected outside the checkout are rejected before copying', async t => {
    const f = fixture(t), parent = path.join(f.source, 'apps/cli');
    mkdirSync(parent, {recursive: true});
    symlinkSync(f.root, path.join(parent, 'dist'), 'dir');
    await assert.rejects(f.collect('cli', true), invalid);
    await assert.rejects(f.collect('cli'), invalid);
    assert.ok(!existsSync(path.join(f.root, 'release')));
});

test('a copy failure removes its own partial staging directory and preserves previous output', async t => {
    const f = fixture(t), dist = path.join(f.source, 'apps/cli/dist');
    const parent = path.join(dist, 'release/rebuilt/cli'), prior = path.join(parent, 'prior');
    mkdirSync(prior, {recursive: true});
    writeFileSync(path.join(prior, 'cli.js'), 'first');
    // A destination inside dist forces cpSync to fail after mkdtemp, even when running as root.
    await assert.rejects(collectRebuild(dist, f.source, {target: 'cli', version}, false), {code: 'ERR_FS_CP_EINVAL'});
    assert.deepEqual(readdirSync(parent), ['prior']);
    assert.equal(readFileSync(path.join(prior, 'cli.js'), 'utf8'), 'first');
});

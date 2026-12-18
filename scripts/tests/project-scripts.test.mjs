import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const script = name => fileURLToPath(new URL('../' + name, import.meta.url));

test('deployment requires a target, operation ID and current version', () => {
    for (const args of [[], ['target'], ['target', 'operation']])
        assert.equal(spawnSync('bash', [script('deploy.sh'), ...args]).status, 64);
});

test('build receipt matches the version and actual manifest and cannot overwrite an artifact', t => {
    const cwd = mkdtempSync(join(tmpdir(), 'project-build-'));
    t.after(() => rmSync(cwd, {recursive: true, force: true}));
    const version = '20261218T030634-abcdef01-dirty';
    const path = 'release/httpd/' + version + '/release.json';
    mkdirSync(join(cwd, 'release/httpd', version), {recursive: true});
    writeFileSync(join(cwd, path), '{}');
    const sha256 = createHash('sha256').update('{}').digest('hex');
    const run = evidence => spawnSync(process.execPath, [script('project-build-receipt.mjs')], {
        cwd, env: {CODEMCP_OUTPUT_DIR: cwd}, encoding: 'utf8',
        input: JSON.stringify({operation:'httpd.build', result:'success', version, evidence}),
    });
    assert.match(run({path, sha256:'bad'}).stderr, /PROJECT_BUILD_DIGEST_MISMATCH/);
    assert.match(run({path:'../release.json', sha256}).stderr, /PROJECT_BUILD_PATH_MISMATCH/);
    assert.equal(run({path, sha256}).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'build.json'))), {version, path, sha256});
    assert.notEqual(run({path, sha256}).status, 0);
});

test('test script forwards the suite exit status', t => {
    const bin = mkdtempSync(join(tmpdir(), 'project-test-'));
    t.after(() => rmSync(bin, {recursive: true, force: true}));
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\n[ "$*" = test ] && exit 19\nexit 20\n', {mode: 0o700});
    const result = spawnSync('bash', [script('test.sh')], {env:{PATH:bin + ':/usr/bin:/bin'}});
    assert.equal(result.status, 19);
});

test('sandbox builds use the offline workspace cache and preserve pnpm failures', t => {
    const bin = mkdtempSync(join(tmpdir(), 'project-offline-'));
    t.after(() => rmSync(bin, {recursive: true, force: true}));
    writeFileSync(join(bin, 'pnpm'), [
        '#!/bin/sh',
        '[ "$XDG_CACHE_HOME" = "$PWD/.cache" ] || exit 21',
        '[ "$NODE_OPTIONS" = "--max-old-space-size=2304" ] || exit 22',
        '[ "$*" = "httpd:build --no-activate --receipt" ] || exit 23',
        '[ "$NESTOS_BUILD_CONCURRENCY" = 1 ] || exit 25',
        'exit 24',
    ].join('\n'), {mode: 0o700});
    const env = {PATH:bin + ':/usr/bin:/bin', CODEMCP_OUTPUT_DIR:bin};
    assert.equal(spawnSync('bash', [script('build.sh')], {env}).status, 24);
});

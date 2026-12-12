import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, readlinkSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {compilerCache} from '../httpd-module-cache.mjs';
import {deployProduction} from '../httpd-production-cache.mjs';

function directory(t) {
    const dir = mkdtempSync(path.join(tmpdir(), 'httpd-module-cache-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    return dir;
}

function compiler(root, context = 'a') {
    const calls = [];
    const transform = async (code, id) => {calls.push(id); return {code: code + '!', map: null};};
    const esbuild = {name: 'vite:esbuild', transform};
    const chunks = {name: 'vite:esbuild-transpile', renderChunk: {handler: transform}};
    compilerCache({directory: root, context}).configResolved({plugins: [esbuild, chunks]});
    return {calls, transform: esbuild.transform, render: chunks.renderChunk.handler};
}

test('only changed modules and chunks are transformed across builds; config changes invalidate both', async t => {
    const root = directory(t), chunk = {fileName: 'index.js'};
    for (const [context, input, count] of [['a','a',3], ['a','b',1], ['b','b',3]]) {
        const build = compiler(root, context);
        assert.equal((await build.transform(input, '/a.ts')).code, input + '!');
        await build.transform('shared', '/shared.ts');
        await build.render('stable', chunk, {format: 'es'});
        assert.equal(build.calls.length, count);
    }
});

test('corruption recompiles a module and virtual modules always use the original hook', async t => {
    const root = directory(t);
    await compiler(root).transform('a', '/a.ts');
    writeFileSync(path.join(root, readdirSync(root)[0]), 'incomplete');
    const build = compiler(root);
    await build.transform('a', '/a.ts');
    for (let i = 0; i < 2; i++) await build.transform('q', '/a.ts?worker');
    assert.deepEqual(build.calls, ['/a.ts', '/a.ts?worker', '/a.ts?worker']);
});

function production(root) {
    const file = 'ui/app-shell/src/view.ts', pkg = 'ui/app-shell/package.json';
    const target = 'node_modules/.pnpm/@nestos+app-shell@file+ui+app-shell_peer/node_modules/@nestos/app-shell/src/view.ts';
    mkdirSync(path.join(root, 'ui/app-shell/src'), {recursive: true});
    writeFileSync(path.join(root, pkg), JSON.stringify({name:'@nestos/app-shell'}));
    const context = {cache: true, cacheDirectory: root, dependencyKey: 'a', inputs: [pkg, file]};
    let builds = 0, index = 0;
    return async (value, extra) => {
        const staging = path.join(root, 'version-' + index++);
        writeFileSync(path.join(root, file), value);
        await deployProduction({...context, ...extra}, root, staging, async () => {
            builds++;
            mkdirSync(path.dirname(path.join(staging, target)), {recursive: true});
            writeFileSync(path.join(staging, target), value);
            writeFileSync(path.join(staging, 'package.json'), '{}');
            symlinkSync('.pnpm', path.join(staging, 'node_modules/store'));
        });
        assert.equal(readlinkSync(path.join(staging, 'node_modules/store')), '.pnpm');
        assert.equal(readFileSync(path.join(staging, target), 'utf8'), value);
        return {builds, path: path.join(staging, target)};
    };
}

test('deploy refreshes changed workspace sources, isolates old releases and validates the archive', async t => {
    const root = directory(t), deploy = production(root);
    const first = await deploy('one');
    assert.equal((await deploy('two')).builds, 1);
    assert.equal(readFileSync(first.path, 'utf8'), 'one');
    writeFileSync(path.join(root, 'production/tree.tar'), 'corrupt');
    assert.equal((await deploy('three')).builds, 2);
    assert.equal((await deploy('three', {dependencyKey: 'b'})).builds, 3);
    assert.equal((await deploy('three', {cache: false})).builds, 4);
});

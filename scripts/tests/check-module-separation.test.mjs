import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtimeSpecifiers, separationErrors, moduleRole, directoryErrors, moduleSeparationPlugin } from '../check-module-separation.mjs';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'x1-module-boundary-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const add = (name, source) => {
        const group = name === 'app-core' ? 'backend' : ['app-contracts', 'app-transport'].includes(name) ? 'shared' : name === 'node-host' ? 'apps' : 'ui';
        const directory = join(root, group, name);
        mkdirSync(join(directory, 'src'), { recursive: true });
        writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@nestos/' + name, exports: { '.': './src/index.ts' } }));
        writeFileSync(join(directory, 'src/index.ts'), source);
    };
    return { root, add };
}

test('type-only dependencies are erased while re-exports, lazy and CommonJS loads are checked', () => {
    assert.deepEqual(runtimeSpecifiers("import type { Backend } from 'backend'; export type { X } from 'other'; type T = import('types').T;"), []);
    assert.deepEqual(runtimeSpecifiers("export { factory } from 'backend'; import('lazy'); require('node:fs');"), ['backend', 'lazy', 'node:fs']);
});

test('a frontend barrel cannot hide a backend dependency through shared contracts', t => {
    const { root, add } = fixture(t);
    add('app-shell', "export { run } from '@nestos/app-contracts';");
    add('app-contracts', "export { run } from '@nestos/app-core';");
    add('app-core', 'export function run() {}');
    const errors = separationErrors(root);
    assert.ok(errors.some(error => /frontend loads backend.*app-contracts.*app-core/.test(error)));
    assert.ok(errors.some(error => /shared loads backend/.test(error)));
});

test('backend cannot load UI and frontend cannot derive contracts from backend classes', t => {
    const { root, add } = fixture(t);
    add('app-shell', "import type { Runtime } from '@nestos/app-core'; export const ui = 1;");
    add('app-core', "export interface Runtime {} export const load = () => import('@nestos/app-shell');");
    const errors = separationErrors(root);
    assert.ok(errors.some(error => error.startsWith('frontend references implementation contract')));
    assert.ok(errors.some(error => error.startsWith('backend loads frontend')));
});

test('domain contracts and codecs are shared while host factories and independent storage drivers are backend', () => {
    assert.equal(moduleRole('/repo/backend/app-core/src/contracts/backend.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/backend/app-core/src/host/application-client.ts', '/repo'), 'backend');
    assert.equal(moduleRole('/repo/backend/kernel-adapters/src/llm-management/config.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/vfsdriver-local/src/index.ts', '/repo'), 'backend');
    assert.equal(moduleRole('/repo/libraries/durable-kernel/src/application/kernel.ts', '/repo'), 'backend');
    assert.equal(moduleRole('/repo/libraries/durable-kernel/src/contracts.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/device-tty/src/contracts.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/device-tty/src/index.ts', '/repo'), 'backend');
    assert.equal(moduleRole('/repo/libraries/kanban/src/index.ts', '/repo'), 'backend');
    assert.equal(moduleRole('/repo/libraries/kanban-ui/src/index.ts', '/repo'), 'frontend');
    assert.equal(moduleRole('/repo/libraries/kanban/src/contracts/index.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/kanban/src/utils/random.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/driver-llm/src/types/provider.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/driver-llm/src/metering/meter.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/image-parser/src/processing.ts', '/repo'), 'shared');
    assert.equal(moduleRole('/repo/libraries/image-parser/src/processor.ts', '/repo'), 'frontend');
    assert.equal(moduleRole('/repo/tools/image-tools/src/node.ts', '/repo'), 'backend');
    assert.equal(moduleRole('/repo/tools/image-tools/src/browser.ts', '/repo'), 'host');
});

test('installed library artifacts retain frontend, backend and shared boundaries', () => {
    const base = '/repo/release/local-libraries/locks/id/node_modules/.pnpm/artifact/node_modules/@nestos';
    assert.equal(moduleRole(base + '/kanban-ui/dist/index.js', '/repo'), 'frontend');
    assert.equal(moduleRole(base + '/llm-ui/dist/llm-ui.js', '/repo'), 'frontend');
    assert.equal(moduleRole(base + '/vfs-core/dist/index.cjs', '/repo'), 'shared');
    assert.equal(moduleRole(base + '/durable-kernel/dist/index.js', '/repo'), 'backend');
    assert.equal(moduleRole(base + '/device-tty/dist/contracts.js', '/repo'), 'shared');
    assert.equal(moduleRole(base + '/image-parser/dist/validation-C_H52RVd.cjs', '/repo'), 'shared');
    assert.equal(moduleRole(base + '/image-parser/dist/ui.js', '/repo'), 'frontend');
});

test('browser tool assembly is host-owned and stays unreachable from Node entrypoints', t => {
    const {root, add} = fixture(t); add('app-shell', 'export const ui = 1;');
    const directory = join(root, 'tools/image-tools'); mkdirSync(join(directory, 'src'), {recursive: true});
    writeFileSync(join(directory, 'package.json'), JSON.stringify({name: '@nestos/image-tools', exports: {'.': './src/node.ts'}}));
    writeFileSync(join(directory, 'src/node.ts'), 'export const node = 1;');
    writeFileSync(join(directory, 'src/browser.ts'), "import '@nestos/app-shell';");
    assert.deepEqual(separationErrors(root), []);
    writeFileSync(join(directory, 'src/node.ts'), "import './browser';");
    assert.ok(separationErrors(root).some(error => /backend loads frontend.*browser.*app-shell/.test(error)));
});


test('a business UI package kept outside ui is rejected even if its imports are otherwise empty', t => {
    const { root } = fixture(t), directory = join(root, 'libraries/app-shell');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@nestos/app-shell' }));
    assert.deepEqual(directoryErrors(root), ['@nestos/app-shell belongs in ui/, found in libraries/']);
});

test('neutral application interfaces are permitted and backend type-only UI references are rejected', t => {
    const { root, add } = fixture(t);
    add('app-contracts', 'export interface ProjectPort { list(): Promise<string[]> }');
    add('app-shell', "import type { ProjectPort } from '@nestos/app-contracts'; export interface View { projects: ProjectPort }");
    add('app-core', "import type { View } from '@nestos/app-shell'; export type Service = View;");
    const errors = separationErrors(root);
    assert.equal(errors.filter(error => error.startsWith('frontend')).length, 0);
    assert.ok(errors.some(error => /backend references implementation contract/.test(error)));
});


test('legacy packages cannot silently fall outside workspace directory checks', t => {
    const { root } = fixture(t), directory = join(root, 'packages/app-shell');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@nestos/app-shell' }));
    assert.deepEqual(directoryErrors(root), ['packages/app-shell must move to ui/, backend/, shared/ or apps/']);
});

test('type-only relative imports cannot bypass application implementation isolation', t => {
    const { root, add } = fixture(t);
    add('app-core', 'export interface Runtime {}');
    add('app-shell', "type Runtime = import('../../../backend/app-core/src/index').Runtime;");
    assert.ok(separationErrors(root).some(error => /frontend references implementation contract/.test(error)));
});


test('portable transport cannot load the Node host, and Node host cannot load UI', t => {
    const {root, add} = fixture(t);
    add('app-transport', "export {host} from '@nestos/node-host';");
    add('node-host', "export {ui as host} from '@nestos/app-shell';");
    add('app-shell', 'export const ui = 1;');
    const errors = separationErrors(root);
    assert.ok(errors.some(error => /shared loads backend/.test(error)));
    assert.ok(errors.some(error => /backend loads frontend/.test(error)));
});

test('separate Kanban packages reject implementation imports in both directions',t=>{
    const {root}=fixture(t),backend=join(root,'libraries/kanban'),frontend=join(root,'libraries/kanban-ui');
    for(const dir of [backend,frontend])mkdirSync(join(dir,'src'),{recursive:true});
    writeFileSync(join(backend,'package.json'),JSON.stringify({name:'@nestos/kanban',exports:{'.':'./src/index.ts'}}));
    writeFileSync(join(frontend,'package.json'),JSON.stringify({name:'@nestos/kanban-ui',exports:{'.':'./src/index.ts'}}));
    writeFileSync(join(backend,'src/index.ts'),'export const store=1;');
    writeFileSync(join(frontend,'src/index.ts'),"export {store} from '@nestos/kanban';");
    assert.ok(separationErrors(root).some(error=>error.startsWith('frontend loads backend')));
    writeFileSync(join(frontend,'src/index.ts'),'export const view=1;');
    writeFileSync(join(backend,'src/index.ts'),"export {view} from '@nestos/kanban-ui';");
    assert.ok(separationErrors(root).some(error=>error.startsWith('backend loads frontend')));
});

test('split Kanban artifacts follow their owned sourcemap sources and fail closed without evidence', t => {
    const {root} = fixture(t);
    const directory = join(root, 'node_modules/.pnpm/artifact/node_modules/@nestos/kanban/dist');
    mkdirSync(directory, {recursive: true});
    const chunk = join(directory, 'chunk-NEUTRAL.js');
    const save = sources => writeFileSync(chunk + '.map', JSON.stringify({version: 3, sources}));
    assert.equal(moduleRole(chunk, root), 'backend');
    save(['../src/contracts/references.ts', '../src/contracts/configuration.ts']);
    assert.equal(moduleRole(chunk, root), 'shared');
    save(['../src/utils/random.ts', '../src/utils/digest.ts']);
    assert.equal(moduleRole(chunk, root), 'shared');
    save(['../src/store.ts', '../src/utils/random.ts']);
    assert.equal(moduleRole(chunk, root), 'backend');
    save(['../src/ui/view.ts', '../src/utils/random.ts']);
    assert.equal(moduleRole(chunk, root), 'backend');
    save(['../../another-package/src/contracts.ts']);
    assert.equal(moduleRole(chunk, root), 'backend');
    writeFileSync(chunk + '.map', 'invalid JSON');
    assert.equal(moduleRole(chunk, root), 'backend');
    const commonjs = join(directory, 'chunk-NEUTRAL.cjs');
    writeFileSync(commonjs + '.map', JSON.stringify({version: 3, sources: ['../src/contracts/references.ts']}));
    assert.equal(moduleRole(commonjs, root), 'shared');
});

test('bundler guard accepts neutral split artifacts and rejects backend or mixed code in frontend builds', t => {
    const {root} = fixture(t), directory = join(root, 'node_modules/@nestos/mail/dist');
    mkdirSync(directory, {recursive: true});
    const chunk = join(directory, 'chunk-GUARD.js'), context = {
        getModuleIds: () => [chunk], error: message => {throw new Error(message);},
    };
    const save = sources => writeFileSync(chunk + '.map', JSON.stringify({version: 3, sources}));
    const frontend = moduleSeparationPlugin('frontend'), backend = moduleSeparationPlugin('backend');
    save(['../src/contracts/references.ts', '../src/utils/random.ts']);
    assert.doesNotThrow(() => frontend.buildEnd.call(context));
    save(['../src/store.ts']);
    assert.throws(() => frontend.buildEnd.call(context), /frontend bundle loads backend/);
    save(['../src/store.ts', '../src/ui/index.ts']);
    assert.equal(moduleRole(chunk, root), 'mixed');
    assert.throws(() => frontend.buildEnd.call(context), /frontend bundle loads backend/);
    assert.throws(() => backend.buildEnd.call(context), /backend bundle loads frontend/);
});

test('a split mail reader requires frontend source evidence', t => {
    const {root} = fixture(t), directory = join(root, 'node_modules/@nestos/mail/dist');
    mkdirSync(directory, {recursive: true});
    const reader = join(directory, 'reader-ABC.js');
    assert.equal(moduleRole(reader, root), 'backend');
    writeFileSync(reader + '.map', JSON.stringify({version: 3, sources: ['../src/ui/reader.ts', '../src/ui/message.ts']}));
    assert.equal(moduleRole(reader, root), 'frontend');
    writeFileSync(reader + '.map', JSON.stringify({version: 3, sources: ['../src/ui/reader.ts', '../src/store.ts']}));
    assert.equal(moduleRole(reader, root), 'mixed');
});

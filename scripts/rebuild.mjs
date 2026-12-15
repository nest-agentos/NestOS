#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {cargoProjects, readBuildTag} from './build-tags.mjs';
import {withBuildCheckout} from './build-checkout.mjs';
import {collectRebuild} from './rebuild-output.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const operationId = randomUUID(), started = Date.now();
const event = (stage, result, data) => console.log(JSON.stringify({operation:'build.rebuild', operationId,
    stage, result, ...data, durationMs:Date.now() - started}));

function isolatedEnvironment(env) {
    const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
        !/^(NESTOS_|MINDOS_|SSH_|GITHUB_|GH_|GIT_|AWS_|OPENAI_)|TOKEN|SECRET|PASSWORD|PRIVATE_KEY/i.test(key)));
    for (const key of ['BUILD_DIR','FIRECRACKER_SOURCE','VIRTIOFSD','CARGO_TARGET_DIR','RUSTFLAGS','NODE_OPTIONS'])
        delete clean[key];
    clean.PATH = clean.PATH.split(path.delimiter).filter(entry => !entry.includes('node_modules/.bin')).join(path.delimiter);
    return clean;
}

function seedCrate(directory) {
    const rel = 'tools/fc-server', recipe = readFileSync(path.join(directory, rel, 'scripts/build-virtiofsd.sh'), 'utf8');
    const version = /^version=([0-9.]+)$/m.exec(recipe)?.[1], sha = /^archive_sha=([a-f0-9]{64})$/m.exec(recipe)?.[1];
    const archive = path.join(rel, 'build/cache', 'virtiofsd-' + version + '.crate');
    const file = path.join(root, archive);
    if (!sha || !existsSync(file) || createHash('sha256').update(readFileSync(file)).digest('hex') !== sha) return;
    mkdirSync(path.dirname(path.join(directory, archive)), {recursive:true});
    copyFileSync(file, path.join(directory, archive));
}

function compile(directory, env, info) {
    const options = {cwd:directory, env:isolatedEnvironment(env), stdio:'inherit'};
    const pnpm = (...args) => execFileSync('pnpm', args, options);
    const {target, version} = info;
    if (Object.hasOwn(cargoProjects,target))
        return execFileSync('cargo',['build','--locked','--release'],{...options,cwd:path.join(directory,cargoProjects[target])});
    if (['workspace','libs','npm','httpd','cli','tauri','deb-httpd','deb-all'].includes(target))
        pnpm('install', '--prefer-offline', '--frozen-lockfile', '--ignore-scripts');
    if (['vmm','deb-vmm','deb-all'].includes(target)) seedCrate(directory);
    if (target.startsWith('deb-')) {
        const kind = target === 'deb-httpd' ? 'nestos' : target.slice(4);
        return pnpm('deb:' + kind, '--version=' + version);
    }
    if (target === 'cells') return execFileSync(process.execPath, ['tools/cells-deployment/cli.mjs', 'build'], options);
    if (target === 'vmm') return execFileSync('./vmm.sh', ['build'], {...options, cwd:path.join(directory, 'tools/fc-server')});
    if (target === 'httpd') return pnpm('httpd:build', '--no-activate');
    if (target === 'workspace') return pnpm('build');
    if (target === 'libs') return pnpm('build:libs');
    if (target === 'npm') return pnpm('nestos:pack');
    return pnpm(target + ':build', ...(info.noBundle ? ['--no-bundle'] : []));
}

async function rebuild(tag, flag, ...extra) {
    if (extra.length || (flag && flag !== '--verify-only')) throw new Error('BUILD_REBUILD_USAGE');
    const info = readBuildTag(root, tag);
    event('checkout', 'started', {tag, commit:info.commit});
    await withBuildCheckout(root, info.commit, async (directory, env) => {
        event('compile', 'started', {tag});
        compile(directory, env, info);
        const result = await collectRebuild(root, directory, info, flag === '--verify-only');
        event('verify', 'success', result);
    });
    event('cleanup', 'success', {tag});
}

try {
    if (process.argv[2] === '--help') console.log('Usage: pnpm build:from-tag build/<target>/<version> [--verify-only]');
    else await rebuild(...process.argv.slice(2));
}
catch (error) {
    event('rebuild', 'failed', {code:error.code ?? (error.status ? 'BUILD_COMMAND_FAILED' : 'BUILD_REBUILD_USAGE'),
        location:error.location, commit:error.commit, status:error.status});
    process.exitCode = 1;
}

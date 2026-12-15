#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {pack} from './deb-release.mjs';
import {captureBuildRevision} from './build-source-revision.mjs';
import {acquireBuildLock} from './httpd-build-cache.mjs';
import {recordBuildTag, assertTagAvailable, canRebuild} from './build-tags.mjs';
import {pruneBuildBackups} from './build-retention.mjs';
import {build as buildCells} from '../tools/cells-deployment/redeploy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const targets = ['httpd', 'cells', 'vmm'];
const vmm = path.join(root, 'tools/fc-server');

function command(file, args, {env = process.env, receipt} = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(file, args, {cwd:root, env, stdio: ['inherit', 'pipe', 'inherit']});
        const output = createInterface({input: proc.stdout});
        let built;
        output.on('line', line => {
            console.log(line);
            const result = receipt && parseReceipt(line, receipt);
            if (result) built = result;
        });
        proc.once('error', reject);
        proc.once('close', code => {
            if (code !== 0 || (receipt && !built)) reject(new Error(`DEB_BUILD_FAILED:${receipt ?? file}:${code}`));
            else resolve(built);
        });
    });
}

function parseReceipt(line, operation) {
    if (!line.startsWith('{')) return undefined;
    try {
        const entry = JSON.parse(line);
        if (entry.operation === operation && entry.result === 'success') return entry.version;
    } catch {
        return undefined;
    }
}

async function build(target, staging) {
    if (target === 'httpd') {
        const env = {...process.env,NESTOS_HTTPD_RELEASE_ROOT:path.join(staging,'release/httpd')};
        return command('pnpm', ['httpd:build', '--no-activate', '--receipt'], {env, receipt: 'httpd.build'});
    }
    if (target === 'cells') {
        return (await buildCells(root,undefined,{staging})).value.id;
    }
    await command(process.execPath, ['scripts/build-standalone.mjs','vmm']);
    return path.resolve(vmm, process.env.BUILD_DIR || 'build');
}

function version(option) {
    const base = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '.');
    const result = option?.slice('--version='.length) ?? `${base}+${timestamp}`;
    if ((option && !option.startsWith('--version=')) || !/^\d[0-9A-Za-z.+~]*$/.test(result)) {
        throw new Error('DEB_BUILD_VERSION_INVALID');
    }
    return result;
}

async function packageOne(kind, version, revision) {
    const staging = mkdtempSync(path.join(root,'release/deb/.build-cache/work-'));
    try {
        const source = await build(kind,staging);
        return await pack(kind,source,version,revision,staging);
    } finally {rmSync(staging,{recursive:true,force:true});}
}

async function buildPackages(selected, version) {
    const kinds = selected === 'all' ? targets : [selected];
    const revision = captureBuildRevision(root);
    const unlock = acquireBuildLock(path.join(root,'release/deb/.build-cache'));
    try {
        for (const target of new Set([...kinds,selected]))
            assertTagAvailable(root,'deb-' + target,version,revision.commit);
        const packages = {};
        for (const kind of kinds) packages[kind] = await packageOne(kind,version,revision);
        if (selected === 'all') recordBuildTag(root,revision,'deb-all',version,{packages});
        for (const kind of kinds) {
            await pruneBuildBackups(root, {target:'deb-' + kind, version,
                canRebuild:canRebuild.bind(null,root)});
        }
    } finally {unlock();}
}

const [requested, option, ...extra] = process.argv.slice(2);
try {
    const selected = requested === 'nestos' ? 'httpd' : requested;
    if (extra.length || !['all', ...targets].includes(selected)) throw new Error('DEB_BUILD_TARGET_INVALID');
    if (option === '--help') {
        console.log('Usage: pnpm deb:<all|nestos|cells|vmm> [--version=<deb-version>]');
    } else {
        await buildPackages(selected, version(option));
    }
} catch (error) {
    console.error(JSON.stringify({operation: 'deb.build', result: 'failed', code: error.code ?? error.message}));
    process.exitCode = 1;
}

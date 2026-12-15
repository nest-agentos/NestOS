#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {captureBuildRevision} from './build-source-revision.mjs';
import {cargoProjects, recordBuildTag, workspaceVersion} from './build-tags.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const [target,...args] = process.argv.slice(2);
const run = (file, argv, cwd = root) => execFileSync(file, argv, {cwd, stdio:'inherit'});

function compile() {
    if (Object.hasOwn(cargoProjects,target)) {
        run('cargo',['build','--locked','--release'],path.join(root,cargoProjects[target]));
        return;
    }
    if (target === 'vmm') {
        if (args.length || process.env.FIRECRACKER_SOURCE || process.env.VIRTIOFSD)
            throw new Error('VMM_BUILD_CUSTOM_SOURCE_USE_VMM_SH');
        const directory = path.join(root,'tools/fc-server');
        run('./vmm.sh', ['build'],directory);
        const build = path.resolve(directory, process.env.BUILD_DIR || 'build');
        run('sha256sum', ['--check','SHA256SUMS'],build);
        return createHash('sha256').update(readFileSync(path.join(build,'SHA256SUMS'))).digest('hex').slice(0,16);
    }
    if (target === 'cli') run('pnpm',['--filter','@nestos/cli','build',...args]);
    else if (target === 'codemcp') run('python3',['scripts/codemcp.py','build',...args]);
    else if (target === 'tauri') {
        run('pnpm',['build:libs']);
        run('pnpm',['--filter','tauri-app','tauri:build',...args]);
    } else throw new Error('BUILD_TARGET_INVALID');
}

const scope = {vmm:['tools/fc-server','tools/fc-hp'],codemcp:['mcp/codemcp','scripts/codemcp.py']};
const paths = Object.hasOwn(cargoProjects,target) ? [cargoProjects[target]] : scope[target];
const revision = captureBuildRevision(root, {paths});
const digest = compile();
const noBundle = target === 'tauri' && args.includes('--no-bundle');
const version = digest ? revision.commit.slice(0,12) + '-' + digest : workspaceVersion(root,revision);
recordBuildTag(root, revision, target, version + (noBundle ? '-no-bundle' : ''), {noBundle});

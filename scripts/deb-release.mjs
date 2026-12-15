#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseDirectory, releasesRoot, verifyRelease } from './httpd-runtime.mjs';
import { artifact } from '../tools/cells-deployment/artifact.mjs';
import {acquireBuildLock} from './httpd-build-cache.mjs';
import {publishedDeb, recordDebChecksum} from './build-retention.mjs';
import {assertTagAvailable, canRebuild, recordBuildTag} from './build-tags.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const repo = path.join(root, 'tools/fc-server');
const installedRoot = '/usr/lib';
const runtimeFiles = ['firecracker', 'firecracker-guest', 'firecracker-server', 'jailer', 'virtiofsd'];
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const execute = (file, args, options = {}) => execFileSync(file, args, {stdio: 'inherit', ...options});

function releaseRoot(kind, directory) {
    return kind === 'httpd' ? releasesRoot(directory) : path.join(directory, 'release/cells');
}

async function verify(kind, checkout, id, packaged = false) {
    const base = packaged ? path.join(checkout, 'release', kind) : releaseRoot(kind, checkout);
    const directory = releaseDirectory(base, id);
    if (kind === 'httpd') {
        if (verifyRelease(directory).id !== id) throw new Error('HTTPD_PACKAGE_ID_MISMATCH');
    } else {
        await artifact(checkout, id);
    }
    return directory;
}

function stageRuntime(stage, destination, build) {
    const source = path.resolve(build);
    const manifest = readFileSync(path.join(source, 'SHA256SUMS'), 'utf8').split('\n');
    const bin = path.join(destination, 'bin');
    mkdirSync(bin, {recursive: true});
    for (const name of runtimeFiles) {
        const file = path.join(source, 'bin', name);
        if (!manifest.includes(`${hash(file)}  bin/${name}`)) throw new Error('VMM_PACKAGE_ARTIFACT_MISMATCH');
        cpSync(file, path.join(bin, name));
    }
    writeFileSync(path.join(destination, 'SHA256SUMS'), runtimeFiles.map(name =>
        `${hash(path.join(bin, name))}  bin/${name}\n`).join(''));
    mkdirSync(path.join(destination, 'scripts'));
    cpSync(path.join(repo, 'scripts/install-environment.py'), path.join(destination, 'scripts/install-environment.py'));
    for (const unit of ['firecracker-server', 'firecracker-workload@', 'firecracker-activation@']) {
        cpSync(path.join(repo, unit + '.service'), path.join(destination, unit + '.service'));
    }
    const sbin = path.join(stage, 'usr/sbin');
    mkdirSync(sbin, {recursive: true});
    writeFileSync(path.join(sbin, 'nestos-vmm-apply'), [
        '#!/bin/sh', 'set -eu', 'cd /usr/lib/nestos-vmm', 'sha256sum --check SHA256SUMS',
        'exec /usr/bin/python3 -I -B scripts/install-environment.py . . --runtime-only', '',
    ].join('\n'), {mode: 0o755});
}

async function stageRelease(kind, id, destination, staging) {
    const source = await verify(kind, staging ?? root, id, Boolean(staging));
    const bundled = path.join(destination, 'release', kind, id);
    mkdirSync(path.dirname(bundled), {recursive: true});
    const options = {recursive: true, verbatimSymlinks: true};
    cpSync(source, bundled, options);
    execute('chmod', ['-R', 'a+rX', bundled]);
    writeFileSync(path.join(destination, 'release-id'), id + '\n');
}

function control(stage, name, version, nodeMajor) {
    const dependencies = name === 'nestos-vmm'
        ? 'python3 (>= 3.11), libc6, systemd, iproute2, nftables, conntrack, bubblewrap, e2fsprogs, dnsmasq-base'
        : name === 'nestos-httpd' ? `nodejs (>= ${nodeMajor}), nodejs (<< ${Number(nodeMajor) + 1})` : 'libc6';
    const directory = path.join(stage, 'DEBIAN');
    mkdirSync(directory);
    writeFileSync(path.join(directory, 'control'), [
        `Package: ${name}`, `Version: ${version}`, 'Architecture: amd64', 'Section: admin',
        'Priority: optional', 'Maintainer: NestOS', `Depends: ${dependencies}`,
        `Description: NestOS ${name.slice(7)} release artifacts for explicit deployment`, '',
    ].join('\n'));
}

function publishPackage(output, temporary, file, kind, version, revision) {
    const name = 'nestos-' + kind, target = 'deb-' + kind;
    const unlock = acquireBuildLock(output);
    try {
        revision?.check();
        const tagged = assertTagAvailable(root, target, version, revision?.commit);
        if (!revision && lstatSync(file,{throwIfNoEntry:false})) throw new Error('DEB_EXISTING_PACKAGE_CONFLICT');
        const existing = revision && publishedDeb(root,target,version,canRebuild.bind(null,root));
        if (existing) {
            console.log(JSON.stringify({operation:'deb.pack', result:'success', package:name, version, file,
                sha256:existing, reused:true}));
            return existing;
        }
        if (tagged && !canRebuild(root,target,version,hash(temporary)))
            throw new Error('DEB_VERSION_RETIRED_USE_BUILD_FROM_TAG');
        renameSync(temporary, file);
        const sha256 = recordDebChecksum(root,target,version);
        if (revision) recordBuildTag(root,revision,target,version,{sha256});
        console.log(JSON.stringify({operation:'deb.pack', result:'success', package:name, version, file, sha256}));
        return sha256;
    } finally {unlock();}
}

export async function pack(kind, input, version, revision, staging) {
    if (!['httpd','cells','vmm'].includes(kind)) throw new Error('DEB_PACKAGE_TARGET_INVALID');
    if (!/^\d[0-9A-Za-z.+~]*$/.test(version ?? '')) throw new Error('DEB_PACKAGE_VERSION_INVALID');
    if (process.arch !== 'x64') throw new Error('DEB_PACKAGE_ARCH_UNSUPPORTED');
    const name = 'nestos-' + kind;
    const output = path.join(root, 'release/deb');
    mkdirSync(output, {recursive: true});
    const file = path.join(output, `${name}_${version}_amd64.deb`);
    const stage = mkdtempSync(path.join(tmpdir(), 'nestos-deb-'));
    chmodSync(stage, 0o755);
    const temporary = file + '.tmp-' + process.pid;
    try {
        const destination = path.join(stage, installedRoot, name);
        if (kind === 'vmm') stageRuntime(stage, destination, input);
        else await stageRelease(kind, input, destination, staging);
        control(stage, name, version, process.versions.node.split('.')[0]);
        execute('dpkg-deb', ['--root-owner-group', '-Zzstd', '--build', stage, temporary]);
        execute('dpkg-deb', ['--contents', temporary], {stdio:'ignore'});
        return publishPackage(output, temporary, file, kind, version, revision);
    } finally {
        rmSync(temporary, {force: true});
        rmSync(stage, {recursive: true, force: true});
    }
}

async function importRelease(kind, packageRoot) {
    const sourceRoot = realpathSync(packageRoot ?? path.join(installedRoot, 'nestos-' + kind));
    const id = readFileSync(path.join(sourceRoot, 'release-id'), 'utf8').trim();
    const source = await verify(kind, sourceRoot, id, true);
    const directory = releaseRoot(kind, root);
    const target = releaseDirectory(directory, id);
    mkdirSync(directory, {recursive: true});
    if (!existsSync(target)) {
        const staged = mkdtempSync(path.join(directory, '.deb-import-'));
        try {
            cpSync(source, staged, {recursive: true, verbatimSymlinks: true});
            renameSync(staged, target);
        } finally {
            rmSync(staged, {recursive: true, force: true});
        }
    }
    const verified = await verify(kind, root, id);
    if (hash(path.join(verified, 'release.json')) !== hash(path.join(source, 'release.json'))) {
        throw new Error('DEB_RELEASE_MANIFEST_CONFLICT');
    }
    console.log(JSON.stringify({operation: 'deb.import', result: 'success', kind, id}));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [action, kind, input, version] = process.argv.slice(2);
    try {
        if (action === 'pack' && ['httpd', 'cells', 'vmm'].includes(kind) && input) await pack(kind, input, version);
        else if (action === 'import' && ['httpd', 'cells'].includes(kind)) await importRelease(kind, input);
        else throw new Error('Usage: deb-release.mjs pack <httpd|cells|vmm> <release-id|vmm-build-directory> <deb-version> | import <httpd|cells> [package-root]');
    } catch (error) {
        console.error(JSON.stringify({operation: 'deb.' + action, result: 'failed', code: error.code ?? error.message}));
        process.exitCode = 1;
    }
}

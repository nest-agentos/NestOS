import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {verifyRelease} from './httpd-runtime.mjs';
import {artifact} from '../tools/cells-deployment/artifact.mjs';
import {cargoProjects} from './build-tags.mjs';

const invalid = () => {throw Object.assign(new Error('BUILD_REBUILD_INVALID_OUTPUT'), {code:'BUILD_REBUILD_INVALID_OUTPUT'});};
const sha256 = file => execFileSync('sha256sum', ['--', file], {encoding:'utf8'}).slice(0,64);
const children = dir => readdirSync(dir,{withFileTypes:true}).filter(e => e.isDirectory()).map(e => e.name);

function debs(source, {target, version}) {
    const kinds = target === 'deb-all' ? ['httpd','cells','vmm'] : [target.slice(4)];
    return kinds.map(kind => {
        const name = 'nestos-' + kind, file = name + '_' + version + '_amd64.deb';
        const full = path.join(source, 'release/deb', file);
        const metadata = execFileSync('dpkg-deb', ['--show','--showformat=${Package} ${Version} ${Architecture}',full], {encoding:'utf8'});
        if (metadata !== name + ' ' + version + ' amd64') invalid();
        execFileSync('dpkg-deb', ['--contents', full], {stdio:'ignore'});
        return {from:'release/deb/' + file, file, sha256:sha256(full)};
    });
}

async function releases(source, target) {
    const parent = 'release/' + target, base = path.join(source, parent);
    const names = children(base).filter(name => !name.startsWith('.') && existsSync(path.join(base, name, 'release.json')));
    if (names.length !== 1) invalid();
    const file = names[0];
    if (target === 'httpd') verifyRelease(path.join(base,file));
    else await artifact(source,file);
    return [{from:path.join(parent,file), file}];
}

function workspace(source) {
    const entries = [];
    for (const group of ['apps','backend','shared','libraries','ui']) {
        for (const name of children(path.join(source,group))) {
            for (const dir of ['dist','dist-server']) {
                const file = path.join(group,name,dir);
                if (existsSync(path.join(source,file))) entries.push({from:file,file});
            }
        }
    }
    if (!entries.length) invalid();
    return entries;
}

function npmTarball(source) {
    const base = 'release/npm-nestos';
    const receipt = JSON.parse(readFileSync(path.join(source,base,'artifact.json'),'utf8'));
    const file = path.basename(receipt.tarball), from = path.join(base,file);
    if (!file.endsWith('.tgz') || sha256(path.join(source,from)) !== receipt.sha256) invalid();
    return [{from,file,sha256:receipt.sha256}];
}

function outputs(source, info) {
    const {target} = info;
    if (Object.hasOwn(cargoProjects,target)) return [{from:path.join(cargoProjects[target],'target/release',target), file:target}];
    if (target.startsWith('deb-')) return debs(source,info);
    if (target === 'httpd' || target === 'cells') return releases(source,target);
    if (target === 'workspace' || target === 'libs') return workspace(source);
    if (target === 'npm') return npmTarball(source);
    if (target === 'vmm') {
        const base = 'tools/fc-server/build';
        execFileSync('sha256sum',['-c','SHA256SUMS'],{cwd:path.join(source,base)});
        return ['bin','SHA256SUMS'].map(file => ({from:path.join(base,file),file}));
    }
    const tauri = 'apps/tauri-app/src-tauri/target/release';
    if (target === 'tauri' && !info.noBundle && existsSync(path.join(source,tauri,'bundle')))
        return ['tauri-app','bundle'].map(file => ({from:path.join(tauri,file),file}));
    const from = {cli:'apps/cli/dist',codemcp:'mcp/codemcp/nestos/dist',tauri:tauri+'/tauri-app'}[target];
    return [{from,file:path.basename(from)}];
}

export async function collectRebuild(root, source, info, verifyOnly) {
    const entries = await outputs(source,info);
    for (const {from} of entries) {
        const full = path.resolve(source,from);
        if (!full.startsWith(source + path.sep) || realpathSync(full) !== full) invalid();
    }
    const sums = entries.filter(e => e.sha256).map(e => e.sha256 + '  ' + e.file);
    if (verifyOnly) return {verifyOnly, count:entries.length, sums};
    const parent = path.resolve(root,'release/rebuilt',info.target);
    mkdirSync(parent,{recursive:true});
    if (realpathSync(parent) !== parent) invalid();
    const output = mkdtempSync(path.join(parent,info.version + '-'));
    try {
        for (const {from,file} of entries)
            cpSync(path.join(source,from),path.join(output,file),{recursive:true,verbatimSymlinks:true});
        if (sums.length) writeFileSync(path.join(output,'SHA256SUMS'),sums.join('\n')+'\n');
        return {output, count:entries.length, sums};
    } catch (error) {rmSync(output,{recursive:true,force:true}); throw error;}
}

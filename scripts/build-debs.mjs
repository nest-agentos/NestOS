#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const targets = ['httpd', 'cells', 'vmm'];
const vmm = path.join(root, 'tools/fc-server');

function command(file, args, {cwd = root, receipt} = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(file, args, {cwd, stdio: ['inherit', 'pipe', 'inherit']});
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

async function build(target) {
    if (target === 'httpd') {
        return command('pnpm', ['httpd:build', '--no-activate', '--receipt'], {receipt: 'httpd.build'});
    }
    if (target === 'cells') {
        return command(process.execPath, ['tools/cells-deployment/cli.mjs', 'build'], {receipt: 'cells.build'});
    }
    await command(path.join(vmm, 'vmm.sh'), ['build'], {cwd: vmm});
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

const [requested, option, ...extra] = process.argv.slice(2);
try {
    const selected = requested === 'nestos' ? 'httpd' : requested;
    if (extra.length || !['all', ...targets].includes(selected)) throw new Error('DEB_BUILD_TARGET_INVALID');
    if (option === '--help') {
        console.log('Usage: pnpm deb:<all|nestos|cells|vmm> [--version=<deb-version>]');
    } else {
        const debVersion = version(option);
        for (const target of selected === 'all' ? targets : [selected]) {
            const source = await build(target);
            await command(process.execPath, ['scripts/deb-release.mjs', 'pack', target, source, debVersion]);
        }
    }
} catch (error) {
    console.error(JSON.stringify({operation: 'deb.build', result: 'failed', code: error.code ?? error.message}));
    process.exitCode = 1;
}

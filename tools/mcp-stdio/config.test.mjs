import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {loadConfig} from './config.mjs';

const token = 'nmg_' + 'b'.repeat(43);

async function files(t) {
    const dir = await mkdtemp(join(tmpdir(), 'nestos-stdio-test-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const config = {origin: 'https://[::1]:2000'};
    const path = join(dir, 'config.json');
    for (const name of ['key', 'cert', 'ca', 'token']) {
        const file = join(dir, name);
        config[name + 'File'] = file;
        await writeFile(file, name === 'token' ? token + '\n' : name, {mode: 0o600});
    }
    const save = patch => writeFile(path, JSON.stringify({...config, ...patch}), {mode: 0o600});
    await save();
    return {config, path, save};
}

test('only the configured files supply certificates and token', async t => {
    const {path} = await files(t);
    const result = await loadConfig(path, opts => opts);
    assert.deepEqual(result, {hostname: '::1', port: 2000, token, secureContext: {
        ca: Buffer.from('ca'), cert: Buffer.from('cert'), key: Buffer.from('key'), minVersion: 'TLSv1.2'}});
    await assert.rejects(loadConfig(path)); // Real TLS context must reject non-PEM fixtures.
});

test('refuses untrusted protocol, credentials, paths, query strings and extra TLS or header controls', async t => {
    const {path, save} = await files(t);
    for (const origin of ['http://host', 'https://user@host', 'https://host/path', 'https://host/../',
        'https://host?debug', 'https://host#', 'https://host\\x', 'https://host:0']) {
        await save({origin});
        await assert.rejects(loadConfig(path, () => ({})), /MCP_CONFIG_/);
    }
    for (const extra of [{rejectUnauthorized: false}, {headers: {}}, {path: '/api/mcp/grants'}, {keyFile: 'id.pem'}]) {
        await save(extra);
        await assert.rejects(loadConfig(path, () => ({})), /MCP_CONFIG_/);
    }
});

test('rejects shared permissions, symlinks, malformed and oversized tokens', async t => {
    const {config, path, save} = await files(t);
    for (const file of [path, config.tokenFile, config.keyFile]) {
        await chmod(file, 0o640);
        await assert.rejects(loadConfig(path, () => ({})), /MCP_CONFIG_PERMISSIONS/);
        await chmod(file, 0o400);
    }
    await chmod(path, 0o600);
    const link = config.keyFile + '.link';
    await symlink(config.keyFile, link);
    await save({keyFile: link});
    await assert.rejects(loadConfig(path, () => ({})), {code: 'ELOOP'});
    await save();
    await chmod(config.tokenFile, 0o600);
    await writeFile(config.tokenFile, token + '\r\nInjection: denied');
    await assert.rejects(loadConfig(path, () => ({})), /MCP_CONFIG_TOKEN/);
    await writeFile(config.tokenFile, token.repeat(4));
    await assert.rejects(loadConfig(path, () => ({})), /MCP_CONFIG_SIZE/);
});

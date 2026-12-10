import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configDirectory, resolveDataRoot, resolveHttpConfigDirectory, resolveHttpDirectories } from '@nestos/node-host/runtime';
import { options } from '@nestos/node-host/http';

let temp: string, config: string, cwd: string;
it('uses only a configured HTTPS origin for tool authorization callbacks', async () => {
    await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {publicOrigin: 'https://nestos.example.com:2000'}}));
    expect((await resolveHttpDirectories(config, cwd)).authorizationRedirectUri).toBe('https://nestos.example.com:2000/api/tool-connections/callback');
    for (const origin of ['http://nestos.example.com', 'https://user:secret@nestos.example.com', 'https://nestos.example.com/other', 'https://nestos.example.com?next=other']) {
        await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {publicOrigin: origin}}));
        await expect(resolveHttpDirectories(config, cwd)).rejects.toThrow();
    }
});
beforeEach(async () => {
    temp = await mkdtemp(path.join(tmpdir(), 'nestos-http-profile-'));
    config = path.join(temp, 'config', 'nestos'); cwd = path.join(temp, 'workspace');
    await mkdir(config, { recursive: true });
    vi.stubEnv('NESTOS_ROOT', '');
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(temp, { recursive: true, force: true }); });

it('uses every IPv4 interface on port 2000 by default and accepts overrides', () => {
    expect(options([])).toMatchObject({ host: '0.0.0.0', port: '2000' });
    expect(options(['--host', '127.0.0.1', '--port', '3000'])).toMatchObject({ host: '127.0.0.1', port: '3000' });
});

it('uses the XDG configuration directory for profile, certificates and logs', () => {
    vi.stubEnv('XDG_CONFIG_HOME', path.join(temp, 'config'));
    expect(configDirectory()).toBe(config);
});

it('reads an existing profile relative to its config directory and preserves it', async () => {
    const contents = '{"rootDir":"../../personal-data","storageVersion":1}\n';
    await writeFile(path.join(config, 'nestos.json'), contents);
    expect(await resolveDataRoot(config, cwd)).toBe(path.join(temp, 'personal-data'));
    expect(await readFile(path.join(config, 'nestos.json'), 'utf8')).toBe(contents);
});

it('creates the shared default profile if missing', async () => {
    expect(await resolveDataRoot(config, cwd)).toBe(path.join(config, 'data'));
    expect(JSON.parse(await readFile(path.join(config, 'nestos.json'), 'utf8'))).toEqual({ rootDir: 'data', storageVersion: 1, layoutVersion: 1 });
});

it('prioritizes CLI overrides over environment overrides and configured roots', async () => {
    await writeFile(path.join(config, 'nestos.json'), JSON.stringify({ rootDir: path.join(temp, 'configured') }));
    vi.stubEnv('NESTOS_ROOT', path.join(temp, 'environment'));
    expect(await resolveDataRoot(config, cwd)).toBe(path.join(temp, 'environment'));
    expect(await resolveDataRoot(config, cwd, 'explicit')).toBe(path.join(cwd, 'explicit'));
});

it('rejects malformed profiles instead of silently using a different data root', async () => {
    await writeFile(path.join(config, 'nestos.json'), '{');
    await expect(resolveDataRoot(config, cwd)).rejects.toThrow();
    await writeFile(path.join(config, 'nestos.json'), '{"rootDir":42}');
    await expect(resolveDataRoot(config, cwd)).rejects.toThrow('Expected rootDir');
});

it('prefers the launch directory profile over XDG and resolves paths relative to it', async () => {
    await mkdir(cwd, {recursive: true});
    vi.stubEnv('XDG_CONFIG_HOME', path.join(temp, 'config'));
    await writeFile(path.join(cwd, 'nestos.json'), JSON.stringify({rootDir: './portable-data'}));
    const selected = resolveHttpConfigDirectory(cwd);
    expect(selected).toEqual({directory: cwd, source: 'working-directory'});
    expect(await resolveDataRoot(selected.directory, cwd)).toBe(path.join(cwd, 'portable-data'));
});
it('falls back to XDG only when the launch directory has no profile and rejects malformed local files', async () => {
    await mkdir(cwd, {recursive: true});
    vi.stubEnv('XDG_CONFIG_HOME', path.join(temp, 'config'));
    expect(resolveHttpConfigDirectory(cwd)).toEqual({directory: config, source: 'user-config'});
    await writeFile(path.join(cwd, 'nestos.json'), '{');
    expect(resolveHttpConfigDirectory(cwd)).toEqual({directory: cwd, source: 'working-directory'});
    await expect(resolveDataRoot(cwd, cwd)).rejects.toThrow();
});

it('reads user storage and certificate mappings from JSON and keeps CLI directory precedence', async () => {
    const policy = {['a'.repeat(64)]: {userId: 'admin'}};
    await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {usersDir: './data/home', mtls: {clients: policy}}}));
    const settings = await resolveHttpDirectories(config, cwd);
    expect(settings.usersDir).toBe(path.join(config, 'data/home'));
    expect(settings.strictPathChecks).toBe(true);
    expect(await settings.certificateClients!()).toEqual(policy);
    expect((await resolveHttpDirectories(config, cwd, {usersDir: './override'})).usersDir).toBe(path.join(cwd, 'override'));
    await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {mtls: {clients: {}}}}));
    await expect(settings.certificateClients!()).rejects.toMatchObject({code: 'CLIENT_POLICY_INVALID'});
});


it('accepts only explicit and distinct SSH VMM assignments', async () => {
    const han = {vmId:'cell-han', host:'10.203.2.2', port:22, fingerprint:'SHA256:' + 'a'.repeat(43)};
    const save = (sshVmmTargets: unknown) => writeFile(path.join(config, 'nestos.json'), JSON.stringify({http:{sshVmmTargets}}));
    await save({han});
    expect((await resolveHttpDirectories(config, cwd)).sshVmmTargets).toEqual({han});
    for (const targets of [
        {admin:han}, {han:{...han, host:'cell-han.example.test'}}, {han:{...han, fingerprint:''}},
        {han, li:{...han, vmId:'cell-li', host:'10.203.0.2'}},
    ]) {
        await save(targets);
        await expect(resolveHttpDirectories(config, cwd)).rejects.toThrow('sshVmmTargets');
    }
});

it('defaults strict storage checks off and accepts only an explicit boolean', async () => {
    const config = await mkdtemp(path.join(tmpdir(), 'nestos-path-check-config-'));
    try {
        expect((await resolveHttpDirectories(config, config)).strictPathChecks).toBe(false);
        await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {strictPathChecks: true}}));
        expect((await resolveHttpDirectories(config, config)).strictPathChecks).toBe(true);
        await writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {strictPathChecks: 'false'}}));
        await expect(resolveHttpDirectories(config, config)).rejects.toThrow('strictPathChecks');
    } finally {await rm(config, {recursive: true, force: true});}
});

it('validates optional personal Bot flags and the Teams callback configuration independently of WeChat', async () => {
    const config = await mkdtemp(path.join(tmpdir(), 'nestos-channel-profile-'));
    const tenant = 'AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB';
    const teams = {port: 4187, origin: 'https://bots.example.com', allowedTenants: [tenant]};
    const save = (channel: unknown) => writeFile(path.join(config, 'nestos.json'), JSON.stringify({http: {channel}}));
    try {
        await save({telegram: true, teams});
        const resolved = (await resolveHttpDirectories(config, config)).channel;
        expect(resolved).toMatchObject({wechat: false, telegram: true, slack: false,
            teams: {...teams, allowedTenants: [tenant.toLowerCase()]}});
        await save({wechat: true, teams: false});
        expect((await resolveHttpDirectories(config, config)).channel).toMatchObject({wechat: true, teams: undefined});
        await save({teams: {...teams, origin: 'http://bots.example.com'}});
        await expect(resolveHttpDirectories(config, config)).rejects.toThrow('http.channel.teams.origin');
        await save({teams: {...teams, allowedTenants: []}});
        await expect(resolveHttpDirectories(config, config)).rejects.toThrow('allowedTenants');
    } finally {await rm(config, {recursive: true, force: true});}
});

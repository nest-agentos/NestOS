import {parseUniqueJSON} from './strict-json';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {isIP, isIPv4} from 'node:net';
import type {SshVmmTarget} from '../terminal/ssh-store';
import {existsSync} from 'node:fs';
import {adoptLegacyEnvironment} from './legacy-environment';
import { DEFAULT_NESTOS_SETTINGS, NESTOS_CONFIG_FILE, resolveNestOSProfile, type NestOSProfileSettings } from '@nestos/app-core/profile';

adoptLegacyEnvironment();
export function configDirectory(): string {
    const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), current = path.join(base, 'nestos'), legacy = path.join(base, 'mindos');
    return !existsSync(path.join(current, NESTOS_CONFIG_FILE)) && existsSync(path.join(legacy, 'mindos.json')) ? legacy : current;
}
/** HTTP reads a launch-directory profile before falling back to the shared XDG profile. */
export function resolveHttpConfigDirectory(cwd: string): {directory: string; source: string} {
    const directory = path.resolve(cwd);
    return existsSync(path.join(directory, NESTOS_CONFIG_FILE))
        ? {directory, source: 'working-directory'} : {directory: configDirectory(), source: 'user-config'};
}
export function configurationFilePath(directory: string): string {
    const current = path.join(directory, NESTOS_CONFIG_FILE), legacy = path.join(directory, 'mindos.json');
    return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export interface HttpChannelSettings {
    wechat: boolean;
    verifyPin: boolean;
    slack?: boolean;
    discord?: boolean;
    telegram?: boolean;
    teams?: {port: number; origin: string; allowedTenants: string[]};
}

export const personalChannelPlatforms = ['slack', 'discord', 'telegram', 'teams'] as const;
export const channelEnabled = (settings?: HttpChannelSettings) => Boolean(settings &&
    (settings.wechat || personalChannelPlatforms.some(platform => settings[platform])));

interface NodeProfileSettings extends NestOSProfileSettings {
    http?: {authMode?: string; certDir?: string; authDir?: string; usersDir?: string; publicOrigin?: string; channel?: unknown; mtls?: {clients?: unknown}; editorSwap?: boolean; swapDir?: string; strictPathChecks?: boolean; passwordLogin?: boolean; passwordLoginPort?: number; passwordLoginAddresses?: string[]; sshVmmTargets?: unknown};
}

/** Configured paths are relative to the config directory; explicit flags are relative to cwd. */
export async function resolveHttpDirectories(configDir: string, cwd: string,
    overrides: {certDir?: string; authDir?: string; usersDir?: string} = {}, mode = 'standalone'): Promise<{authMode?: string; strictPathChecks: boolean; certDir: string; authDir: string; usersDir?: string; passwordLogin?: boolean; passwordLoginPort?: number; passwordLoginAddresses?: string[]; sshVmmTargets?: Readonly<Record<string, SshVmmTarget>>; authorizationRedirectUri?: string; channel?: HttpChannelSettings; certificateClients?: () => Promise<unknown>; editorSwap: {enabled: boolean; directory: string}}> {
    const settings = await readSettings(configDir), http = settings.http;
    if (http !== undefined && (!http || typeof http !== 'object' || Array.isArray(http)))
        throw new Error('Expected http to be an object in nestos.json');
    for (const key of ['certDir', 'authDir', 'usersDir'] as const) {
        if (http?.[key] !== undefined && (typeof http[key] !== 'string' || !http[key]!.trim()))
            throw new Error(`Expected http.${key} to be a non-empty path in nestos.json`);
    }
    if (overrides.usersDir !== undefined && !overrides.usersDir.trim())
        throw Object.assign(new Error('Expected a non-empty user directory'), {code:'HTTP_USERS_DIR_REQUIRED'});
    validateMtlsSettings(http?.mtls);
    const authBase = path.resolve(configDir, http?.authDir ?? 'http-auth');
    if (http?.editorSwap !== undefined && typeof http.editorSwap !== 'boolean') throw new Error('Expected http.editorSwap to be a boolean');
    if (http?.swapDir !== undefined && (typeof http.swapDir !== 'string' || !http.swapDir.trim())) throw new Error('Expected http.swapDir to be a non-empty path');
    if (http?.strictPathChecks !== undefined && typeof http.strictPathChecks !== 'boolean') throw new Error('Expected http.strictPathChecks to be a boolean');
    if (http?.passwordLogin !== undefined && typeof http.passwordLogin !== 'boolean') throw new Error('Expected http.passwordLogin to be a boolean');
    const addresses = passwordAddresses(http?.passwordLoginAddresses);
    const passwordLoginPort = http?.passwordLoginPort;
    if (passwordLoginPort !== undefined && (!Number.isInteger(passwordLoginPort) || passwordLoginPort < 1 || passwordLoginPort > 65535 || !http?.passwordLogin))
        throw new Error('http.passwordLoginPort requires enabled password login and a valid port');
    const swapDir = http?.swapDir ?? path.join(homedir(), 'swap');
    const usersDir = overrides.usersDir !== undefined ? path.resolve(cwd, overrides.usersDir)
        : http?.usersDir ? path.resolve(configDir, http.usersDir) : undefined;
    return {
        authMode: http?.authMode,
        strictPathChecks: http?.strictPathChecks ?? Boolean(usersDir),
        channel: channelSettings(http?.channel),
        authorizationRedirectUri: http?.publicOrigin === undefined ? undefined : authorizationRedirect(http.publicOrigin),
        usersDir,
        sshVmmTargets: sshVmmTargets(http?.sshVmmTargets),
        ...(http?.passwordLogin ? {passwordLogin: true} : {}),
        ...(passwordLoginPort !== undefined ? {passwordLoginPort} : {}),
        ...(addresses ? {passwordLoginAddresses: addresses} : {}),
        certificateClients: http?.mtls !== undefined ? () => readCertificateClients(configDir) : undefined,
        editorSwap: {enabled: http?.editorSwap === true, directory: swapDir === '~' ? homedir()
            : swapDir.startsWith('~/') ? path.join(homedir(), swapDir.slice(2)) : path.resolve(configDir, swapDir)},
        certDir: overrides.certDir !== undefined ? path.resolve(cwd, overrides.certDir) : path.resolve(configDir, http?.certDir ?? 'http-certs'),
        authDir: overrides.authDir !== undefined ? path.resolve(cwd, overrides.authDir)
            : mode === 'release' || mode === 'dev' ? path.join(authBase, mode) : authBase,
    };
}

function sshVmmTargets(value: unknown): Readonly<Record<string, SshVmmTarget>> | undefined {
    if (value === undefined) return undefined;
    const fail = () => {throw new Error('Expected http.sshVmmTargets to map ordinary users to distinct VMM IDs, IPv4 SSH endpoints and host key fingerprints');};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
    const targets: Record<string, SshVmmTarget> = Object.create(null);
    const endpoints = new Set<string>(), vms = new Set<string>(), fingerprints = new Set<string>();
    for (const [user, entry] of Object.entries(value)) {
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(user) || user === 'admin' || !entry || typeof entry !== 'object') return fail();
        const {vmId, host, port, fingerprint} = entry as Partial<SshVmmTarget>;
        if (typeof vmId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(vmId) || typeof host !== 'string' || !isIPv4(host)
            || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535
            || typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) return fail();
        const endpoint = host + ':' + port;
        if (endpoints.has(endpoint) || vms.has(vmId) || fingerprints.has(fingerprint)) return fail();
        endpoints.add(endpoint); vms.add(vmId); fingerprints.add(fingerprint);
        targets[user] = Object.freeze({vmId, host, port, fingerprint});
    }
    return Object.freeze(targets);
}

function passwordAddresses(value: unknown): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length < 1 || value.length > 32 || value.some(address => typeof address !== 'string' || !isIP(address)))
        throw new Error('Expected http.passwordLoginAddresses to be a nonempty list of IP addresses');
    return value.map((address: string) => address.replace(/^::ffff:/i, ''));
}

function channelSettings(value: unknown): HttpChannelSettings | undefined {
    if (value === undefined) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected http.channel to be an object');
    const settings = value as Record<string, unknown>;
    for (const [key, flag] of Object.entries(settings)) {
        if (key === 'teams') continue;
        if (!['wechat', 'verifyPin', 'slack', 'discord', 'telegram'].includes(key) || typeof flag !== 'boolean')
            throw new Error('Expected boolean settings in http.channel');
    }
    return {wechat: settings.wechat === true, verifyPin: settings.verifyPin === true, slack: settings.slack === true,
        discord: settings.discord === true, telegram: settings.telegram === true, teams: teamsSettings(settings.teams)};
}

function teamsSettings(value: unknown): HttpChannelSettings['teams'] {
    if (value === undefined || value === false) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected http.channel.teams configuration');
    const {port, origin, allowedTenants, ...unknown} = value as Record<string, unknown>;
    if (!Number.isInteger(port) || Number(port) < 1024 || Number(port) > 65535 || Object.keys(unknown).length)
        throw new Error('Expected http.channel.teams.port between 1024 and 65535');
    if (!Array.isArray(allowedTenants) || !allowedTenants.length || allowedTenants.some(id =>
        typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))
        throw new Error('Expected allowed Entra tenant IDs in http.channel.teams.allowedTenants');
    return {port: Number(port), origin: httpsOrigin(origin, 'http.channel.teams.origin').origin, allowedTenants: [...new Set(allowedTenants.map(id => id.toLowerCase()))]};
}

function authorizationRedirect(origin: unknown): string {
    return new URL('/api/tool-connections/callback', httpsOrigin(origin, 'http.publicOrigin')).href;
}

function httpsOrigin(origin: unknown, setting: string): URL {
    try {
        if (typeof origin !== 'string') throw new Error();
        const url = new URL(origin);
        if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
        return url;
    } catch {throw new Error(`Expected ${setting} to be an HTTPS origin in nestos.json`);}
}

/** Resolve the shared profile, retaining explicit command-line root overrides. */
export async function resolveDataRoot(configDir: string, cwd: string, root?: string, envRoot = process.env.NESTOS_ROOT): Promise<string> {
    if (root !== undefined) return path.resolve(cwd, root);
    const settings = await readSettings(configDir);
    const profile = resolveNestOSProfile({ configDir, settings, env: { NESTOS_ROOT: envRoot },
        resolvePath: (base, relative) => path.resolve(base, relative) });
    return path.resolve(cwd, profile.dataRoot);
}

async function readSettings(configDir: string): Promise<NodeProfileSettings> {
    const file = configurationFilePath(configDir);
    await mkdir(configDir, { recursive: true });
    try { await writeFile(file, JSON.stringify(DEFAULT_NESTOS_SETTINGS, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const raw: unknown = parseUniqueJSON(await readFile(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Expected a NestOS profile object in ${file}`);
    const settings = raw as NodeProfileSettings;
    if (settings.rootDir !== undefined && typeof settings.rootDir !== 'string') throw new Error(`Expected rootDir to be a string in ${file}`);
    return settings;
}

function validateMtlsSettings(value: unknown): void {
    if (value === undefined) return;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected http.mtls to be an object');
    const clients = (value as {clients?: unknown}).clients;
    if (!clients || typeof clients !== 'object' || Array.isArray(clients) || !Object.keys(clients).length)
        throw Object.assign(new Error('Expected http.mtls.clients to be a non-empty certificate-to-user map'), {code: 'CLIENT_POLICY_INVALID'});
}
async function readCertificateClients(configDir: string): Promise<unknown> {
    const settings = await readSettings(configDir);
    if (settings.http?.mtls === undefined) throw Object.assign(new Error('Configured mTLS user mapping was removed'), {code: 'CLIENT_POLICY_INVALID'});
    validateMtlsSettings(settings.http.mtls);
    return settings.http.mtls.clients;
}

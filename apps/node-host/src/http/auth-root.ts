import {parseUniqueJSON} from '../runtime/strict-json';
import {randomUUID} from 'node:crypto';
import {access, constants, lstat, mkdir, readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {canonical, within} from '../runtime/paths';
import {writePrivateJSON} from '../storage/private-json';

export type HttpAuthMode = 'multi-user' | 'single-user-dev';
export const HTTP_AUTH_PROTOCOL = 'nestos-http-explicit-auth-v1';
export interface AuthPaths {root: string; usersDir: string}
const marker = z.strictObject({version: z.literal(1), id: z.uuid(), root: z.string(), users: z.string()});
const mainFile = (root: string) => path.join(root, '_meta', 'http-auth-v1.json');
const peerFile = (usersDir: string) => path.join(usersDir, '.nestos-users-v1.json');

export function authFailure(code: string): never {
    throw Object.assign(new Error(code), {code});
}

export function authMode(flag: unknown, setting?: unknown): HttpAuthMode {
    if (flag !== undefined && setting !== undefined && flag !== setting) authFailure('HTTP_AUTH_MODE_CONFLICT');
    const mode = flag ?? setting;
    if (mode !== 'multi-user' && mode !== 'single-user-dev') authFailure('HTTP_AUTH_MODE_REQUIRED');
    return mode;
}

export function checkAuthMode(options: {authMode: HttpAuthMode; logMode?: string; usersDir?: string; host: string}) {
    if (authMode(options.authMode) === 'multi-user') {
        if (!options.usersDir?.trim()) authFailure('HTTP_USERS_DIR_REQUIRED');
        return;
    }
    if (options.logMode === 'release' || process.env.NESTOS_HTTPD_MODE === 'release' || process.env.NODE_ENV === 'production')
        authFailure('HTTP_DEV_MODE_FORBIDDEN');
    if (options.usersDir || !['127.0.0.1', '::1'].includes(options.host)) authFailure('HTTP_DEV_MODE_LOCAL_ONLY');
}

function validLayout({root, usersDir}: AuthPaths) {
    if (!path.isAbsolute(root) || !path.isAbsolute(usersDir) || within(usersDir, root) ||
        ['_meta', 'etc', 'bin', 'tools'].some(name => within(path.join(root, name), usersDir)))
        authFailure('HTTP_USERS_DIR_OVERLAP');
}

async function directoryId(directory: string, privateMode = true) {
    const info = await lstat(directory, {bigint: true});
    if (!info.isDirectory() || await realpath(directory) !== path.resolve(directory)) authFailure('HTTP_AUTH_DIRECTORY_INVALID');
    if (process.platform !== 'win32') {
        const mode = Number(info.mode & 0o777n);
        if (Number(info.uid) !== process.getuid!() || (mode & (privateMode ? 0o077 : 0o022)) || (mode & 0o700) !== 0o700)
            authFailure('HTTP_AUTH_DIRECTORY_UNSAFE');
    }
    await access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    return info.dev + '/' + info.ino;
}

export async function authDirectoryIds(paths: AuthPaths) {
    validLayout(paths);
    const [root, users] = await Promise.all([directoryId(paths.root, false), directoryId(paths.usersDir),
        directoryId(path.join(paths.root, '_meta'))]);
    return {root, users};
}

export async function readPrivate(file: string): Promise<string | undefined> {
    try {
        const info = await lstat(file);
        if (!info.isFile() || info.size > 64 * 1024 * 1024 || info.nlink !== 1 ||
            process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077)))
            authFailure('HTTP_AUTH_FILE_UNSAFE');
        return await readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

async function readMarker(file: string) {
    const raw = await readPrivate(file);
    if (raw === undefined) return;
    try {return marker.parse(parseUniqueJSON(raw));}
    catch {authFailure('HTTP_AUTH_MARKER_INVALID');}
}

export async function checkEnrollmentTarget(paths: AuthPaths) {
    const [master, peer] = await Promise.all([readMarker(mainFile(paths.root)), readMarker(peerFile(paths.usersDir))]);
    if (master) return checkAuthRoot(paths);
    const ids = await authDirectoryIds(paths);
    if (peer && (peer.root !== ids.root || peer.users !== ids.users)) authFailure('HTTP_AUTH_ROOT_MISMATCH');
}

export async function checkAuthRoot(paths: AuthPaths) {
    const [ids, master, peer] = await Promise.all([authDirectoryIds(paths), readMarker(mainFile(paths.root)), readMarker(peerFile(paths.usersDir))]);
    if (!master || !peer) authFailure('HTTP_AUTH_ROOT_UNINITIALIZED');
    if (master.id !== peer.id || [master,peer].some(row => row.root !== ids.root || row.users !== ids.users))
        authFailure('HTTP_AUTH_ROOT_MISMATCH');
}

export async function checkDevRoot(root: string) {
    if (await readMarker(mainFile(root))) authFailure('HTTP_DEV_MODE_FORBIDDEN');
}

export async function prepareAuthDirectories(paths: AuthPaths) {
    validLayout(paths);
    for (const directory of [paths.root, paths.usersDir, path.join(paths.root, '_meta')]) {
        if (await canonical(directory) !== path.resolve(directory)) authFailure('HTTP_AUTH_DIRECTORY_INVALID');
        await mkdir(directory, {recursive: true, mode: 0o700});
        await directoryId(directory, directory !== paths.root);
    }
}

/** Called only from the explicit offline bootstrap, under the host lock. */
export async function enrollAuthRoot(paths: AuthPaths) {
    const ids = await authDirectoryIds(paths);
    const master = await readMarker(mainFile(paths.root)), peer = await readMarker(peerFile(paths.usersDir));
    if (master) return checkAuthRoot(paths);
    if (peer && (peer.root !== ids.root || peer.users !== ids.users)) authFailure('HTTP_AUTH_ROOT_MISMATCH');
    const value = peer ?? {version: 1, id: randomUUID(), ...ids};
    if (!peer) await writePrivateJSON(peerFile(paths.usersDir), value);
    await writePrivateJSON(mainFile(paths.root), value);
    await checkAuthRoot(paths);
}

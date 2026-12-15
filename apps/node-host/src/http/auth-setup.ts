import {randomUUID} from 'node:crypto';
import {lstat, readdir} from 'node:fs/promises';
import path from 'node:path';
import {acquireHostLock} from '../storage/host-lock';
import {authDirectoryIds, authFailure, checkAuthRoot, checkEnrollmentTarget, enrollAuthRoot, prepareAuthDirectories, type AuthPaths} from './auth-root';
import {migrateAuth, type AuthMigration} from './auth-migration';

async function withLock<T>(paths: AuthPaths, work: () => Promise<T>) {
    await authDirectoryIds(paths);
    const release = await acquireHostLock(path.join(paths.root, '_meta'));
    try {return await work();}
    finally {release();}
}

/** Bootstrap a fresh, explicitly selected home. Existing installations must use the offline migration. */
export async function initializeAuthRoot(paths: AuthPaths) {
    await prepareAuthDirectories(paths);
    return withLock(paths, async () => {
        const names = await readdir(paths.usersDir);
        if (names.some(name => name !== '.nestos-users-v1.json')) authFailure('HTTP_AUTH_MIGRATION_REQUIRED');
        const metadata = await readdir(path.join(paths.root, '_meta'));
        if (metadata.includes('user-permissions')) authFailure('HTTP_AUTH_MIGRATION_REQUIRED');
        await enrollAuthRoot(paths);
    });
}

async function validatePolicyDirectory(input: AuthPaths) {
    await authDirectoryIds(input);
    const dir = path.join(input.root, '_meta', 'user-permissions');
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!info.isDirectory() || process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o022))))
        authFailure('HTTP_AUTH_DIRECTORY_UNSAFE');
}

async function setup(input: AuthMigration, action: string) {
    if (action === 'init') {
        const summary = await migrateAuth(input, 'check');
        await initializeAuthRoot(input);
        return summary;
    }
    await validatePolicyDirectory(input);
    await checkEnrollmentTarget(input);
    if (action === 'plan') return migrateAuth(input, action);
    if (action === 'check') {
        await checkAuthRoot(input);
        return migrateAuth(input, action);
    }
    if (action !== 'apply' && action !== 'rollback') authFailure('HTTP_AUTH_SETUP_INVALID');
    return withLock(input, async () => {
        if (action === 'rollback') await checkAuthRoot(input);
        else await checkEnrollmentTarget(input);
        const summary = await migrateAuth(input, action);
        if (action === 'apply') await enrollAuthRoot(input);
        return summary;
    });
}

export async function runAuthSetup(input: AuthMigration, action: string) {
    const operation = 'http.auth.setup', operationId = randomUUID(), started = Date.now();
    const stage = ['init','check','plan','apply','rollback'].includes(action) ? action : 'invalid';
    try {
        if (stage === 'invalid') authFailure('HTTP_AUTH_SETUP_INVALID');
        const summary = await setup(input, action);
        console.log(JSON.stringify({operation, operationId, stage, result:'success', ...summary, durationMs: Date.now() - started}));
        return summary;
    } catch (error) {
        const raw = (error as NodeJS.ErrnoException).code;
        const code = raw && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'HTTP_AUTH_SETUP_FAILED';
        console.error(JSON.stringify({operation, operationId, stage, result:'failure', code, durationMs: Date.now() - started}));
        throw error;
    }
}

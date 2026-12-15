import type {UserModuleGate} from '../storage/user-module-permissions';
import type {SuperadminHostPort} from '@nestos/app-core';
import {SshStore} from '../terminal/ssh-store';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {FSError} from '@nestos/vfs-core';
import {openLocalFSBackend} from '@nestos/vfsdriver-local';
import {openNodeApplication} from '../runtime/application';
import {closeHostResources, namedCleanup, type HostCleanup} from '../runtime/host-runtime';
import type {GlobalModelAccess} from '@nestos/kernel-adapters/llm/core';
import type {ManagedCellsAccess} from '@nestos/app-core';
import {openApplicationView} from '@nestos/app-core/host';
import {channelDirectory, managedUserChannel, type ChannelHost} from './channel';
import {canonical, within, privateDirectory} from '../runtime/paths';
import {acquireHostLock} from '../storage/host-lock';
import {NodeSqliteSidecarDb} from '../storage/sqlite-sidecar';
import {personalModelStorage} from '../storage/personal-models';
import {UserFiles} from '../storage/user-files';
import {guardHostStorage} from '../storage/host-storage';
import {NodeEditorSwapStore} from '../storage/editor-swaps';
import type {AuditPort} from '../logging/audit-log';
import {validUserId} from './certificates';
import {RuntimeApi} from './runtime-api';
import {SqliteOperationStore} from '../storage/appbus-operations';
import type {ManagedCells} from './managed-cells';
import type {HttpHostOptions} from './start-host';
import {sessionArchiveFiles} from './session-archive-files';
type HttpRuntimeMounts = import('@nestos/app-core').ApplicationRuntimeOptions['additionalMounts'];

export function userAudit(audit: AuditPort, userId: string): AuditPort {
    return {write: event => audit.write({...event, userId}), close: async () => {}};
}
export function userErrorCode(error: unknown, fallback = 'USER_RUNTIME_INITIALIZATION_FAILED'): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}
export {privateDirectory} from '../runtime/paths';
async function openBackend(root: string, meta: string, cleanup: HostCleanup, strictPathChecks: boolean) {
    await privateDirectory(root); await privateDirectory(meta);
    const backend = await openLocalFSBackend({rootDir: root, sidecarDir: meta, durability: 'full', createDb: file => NodeSqliteSidecarDb.open(file)});
    cleanup.push(namedCleanup('shared-storage.close', () => backend.close()));
    return guardHostStorage(backend, root, strictPathChecks);
}

/** One bundle owns all mutable user state; only explicitly mounted definitions are shared. */
export async function openUserApplication(options: HttpHostOptions, userId: string, audit: AuditPort, channelHost?: ChannelHost, managedCells?: ManagedCells, globalModelAccess?: GlobalModelAccess, modules?: UserModuleGate, superadminHost?: SuperadminHostPort) {
    if (!validUserId(userId)) throw new FSError('EACCES', 'Invalid enrolled user identity');
    const cleanup: HostCleanup = [], scoped = userAudit(audit, userId), operationId = randomUUID(), started = Date.now();
    let stage = 'paths';
    scoped.write({event: 'user.runtime.start', operationId, stage, result: 'started'});
    try {
        const home = await privateDirectory(path.join(options.usersDir!, userId)), internal = path.join(home, '.nestos');
        await privateDirectory(internal);
        cleanup.push(namedCleanup('storage.user-lock.release', await acquireHostLock(path.join(internal, 'host-lock'))));
        scoped.write({event: 'user.paths.ready', operationId, stage, result: 'success', durationMs: Date.now() - started});
        stage = 'configuration';
        const mounts = await sharedMounts(options, userId, cleanup);
        scoped.write({event: 'user.configuration.ready', operationId, stage, result: 'success', count: mounts.length, durationMs: Date.now() - started});
        stage = 'storage';
        const host = await openUserRuntime(options, home, internal, mounts, userId, cleanup, managedCells?.forUser(userId, scoped), globalModelAccess, modules, superadminHost);
        scoped.write({event: 'user.storage.ready', operationId, stage, result: 'success', durationMs: Date.now() - started});
        if (options.signal?.aborted) await host.runtime.quiesce();
        const admin = userId === 'admin';
        const channel = channelHost && userChannel(channelHost, host.runtime, internal, options, userId, scoped, modules);
        const closeChannel = onceAsync(() => channel?.close());
        if (channel) cleanup.push(namedCleanup('channel.close', closeChannel));
        const vmmTarget = admin ? undefined : () => options.sshVmmTargets?.[userId];
        const ssh = new SshStore(path.join(internal, 'private', 'ssh-terminal'), vmmTarget);
        stage = 'appbus-operations';
        const operations = await SqliteOperationStore.open(path.join(internal, 'private'));
        cleanup.push(namedCleanup('appbus.operations.close', () => operations.close()));
        const application = new RuntimeApi(Promise.resolve(host.runtime), scoped, false, !admin, path.join(internal, 'private', 'terminal'), ssh, admin, userId, modules, operations);
        cleanup.push(namedCleanup('views.close', () => application.close()));
        scoped.write({event: 'user.runtime.ready', operationId, stage: 'ready', result: 'success', durationMs: Date.now() - started});
        const startChannel = onceAsync(() => channel?.start());
        return {application, runtime: host.runtime, channel, startChannel, cells: host.runtime.projects.remoteMounts, projects: host.runtime.projects, models: host.runtime.llmDriver,
            startBackground: () => {host.runtime.startBackground?.(); void startChannel().catch(() => {});},
            quiesce: onceAsync(async () => {try {await closeChannel();} finally {await host.runtime.quiesce();}}),
            close: onceAsync(() => closeUser(cleanup, scoped))};
    } catch (error) {
        scoped.write({event: 'user.runtime.failed', operationId, stage, result: 'failure', code: userErrorCode(error), durationMs: Date.now() - started});
        try {await closeHostResources(cleanup);} catch {scoped.write({event: 'user.runtime.cleanup.failed', operationId, result: 'failure', code: 'USER_CLEANUP_FAILED'});}
        throw error;
    }
}

function userChannel(host: ChannelHost, runtime: import('@nestos/app-core').ApplicationRuntime, internal: string, options: HttpHostOptions,
    userId: string, audit: AuditPort, modules?: UserModuleGate) {
    const open = () => host.open({ownerId: userId, directory: channelDirectory(internal),
        siteOrigin: options.authorizationRedirectUri && new URL(options.authorizationRedirectUri).origin,
        openApplication: () => openApplicationView(runtime, {configurationReadonly: userId !== 'admin'}),
        authorized: async () => modules?.allows('channel.use') !== false && (await options.certificates.users?.())?.includes(userId) === true});
    return modules ? managedUserChannel(open, modules, error => audit.write({event: 'channel.policy.update', operationId: randomUUID(),
        stage: 'synchronize', result: 'failure', code: userErrorCode(error), durationMs: 0})) : open();
}

function onceAsync(work: () => Promise<void> | undefined) {
    let result: Promise<void> | undefined;
    return () => result ??= Promise.resolve().then(work);
}

export async function validateUserHostPaths(options: HttpHostOptions): Promise<void> {
    const [users, root, web] = await Promise.all([options.usersDir!, options.root, options.staticDir].map(value => canonical(path.resolve(value))));
    const audit = await canonical(path.resolve(options.auditFile));
    const internals = ['etc', '_meta', 'tools', 'bin'].map(name => path.join(root, name));
    if (within(web, users) || within(users, web) || within(web, root) || within(web, audit)
        || within(users, root) || users === root || within(users, audit) || internals.some(internal => within(internal, users) || within(users, internal)))
        throw new FSError('EINVAL', 'User bundles, shared configuration, static UI and audit paths must not overlap');
    await privateDirectory(users);
}

async function sharedMounts(options: HttpHostOptions, userId: string, cleanup: HostCleanup): Promise<NonNullable<HttpRuntimeMounts>> {
    const mounts: NonNullable<HttpRuntimeMounts> = [];
    for (const name of ['llm', 'agents', 'flows', 'kanban']) {
        const backend = await openBackend(path.join(options.root, 'etc', name), path.join(options.root, 'etc', '_meta', name), cleanup, options.strictPathChecks ?? false);
        mounts.push({path: ['llm','kanban'].includes(name) ? `/etc/${name}` : `/home/admin/${name}`, backend,
            options: {readonly: userId !== 'admin', crossMountStrategy: 'deny'}});
    }
    return mounts;
}
async function openUserRuntime(options: HttpHostOptions, home: string, internal: string, mounts: NonNullable<HttpRuntimeMounts>, userId: string, cleanup: HostCleanup, managedCellsAccess?: ManagedCellsAccess, globalModelAccess?: GlobalModelAccess, modules?: UserModuleGate, superadminHost?: SuperadminHostPort) {
    const state = path.join(internal, 'state'), configurationReadonly = userId !== 'admin';
    await privateDirectory(state); await privateDirectory(path.join(internal, 'meta')); await privateDirectory(path.join(internal, 'private'));
    const host = await openNodeApplication({root: state, sidecar: path.join(internal, 'meta'), authDir: path.join(internal, 'private'),
        oauthApplicationsDirectory: path.join(options.authDir, 'tool-oauth-applications'), authorizationRedirectUri: options.authorizationRedirectUri, createFs: () => new UserFiles(state, home, options.strictPathChecks ?? false), strictPathChecks: options.strictPathChecks ?? false,
        toolPackages: {canManage: !configurationReadonly, directories: configurationReadonly ? [] : undefined, dataDirectory: path.join(options.root, 'tools'), registryFile: path.join(options.root, 'etc', 'tool-packages.json')},
        auditFile: path.join(internal, 'logs', 'audit.jsonl'), runtime: {startupMode: 'server', ownerKind: 'httpd', accountId: userId, additionalMounts: mounts, sessionArchiveFiles: sessionArchiveFiles(home),
            sharedLlmConfiguration: true, configurationReadonly, cellsConfigurationReadonly: configurationReadonly, managedCellsAccess, globalModelAccess, moduleAuthorization: modules?.require, superadminHost,
            personalModels: personalModelStorage(path.join(internal, 'private'), userId), costStorageRoot: '/var/lib/accounting'}});
    cleanup.push(namedCleanup('runtime.close', host.close));
    if (options.editorSwap?.enabled) {
        const swap = await NodeEditorSwapStore.start(path.join(internal, 'swap'), state, options.staticDir);
        host.runtime.editorSwapStore = swap; cleanup.push(() => swap.dispose());
    }
    return host;
}
async function closeUser(cleanup: HostCleanup, audit: AuditPort): Promise<void> {
    const started = Date.now(), operationId = randomUUID();
    try {await closeHostResources(cleanup); audit.write({event: 'user.runtime.closed', operationId, result: 'success', durationMs: Date.now() - started});}
    catch (error) {audit.write({event: 'user.runtime.closed', operationId, result: 'failure', code: userErrorCode(error), durationMs: Date.now() - started}); throw error;}
}

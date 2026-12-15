import {CELLS_MANAGEMENT_ENDPOINT, HOST_AUDIT_ENDPOINT} from '@nestos/app-contracts';
import {hostAuditApi} from './host-audit-api';
import {cellsManagementApi} from './cells-management-api';
import {traceHostCleanup} from '../runtime/host-cleanup';
import {HostExtensions} from '../extensions/registry';
import type {IncomingMessage, ServerResponse} from './message-types';
import type {TLSSocket} from 'node:tls';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {FSError} from '@nestos/vfs-core';
import {AuditLog, type AuditPort} from '../logging/audit-log';
import {acquireHostLock} from '../storage/host-lock';
import {closeHostResources, namedCleanup, type HostCleanup} from '../runtime/host-runtime';
import {authenticatesStartup, createHttpServer, unavailableChannel} from './http-server';
import {channelRoute, hasChannelState, loadChannelHost, type ChannelHost} from './channel';
import {PERSONAL_MODELS_ENDPOINT, GLOBAL_MODEL_BUDGETS_ENDPOINT, USER_MODULE_PERMISSIONS_ENDPOINT} from '@nestos/app-contracts/user-permissions';
import {UserModulePermissions} from '../storage/user-module-permissions';
import {userModulesApi} from './user-modules-api';
import {UserAccounts} from './user-accounts';
import {userAccountsApi} from './user-accounts-api';
import {AUTH_ACTIVITY_ENDPOINT, SERVER_CA_CERTIFICATE_ENDPOINT, USER_ACCOUNTS_ENDPOINT, USER_VMM_ENDPOINT, OWN_CELLS_PROJECTS_ENDPOINT} from '@nestos/app-contracts/user-permissions';
import type {CertificateAuth} from './certificates';
import {GlobalModelBudgets} from '../storage/global-model-budgets';
import {billedHarnessForProfile, type HarnessBudgetScope} from '../storage/harness-model-budgets';
import {stopManagedHarnessTurns} from './harness-budget-stop';
import {globalModelBudgetsApi} from './global-model-budgets-api';
import {personalModelsApi} from './personal-models-api';
import {checkAuthMode, checkAuthRoot} from './auth-root';
import {ManagedCells} from './managed-cells';
import {CellsIdentities} from './cells-identities';
import {userVmmApi} from './user-vmm-api';
import {ownVmmProjectsApi} from './own-vmm-projects-api';
import {OwnVmmPreparation} from '@nestos/vmmmanager';
import {cellsIdentityApi} from './user-permissions-api';
import type {HttpHostOptions} from './start-host';
import {openUserApplication, privateDirectory, userAudit, userErrorCode, validateUserHostPaths} from './user-application';
import {createMultiUserSuperadminHostPort, SuperadminScheduleIndex} from './superadmin-host';
import type {SuperadminHostPort} from '@nestos/app-core';
import type {UserModuleGate} from '../storage/user-module-permissions';
import {McpGrants} from '../storage/mcp-grants';
import {tunnelKey} from './mcp-tunnel-key';
import {createMcpEndpoint} from './mcp-endpoint';
import {PasswordSessions} from './password-sessions';

type UserApplication = Awaited<ReturnType<typeof openUserApplication>>;
/** Registry keys come from the HTTP authentication boundary. */
export class UserApplications {
    private readonly users = new Map<string, Promise<UserApplication>>();
    private closed = false;
    private backgroundReady = false;
    private readonly managedCells?: ManagedCells;
    constructor(private readonly options: HttpHostOptions, private readonly audit: AuditPort, private readonly channelHost?: ChannelHost, identities?: CellsIdentities, private readonly budgets?: GlobalModelBudgets, private readonly modulePermissions?: UserModulePermissions, private readonly superadminFactory?: (userId: string, gate?: UserModuleGate) => SuperadminHostPort) {
        if (identities && options.certificates.users) this.managedCells = new ManagedCells(identities, options.certificates.users,
            async () => (await this.get('admin')).cells, (userId, serverId, profileId) => {
                const harness = billedHarnessForProfile(userId, profileId);
                if (harness && options.sshVmmTargets?.[userId]?.vmId === serverId)
                    budgets?.harnesses.require({userId, vmId: serverId, harness});
            }, userId => options.sshVmmTargets?.[userId]?.vmId,
            serverId => Object.keys(options.sshVmmTargets ?? {}).find(userId => options.sshVmmTargets?.[userId]?.vmId === serverId));
    }
    async proxySource(userId:string,projectId:string,nativeProfileId?:string) {
        const mounts=(await this.get(userId)).cells;
        if(!this.managedCells||!mounts)throw new FSError('ECAPABILITY','Managed Cells access unavailable');
        const source=await this.managedCells.proxySource(userId,projectId,mounts,nativeProfileId);
        return {...source,tunnelKey:()=>tunnelKey(this.options.root,source.serverId,source.principalId)};
    }
    listCellsProjects(userId: string, serverId: string) {
        if (!this.managedCells) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        return this.managedCells.list(userId, serverId);
    }
    listCellsHarnessOptions(userId: string, serverId: string, serverProjectId: string) {
        if (!this.managedCells) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        return this.managedCells.harnessOptions(userId, serverId, serverProjectId);
    }
    listAssignedCellsProjects(userId: string, serverId: string) {
        if (!this.managedCells) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        return this.managedCells.listAssigned(userId, serverId, async id => (await this.get(id)).projects);
    }
    assignCellsProject(input: unknown, authorize: () => Promise<boolean>) {
        if (!this.managedCells) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        return this.managedCells.apply(input, async id => (await this.get(id)).projects, authorize);
    }
    ownCellsProjects(userId: string) {
        if (!this.managedCells) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        return this.managedCells.ownList(userId, async id => (await this.get(id)).projects);
    }
    mountOwnCellsProject(userId: string, project: string, authorize: () => Promise<boolean>, loginStarted?: number) {
        if (!this.managedCells) throw new FSError('ECAPABILITY', 'Managed Cells access unavailable');
        return this.managedCells.ownMount(userId, project, async id => (await this.get(id)).projects, authorize, loginStarted);
    }
    markReady(): void {
        if (this.closed || this.backgroundReady) return;
        this.backgroundReady = true;
        for (const opening of this.users.values()) void opening.then(user => { if (!this.closed) user.startBackground(); }).catch(() => {});
        void this.restoreHarnessStops().catch(error => this.audit.write({event: 'harness.budget.stop', operationId: randomUUID(),
            stage: 'restore', result: 'failure', code: userErrorCode(error, 'HARNESS_QUOTA_RESTORE_FAILED')}));
    }
    get(userId: string): Promise<UserApplication> {
        if (this.closed) return Promise.reject(new FSError('ECAPABILITY', 'User runtimes are stopping'));
        if (this.modulePermissions?.active(userId) === false) return Promise.reject(new FSError('EACCES', 'NestOS account disabled'));
        const stopping = this.stoppingUsers.get(userId);
        if (stopping) return stopping.then(() => this.get(userId));
        let opening = this.users.get(userId);
        if (!opening) {
            if (this.users.size >= 100) return Promise.reject(new FSError('EBUSY', 'User runtime limit reached'));
            const gate = this.modulePermissions?.forUser(userId);
            opening = openUserApplication(this.options, userId, this.audit, this.channelHost, this.managedCells,
                this.modelAccess(userId), gate, this.superadminFactory?.(userId, gate)).then(user => {
                if (this.backgroundReady && !this.closed && this.modulePermissions?.active(userId) !== false) user.startBackground();
                return user;
            });
            this.users.set(userId, opening);
            void opening.catch(() => {if (this.users.get(userId) === opening) this.users.delete(userId);});
        }
        return opening;
    }
    private modelAccess(userId: string) {
        const enrolled = this.options.certificates.users;
        return enrolled && this.budgets?.forUser(userId, enrolled, this.audit,
            async (providerId, modelId) => (await this.get('admin')).models.getBudgetRates(providerId, modelId));
    }
    private readonly harnessStops = new Map<string, Promise<void>>();
    stopHarness(scope: HarnessBudgetScope, period: string, operationId: string): Promise<void> {
        const key = JSON.stringify([scope.userId, scope.vmId, scope.harness, period]);
        const running = this.harnessStops.get(key);
        if (running) return running;
        const task = this.interruptHarness(scope, period, operationId).finally(() => this.harnessStops.delete(key));
        this.harnessStops.set(key, task);
        return task;
    }
    private async restoreHarnessStops() {
        for (const scope of this.budgets?.harnesses.blocked() ?? []) {
            if (this.closed) return;
            await this.stopHarness(scope, scope.period, randomUUID());
        }
    }
    private async interruptHarness(scope: HarnessBudgetScope, period: string, operationId: string): Promise<void> {
        const started = Date.now(), operation = 'harness.budget.stop';
        const isBlocked = () => {
            if (this.closed) return false;
            const row = this.budgets?.harnesses.overview(scope);
            return row?.period === period && !!row.blockedUntil
                && this.options.sshVmmTargets?.[scope.userId]?.vmId === scope.vmId;
        };
        const target = {userId: scope.userId, cellsServerId: scope.vmId, targetId: scope.harness};
        try {
            if (!isBlocked()) return;
            const stopped = await stopManagedHarnessTurns((await this.get(scope.userId)).projects, scope, period, isBlocked);
            this.audit.write({...target, event: operation, operationId, stage: 'interrupt', result: 'success',
                count: stopped, durationMs: Date.now() - started});
        } catch (error) {
            this.audit.write({...target, event: operation, operationId, stage: 'interrupt', result: 'failure',
                code: userErrorCode(error, 'HARNESS_QUOTA_STOP_PENDING'), durationMs: Date.now() - started});
        }
    }
    private readonly stoppingUsers = new Map<string, Promise<void>>();
    stopInactive(userId: string, removed = false): Promise<void> {
        const pending = this.stoppingUsers.get(userId);
        if (pending) return pending;
        const opening = this.users.get(userId);
        if (!opening || (!removed && this.modulePermissions?.active(userId) !== false)) return Promise.resolve();
        const stopping = opening.then(async user => {
            user.application.endStreams();
            try {await user.quiesce();} finally {await user.close();}
        }).finally(() => {
            if (this.users.get(userId) === opening) this.users.delete(userId);
            this.stoppingUsers.delete(userId);
        });
        this.stoppingUsers.set(userId, stopping);
        return stopping;
    }
    async handle(request: IncomingMessage, response: ServerResponse, authorize?: () => Promise<boolean>, userId?: string): Promise<void> {
        if (!userId || !authorize) throw new FSError('EACCES', 'Authenticated user required');
        if (request.headers['x-nestos-user'] !== undefined && request.headers['x-nestos-user'] !== userId)
            throw new FSError('EACCES', 'Authenticated user changed; reload this page');
        const pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
        if (authenticatesStartup(pathname, request.method)) response.setHeader('X-NestOS-Authenticated-User', userId);
        const channel = channelRoute(pathname);
        if (channel && !this.channelHost) return unavailableChannel(request, response);
        const app = await this.get(userId);
        if (channel) {
            this.modulePermissions?.forUser(userId).require('channel.use');
            await app.startChannel();
            await app.channel!.handle(request, response);
            return;
        }
        await app.application.handle(request, response, authorize);
    }
    endStreams(): void {for (const value of this.users.values()) void value.then(user => user.application.endStreams()).catch(() => {});}
    private quiescing?: Promise<void>;
    quiesce(): Promise<void> {
        this.closed = true;
        return this.quiescing ??= (async () => {
            const acknowledgements = await Promise.allSettled([...this.users.values()].map(async (ready, index) => traceHostCleanup(`user-${index + 1}.quiesce`, () => ready.then(user => user.quiesce()))));
            const failures = acknowledgements.flatMap(row => row.status === 'rejected' ? [row.reason] : []);
            if (failures.length) throw new AggregateError(failures, 'USER_QUIESCE_FAILED');
        })();
    }
    async close(): Promise<void> {
        await this.quiesce();
        const ready = await Promise.allSettled(this.users.values()); this.users.clear();
        await closeHostResources(ready.flatMap(value => value.status === 'fulfilled' ? [value.value.close] : []));
    }
}

export async function startUserHost(options: HttpHostOptions) {
    checkAuthMode(options);
    const paths = {root: options.root, usersDir: options.usersDir!};
    await checkAuthRoot(paths);
    const baseUsers = options.certificates.users;
    if (!options.certificates.identity || !baseUsers) throw new Error('Multi-user hosting requires certificate-to-user enrollment');
    const cleanup: HostCleanup = [], audit = new AuditLog(options.auditFile), operationId = randomUUID(), started = Date.now();
    try {
        await audit.initialize(); cleanup.push(namedCleanup('audit.close', () => audit.close()));
        await validateUserHostPaths(options);
        await privateDirectory(path.join(options.root, '_meta'));
        cleanup.push(namedCleanup('storage.host-lock.release', await acquireHostLock(path.join(options.root, '_meta'))));
        await checkAuthRoot(paths);
        const channel = await loadChannelHost(options);
        if (channel?.close) cleanup.push(namedCleanup('channel.host.close', async () => {await channel.close?.();}));
        await channel?.start?.();
        const permissionsDirectory = path.join(options.root, '_meta', 'user-permissions');
        const identities = await CellsIdentities.open(permissionsDirectory);
        const modules = await UserModulePermissions.open(permissionsDirectory, audit);
        const accounts = await UserAccounts.open(permissionsDirectory, options.certificates, modules, options.usersDir!, options.passwordLogin, options.passwordLoginPort);
        if (options.passwordLogin && !accounts) throw new Error('Password login requires managed user accounts');
        const passwords = options.passwordLogin && accounts
            ? await PasswordSessions.open(permissionsDirectory, id => accounts.loginPassword(id), audit) : undefined;
        if (passwords) cleanup.push(namedCleanup('password.sessions.close', async () => passwords.close()));
        const enrolledUsers = accounts ? () => accounts.enrolled() : baseUsers;
        const effective = {...options, certificates: accounts?.certificates() ?? activeCertificates(options.certificates, modules)};
        const grants = await McpGrants.open(permissionsDirectory, modules, audit, async (id,fp) =>
            accounts ? accounts.isEnrolled(id,fp) : (await options.certificates.enrollments?.())?.some(([key,user])=>key===fp&&user===id)===true,
            fp => accounts?.certificateRevision(fp) ?? 0);
        cleanup.push(namedCleanup('mcp.grants.close', () => grants.close()));
        const budgets = await GlobalModelBudgets.open(permissionsDirectory);
        cleanup.push(namedCleanup('model.ledger.close', budgets.close));
        const scheduleIndex = await SuperadminScheduleIndex.open(path.join(options.root, '_meta'));
        const users = new UserApplications(effective, audit, channel, identities, budgets, modules,
            (userId, gate) => ({...createMultiUserSuperadminHostPort({
                userId,
                logMode: options.logMode,
                auditFile: options.auditFile,
                audit,
                enrolledUsers,
                modules,
                gate,
                accounts,
                budgets,
                scheduleIndex,
            }),verifyDelegation: (id, grant) => grants.verifyCurrent(userId,grant.grantId,id,grant.branch,grant.scope)}));
        const mcp = createMcpEndpoint({grants, modules, audit, resolveProxy:users.proxySource.bind(users), runtime: async id => (await users.get(id)).runtime});
        cleanup.push(namedCleanup('users.close', () => users.close()));
        // Seed shared definitions via admin before listen; open other enrolled users lazily on demand.
        const enrolled = await effective.certificates.users!();
        if (!enrolled.includes('admin')) throw new FSError('EINVAL', 'Multi-user hosting requires an enrolled admin certificate');
        if (!options.signal?.aborted) await users.get('admin');
        const cellsPermissions = cellsIdentityApi(identities, audit, enrolledUsers,
            async () => (await users.get('admin')).cells, {
                assign: (input, authorize) => users.assignCellsProject(input, authorize),
                list: (userId, serverId) => users.listCellsProjects(userId, serverId),
                listAssigned: (userId, serverId) => users.listAssignedCellsProjects(userId, serverId),
                harnessOptions: (userId, serverId, projectId) => users.listCellsHarnessOptions(userId, serverId, projectId),
            });
        const modelPermissions = personalModelsApi(audit, async id => (await users.get(id)).models);
        const modelBudgets = globalModelBudgetsApi(budgets, audit, enrolledUsers,
            async () => (await users.get('admin')).models, userId => options.sshVmmTargets?.[userId]?.vmId, users.stopHarness.bind(users));
        const moduleApi = userModulesApi(modules, audit, enrolledUsers, async id => {
            grants.invalidate(id);
            passwords?.revoke(id);
            await users.stopInactive(id);
        });
        const accountsApi = accounts && userAccountsApi(accounts, effective.certificates, audit, options.auditFile, id => users.stopInactive(id, true),
            (id, fingerprint, passwordOnly) => {
                if (!passwordOnly) grants.invalidate(id, fingerprint);
                server.revokeLogin(id, fingerprint, passwordOnly);
                passwordServer?.revokeLogin(id, fingerprint, passwordOnly);
            });
        const vmms = userVmmApi(audit, enrolledUsers);
        const cellsManagement = cellsManagementApi(audit);
        const hostAudit = hostAuditApi(options.auditFile);
        const ownVmmPreparation = new OwnVmmPreparation(users, audit, id => options.sshVmmTargets?.[id]?.vmId,
            id => effective.certificates.users!().then(active => active.includes(id)));
        cleanup.push(namedCleanup('user.vmm.prepare.close', () => ownVmmPreparation.close()));
        const ownProjects = ownVmmProjectsApi(users, ownVmmPreparation, audit);
        const userPermissions: import('./user-permissions-api').UserPermissionsApi = (request, ...args) => {
            const endpoint = new URL(request.url ?? '/', 'https://localhost').pathname;
            if (endpoint === USER_ACCOUNTS_ENDPOINT || endpoint === AUTH_ACTIVITY_ENDPOINT || endpoint === SERVER_CA_CERTIFICATE_ENDPOINT) {
                if (!accountsApi) throw new FSError('ECAPABILITY', 'Account administration is unavailable');
                return accountsApi(request, ...args);
            }
            if (endpoint === OWN_CELLS_PROJECTS_ENDPOINT) return ownProjects(request, ...args);
            if (endpoint === HOST_AUDIT_ENDPOINT) return hostAudit(request, ...args);
            if (endpoint === CELLS_MANAGEMENT_ENDPOINT) return cellsManagement(request, ...args);
            if (endpoint === USER_VMM_ENDPOINT) return vmms(request, ...args);
            if (endpoint === USER_MODULE_PERMISSIONS_ENDPOINT) return moduleApi(request, ...args);
            if (endpoint === PERSONAL_MODELS_ENDPOINT) return modelPermissions(request, ...args);
            if (endpoint === GLOBAL_MODEL_BUDGETS_ENDPOINT) return modelBudgets(request, ...args);
            return cellsPermissions(request, ...args);
        };
        const extensions = await HostExtensions.open(options.authDir, audit, () => effective.certificates.users!());
        cleanup.push(namedCleanup('extensions.close', () => extensions.close()));
        const serverOptions: Parameters<typeof createHttpServer>[0] = {mcp, userPermissions, certificates: effective.certificates, staticDir: options.staticDir, audit, application: users, multiUser: true, extensions,
            userAudit: id => userAudit(audit, id), build: {mode: options.logMode ?? 'standalone', version:process.env.NESTOS_HTTPD_VERSION,serviceId:process.env.NESTOS_HTTPD_SERVICE_ID}};
        const passwordPort = options.passwordLoginPort;
        if (passwordPort !== undefined && (!passwords || (passwordPort !== 0 && passwordPort === options.port))) throw new Error('Password listener requires a separate port');
        const server = createHttpServer({...serverOptions, accountManagement: !!accountsApi,
            onPasswordLogin: id => ownVmmPreparation.start(id, randomUUID()),
            passwords: passwordPort === undefined ? passwords : undefined, passwordLoginAddresses: options.passwordLoginAddresses});
        const passwordServer = passwordPort === undefined ? undefined : createHttpServer({...serverOptions, passwords, passwordOnly: true,
            onPasswordLogin: id => ownVmmPreparation.start(id, randomUUID())});
        let serverClosing: Promise<void> | undefined;
        const stopServer = () => serverClosing ??= (async () => {users.endStreams(); await Promise.all([server.stop(), passwordServer?.stop()]);})();
        cleanup.push(namedCleanup('server.close', stopServer));
        await listenUserServer(server, options);
        if (passwordServer && passwordPort !== undefined)
            await listenUserServer(passwordServer, {...options, host: '127.0.0.1', port: passwordPort});
        users.markReady();
        if (channel && !options.signal?.aborted) void restoreChannelUsers(users, options, enrolled, audit);
        if (!options.signal?.aborted) void restoreSuperadminUsers(users, scheduleIndex, options, enrolled, modules, audit);
        audit.write({event: 'server.started', operationId, stage: 'listen', result: 'success', count: enrolled.length, durationMs: Date.now() - started});
        console.log(`NestOS HTTPS UI: https://${options.host}:${(server.address() as {port: number}).port}\n${passwordServer ? `Ordinary user password login: https://127.0.0.1:${(passwordServer.address() as {port: number}).port}/login` : passwords ? 'Ordinary user password login enabled on the shared listener' : 'Client certificate required'}\nAudit log: ${options.auditFile}`);
        let closing: Promise<void> | undefined;
        return {server, passwordServer, close: () => closing ??= (async () => {
            await Promise.all([stopServer(), users.quiesce()]);
            await closeHostResources(cleanup);
        })()};
    } catch (error) {
        audit.write({event: 'server.start.failed', operationId, stage: 'startup', result: 'failure', code: userErrorCode(error, 'HTTP_START_FAILED'), durationMs: Date.now() - started});
        try {await closeHostResources(cleanup);} catch { /* Preserve the startup error. */ }
        throw error;
    }
}
function activeCertificates(base: CertificateAuth, permissions: UserModulePermissions) {
    const identity = async (socket: TLSSocket) => {
        const id = await base.identity!(socket);
        return id && permissions.active(id) ? id : undefined;
    };
    return {...base, decision: undefined, identity, accepts: async (socket: TLSSocket) => Boolean(await identity(socket)),
        users: async () => (await base.users!()).filter(id => permissions.active(id))};
}

async function restoreChannelUsers(users: UserApplications, options: HttpHostOptions, enrolled: string[], audit: AuditPort) {
    for (const userId of enrolled) {
        if (userId === 'admin' || options.signal?.aborted) continue;
        const started = Date.now(), operationId = randomUUID();
        try {if (await hasChannelState(options.usersDir!, userId, options.channel)) await users.get(userId);}
        catch (error) {audit.write({event: 'channel.restore.failed', operationId, userId, stage: 'channel.restore', result: 'failure',
            code: userErrorCode(error), durationMs: Date.now() - started});}
    }
}

async function restoreSuperadminUsers(
    users: UserApplications,
    scheduleIndex: SuperadminScheduleIndex,
    options: HttpHostOptions,
    enrolled: string[],
    modules: UserModulePermissions,
    audit: AuditPort,
) {
    const enrolledSet = new Set(enrolled);
    for (const userId of scheduleIndex.usersToRecover()) {
        if (userId === 'admin' || options.signal?.aborted) continue;
        if (!enrolledSet.has(userId) || !modules.active(userId)) continue;
        const started = Date.now(), operationId = randomUUID();
        try { await users.get(userId); }
        catch (error) {
            audit.write({
                event: 'superadmin.schedule.restore.failed',
                operationId,
                userId,
                stage: 'superadmin.restore',
                result: 'failure',
                code: userErrorCode(error),
                durationMs: Date.now() - started,
            });
        }
    }
}

function listenUserServer(server: ReturnType<typeof createHttpServer>, options: HttpHostOptions): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject); server.listen({host: options.host, port: options.port, backlog: options.backlog}, () => {server.off('error', reject); resolve();});
    });
}

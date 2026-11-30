import {traceHostCleanup} from '../runtime/host-cleanup';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {TLSSocket} from 'node:tls';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {FSError} from '@nestos/vfs-core';
import {AuditLog, type AuditPort} from '../logging/audit-log';
import {acquireHostLock} from '../storage/host-lock';
import {closeHostResources, namedCleanup, type HostCleanup} from '../runtime/host-runtime';
import {createHttpServer, unavailableChannel} from './http-server';
import {channelRoute, hasChannelState, loadChannelHost, type ChannelHost} from './channel';
import type {HttpHostOptions} from './start-host';
import {openUserApplication, privateDirectory, userAudit, userErrorCode, validateUserHostPaths} from './user-application';

type UserApplication = Awaited<ReturnType<typeof openUserApplication>>;
/** Registry keys come exclusively from an authenticated certificate, never a browser parameter. */
export class UserApplications {
    private readonly users = new Map<string, Promise<UserApplication>>();
    private closed = false;
    private backgroundReady = false;
    constructor(private readonly options: HttpHostOptions, private readonly audit: AuditPort, private readonly channelHost?: ChannelHost) {}
    markReady(): void {
        if (this.closed || this.backgroundReady) return;
        this.backgroundReady = true;
        for (const opening of this.users.values()) void opening.then(user => { if (!this.closed) user.startBackground(); }).catch(() => {});
    }
    get(userId: string): Promise<UserApplication> {
        if (this.closed) return Promise.reject(new FSError('ECAPABILITY', 'User runtimes are stopping'));
        let opening = this.users.get(userId);
        if (!opening) {
            if (this.users.size >= 100) return Promise.reject(new FSError('EBUSY', 'User runtime limit reached'));
            opening = openUserApplication(this.options, userId, this.audit, this.channelHost).then(user => {
                if (this.backgroundReady && !this.closed) user.startBackground();
                return user;
            });
            this.users.set(userId, opening);
            void opening.catch(() => {if (this.users.get(userId) === opening) this.users.delete(userId);});
        }
        return opening;
    }
    async handle(request: IncomingMessage, response: ServerResponse, authorize?: () => Promise<boolean>): Promise<void> {
        const userId = await this.options.certificates.identity?.(request.socket as TLSSocket);
        if (!userId) throw new FSError('EACCES', 'Enrolled user certificate required');
        if (request.headers['x-nestos-user'] !== undefined && request.headers['x-nestos-user'] !== userId)
            throw new FSError('EACCES', 'Certificate user changed; reload this page');
        if(request.method==='POST'&&new URL(request.url??'/','https://localhost').pathname==='/api/application')
            response.setHeader('X-NestOS-Authenticated-User',userId);
        const channel = channelRoute(new URL(request.url ?? '/', 'https://localhost').pathname);
        if (channel && !this.channelHost) return unavailableChannel(request, response);
        const app = await this.get(userId);
        if (channel) {
            await app.startChannel();
            await app.channel!.handle(request, response);
            return;
        }
        await app.application.handle(request, response, async () => Boolean(await authorize?.()) &&
            await this.options.certificates.identity?.(request.socket as TLSSocket) === userId);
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
    if (!options.certificates.identity || !options.certificates.users) throw new Error('Multi-user hosting requires certificate-to-user enrollment');
    const cleanup: HostCleanup = [], audit = new AuditLog(options.auditFile), operationId = randomUUID(), started = Date.now();
    try {
        await audit.initialize(); cleanup.push(namedCleanup('audit.close', () => audit.close()));
        await validateUserHostPaths(options);
        await privateDirectory(path.join(options.root, '_meta'));
        cleanup.push(namedCleanup('storage.host-lock.release', await acquireHostLock(path.join(options.root, '_meta'))));
        const channel = await loadChannelHost(options);
        const users = new UserApplications(options, audit, channel); cleanup.push(namedCleanup('users.close', () => users.close()));
        // Seed shared definitions via admin before listen; open other enrolled users lazily on demand.
        const enrolled = await options.certificates.users();
        if (!enrolled.includes('admin')) throw new FSError('EINVAL', 'Multi-user hosting requires an enrolled admin certificate');
        if (!options.signal?.aborted) await users.get('admin');
        const server = createHttpServer({certificates: options.certificates, staticDir: options.staticDir, audit, application: users, multiUser: true,
            userAudit: id => userAudit(audit, id), build: {mode: options.logMode ?? 'standalone', version:process.env.NESTOS_HTTPD_VERSION,serviceId:process.env.NESTOS_HTTPD_SERVICE_ID}});
        let serverClosing: Promise<void> | undefined;
        const stopServer = () => serverClosing ??= (async () => {users.endStreams(); await stopUserServer(server);})();
        cleanup.push(namedCleanup('server.close', stopServer));
        await listenUserServer(server, options);
        users.markReady();
        if (channel && !options.signal?.aborted) void restoreChannelUsers(users, options, enrolled, audit);
        audit.write({event: 'server.started', operationId, stage: 'listen', result: 'success', count: enrolled.length, durationMs: Date.now() - started});
        console.log(`NestOS HTTPS UI: https://${options.host}:${(server.address() as {port: number}).port}\nClient certificate required; multi-user hosting enabled\nAudit log: ${options.auditFile}`);
        let closing: Promise<void> | undefined;
        return {server, close: () => closing ??= (async () => {
            await Promise.all([stopServer(), users.quiesce()]);
            await closeHostResources(cleanup);
        })()};
    } catch (error) {
        audit.write({event: 'server.start.failed', operationId, stage: 'startup', result: 'failure', code: userErrorCode(error, 'HTTP_START_FAILED'), durationMs: Date.now() - started});
        try {await closeHostResources(cleanup);} catch { /* Preserve the startup error. */ }
        throw error;
    }
}
async function restoreChannelUsers(users: UserApplications, options: HttpHostOptions, enrolled: string[], audit: AuditPort) {
    for (const userId of enrolled) {
        if (userId === 'admin' || options.signal?.aborted) continue;
        const started = Date.now(), operationId = randomUUID();
        try {if (await hasChannelState(options.usersDir!, userId)) await users.get(userId);}
        catch (error) {audit.write({event: 'channel.restore.failed', operationId, userId, stage: 'channel.restore', result: 'failure',
            code: userErrorCode(error), durationMs: Date.now() - started});}
    }
}

async function stopUserServer(server: ReturnType<typeof createHttpServer>): Promise<void> {
    await new Promise<void>(resolve => {
        const deadline = setTimeout(() => server.closeAllConnections(), 5000); deadline.unref();
        server.close(() => {clearTimeout(deadline); resolve();}); server.closeIdleConnections();
    });
}

function listenUserServer(server: ReturnType<typeof createHttpServer>, options: HttpHostOptions): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject); server.listen({host: options.host, port: options.port, backlog: options.backlog}, () => {server.off('error', reject); resolve();});
    });
}

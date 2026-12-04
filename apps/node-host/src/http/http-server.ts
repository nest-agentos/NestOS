import {ConnectionDiagnostics,connectionId,countConnectionRequest} from '../logging/connection-diagnostics';
import {CELLS_IDENTITY_ENDPOINT, CELLS_PROJECT_ACCESS_ENDPOINT, PERSONAL_MODELS_ENDPOINT, GLOBAL_MODEL_BUDGETS_ENDPOINT, USER_MODULE_PERMISSIONS_ENDPOINT, USER_PERMISSIONS_HEADER, NATIVE_SESSION_RECOVERY_ENDPOINT} from '@nestos/app-contracts';
import {AUTH_ACTIVITY_ENDPOINT, SERVER_CA_CERTIFICATE_ENDPOINT, USER_ACCOUNTS_ENDPOINT, ACCOUNT_MANAGEMENT_HEADER} from '@nestos/app-contracts/user-permissions';
import {traceAuthenticatedUser,traceRequest} from '../logging/request-trace';
import {createSecureServer, type Http2SecureServer} from 'node:http2';
import {HTTP_REQUEST_TIMEOUT_MS, TransportConnections} from './transport-connections';
import type { IncomingMessage, ServerResponse } from './message-types';
import type { TLSSocket } from 'node:tls';
import {Socket} from 'node:net';
import { FSError } from '@nestos/vfs-core';
import type { CertificateAuth, CertificateDecision } from './certificates';
import { auditRequest, type AuditPort } from '../logging/audit-log';
import { sendError } from './http-response';
import { serveStatic } from './static-files';
export interface HostedApi { handle(request: IncomingMessage, response: ServerResponse, authorize?: () => Promise<boolean>): Promise<void> }
import { json } from './http-response';
import {channelRoute} from './channel';
import {isAppBusRoute} from './appbus-api';
import {APPBUS_PAGES} from '@nestos/app-transport/http';
import type {UserPermissionsApi} from './user-permissions-api';

export interface HttpServerOptions {
    multiUser?: boolean;
    accountManagement?: boolean;
    userPermissions?: UserPermissionsApi;
    userAudit?(userId: string): AuditPort;
    build?: { mode: string; version?: string;serviceId?:string };
    application?: HostedApi;
    certificates: CertificateAuth; staticDir: string; audit: AuditPort;
}
export interface NestosHttpServer extends Http2SecureServer {
    revokeLogin(userId: string, fingerprint?: string): void;
    closeAllConnections(): void;
    stop(): Promise<void>;
}

/** Every public resource requires both TLS client validation and explicit certificate enrollment. */
export function createHttpServer(options: HttpServerOptions): NestosHttpServer {
    const diagnostics=new ConnectionDiagnostics(options.audit), logins = new Map<TLSSocket, CertificateDecision>();
    const tls = {...options.certificates.tls, allowHTTP1: true, requestTimeout: HTTP_REQUEST_TIMEOUT_MS, headersTimeout: 30_000};
    const server = createSecureServer(tls);
    const connections = new TransportConnections(server);
    server.on('request', (request, response) => {
        connections.track(request, response);
        countConnectionRequest(request);
        void traceRequest(request, response, () => serve(request, response, options).catch(error => sendError(response, error)));
    });
    server.on('connection',socket=>{if(socket instanceof Socket)diagnostics.accept(socket);});
    server.on('secureConnection', socket => {
        const connectionId = diagnostics.secure(socket);
        void validateConnection(socket, options, connectionId).then(auth => {
            if (!auth.accepted || socket.destroyed) return;
            logins.set(socket, auth);
            socket.once('close', () => logins.delete(socket));
        });
    });
    server.on('session', session => diagnostics.bindSession(session));
    server.on('tlsClientError', (error, socket) => diagnostics.reject(error,socket));
    let stopping: Promise<void> | undefined;
    return Object.assign(server, {
        stop: () => stopping ??= connections.stop(),
        closeAllConnections: () => connections.closeAll(),
        revokeLogin(userId: string, fingerprint?: string) {
            for (const [socket, login] of logins)
                if (login.userId === userId && (!fingerprint || fingerprint === login.fingerprint)) socket.destroy();
        },
    });
}
async function validateConnection(socket: TLSSocket, options: HttpServerOptions,connectionId:string) {
    const started = Date.now(), auth = await authenticate(socket, options.certificates);
    options.audit.write({event: auth.accepted ? 'auth.accepted' : 'auth.rejected', connectionId,remoteAddress: socket.remoteAddress,
        userId: auth.userId, certificate: auth.fingerprint, code: auth.code, alpn: socket.alpnProtocol || undefined,
        operation: 'certificate.authenticate', stage: 'enrollment', result: auth.accepted ? 'success' : 'failure', durationMs: Date.now() - started});
    if (!auth.accepted) socket.destroy();
    return auth;
}
async function serve(request: IncomingMessage, response: ServerResponse, options: HttpServerOptions): Promise<void> {
    const started = Date.now(), auth = await authenticate(request.socket as TLSSocket, options.certificates);
    if (!auth.accepted) {
        options.audit.write({event: 'auth.rejected', connectionId: connectionId(request), remoteAddress: request.socket.remoteAddress,
            userId: auth.userId, certificate: auth.fingerprint, code: auth.code, operation: 'certificate.authenticate', stage: 'request',
            result: 'failure', durationMs: Date.now() - started});
        request.socket.destroy(); return;
    }
    const pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
    const channel = channelRoute(pathname);
    const appBus = isAppBusRoute(pathname);
    const route = channel ? '/api/channel' : appBus ? pathname : isUserPermissionsRoute(pathname) ? pathname : ['/api/identity', '/api/vfs', '/api/health', '/api/application', '/api/application/events', '/api/application/files', NATIVE_SESSION_RECOVERY_ENDPOINT, '/api/tool-connections/callback', '/api/tool-connections/result'].includes(pathname) ? pathname : pathname.startsWith('/api/') ? '/api/unknown' : '/ui';
    const userId = auth.userId;
    if (userId && userId !== 'admin' && !options.multiUser) throw new FSError('EACCES', 'User mappings require multi-user hosting');
    if ((pathname.startsWith('/api/application') || appBus || isUserPermissionsRoute(pathname) || channel) && request.headers['x-nestos-user'] !== undefined
        && request.headers['x-nestos-user'] !== (userId ?? 'admin')) {
        options.audit.write({event: 'auth.rejected', operation: 'certificate.authenticate', stage: 'user-pin', result: 'failure',
            connectionId: connectionId(request), remoteAddress: request.socket.remoteAddress, userId, certificate: auth.fingerprint,
            code: 'CLIENT_CERTIFICATE_USER_MISMATCH', durationMs: Date.now() - started});
        throw new FSError('EACCES', 'Certificate user changed; reload this page');
    }
    const audit = userId && options.userAudit ? options.userAudit(userId) : options.audit;
    auditRequest(audit, request, response, route);
    if (pathname === '/api/tool-connections/callback' || pathname === '/api/tool-connections/result') {
        if (request.method !== 'GET') throw new FSError('EINVAL', 'Authorization callbacks require GET');
        if (!options.application) throw new FSError('ECAPABILITY', 'Application hosting is disabled');
        await options.application.handle(request, response); return;
    }
    if (pathname === '/api/identity') {
        if (request.method !== 'GET') throw new FSError('EINVAL', 'Identity requires GET');
        json(response, 200, {userId: userId ?? 'admin'}); return;
    }
    if (request.method === 'POST' || pathname.startsWith('/api/application') || appBus || channel) validateOrigin(request);
    if (isUserPermissionsRoute(pathname) && options.userPermissions && userId) {
        const authorize = async () => await options.certificates.identity?.(request.socket as TLSSocket) === userId;
        await traceAuthenticatedUser(userId, () => options.userPermissions!(request, response, userId, authorize));
        return;
    }
    if (channel) {
        if (!options.multiUser || !options.application) return unavailableChannel(request, response);
        await traceAuthenticatedUser(userId ?? 'admin', () => options.application!.handle(request, response));
        return;
    }
    if (appBus || ['/api/application', '/api/application/events', '/api/application/files', NATIVE_SESSION_RECOVERY_ENDPOINT].includes(pathname)) {
        if (!options.application) throw new FSError('ECAPABILITY', 'Application hosting is disabled');
        if (pathname === '/api/application' && options.userPermissions) {
            response.setHeader(USER_PERMISSIONS_HEADER, 'cells');
            if (options.accountManagement && userId === 'admin') response.setHeader(ACCOUNT_MANAGEMENT_HEADER, 'enabled');
        }
        if (!options.multiUser && authenticatesStartup(pathname, request.method))
            response.setHeader('X-NestOS-Authenticated-User', userId ?? 'admin');
        await traceAuthenticatedUser(userId??'admin',()=>options.application!.handle(request,response,
            ()=>options.certificates.accepts(request.socket as TLSSocket))); return;
    }
    if (pathname === '/api/vfs') throw new FSError('EACCES', 'Storage is private to the daemon');
    if (pathname === '/api/health') { json(response, 200, { ready: true, ...options.build }); return; }
    if (pathname.startsWith('/api/')) throw new FSError('ENOENT', 'Unknown API route');
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405); response.end(); return; }
    await serveStatic(response, request.method, options.staticDir, pathname, request.headers['accept-encoding'] ?? false, request.headers['if-none-match']);
}

export function authenticatesStartup(pathname: string, method?: string): boolean {
    return pathname === '/api/application' && method === 'POST'
        || pathname.startsWith(APPBUS_PAGES + '/') && method === 'GET';
}
export function unavailableChannel(request: IncomingMessage, response: ServerResponse): void {
    if (request.method === 'GET' && new URL(request.url ?? '/', 'https://localhost').pathname === '/api/channel') {
        response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'"});
        response.end('<!doctype html><html lang="zh-CN"><title>个人微信</title><h1>个人微信</h1><p>此 NestOS 宿主尚未启用微信通道。请联系管理员。</p></html>');
        return;
    }
    json(response, 404, {error: {code: 'CHANNEL_DISABLED', message: '此宿主未启用微信通道。'}});
}

function validateOrigin(request: IncomingMessage): void {
    if (request.headers.origin && request.headers.origin !== `https://${request.headers[':authority'] ?? request.headers.host}`) throw new FSError('EACCES', 'Cross-origin requests are denied');
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new FSError('EACCES', 'Cross-site requests are denied');
}
async function authenticate(socket: TLSSocket, certificates: CertificateAuth): Promise<CertificateDecision & {accepted: boolean}> {
    try {
        if (certificates.decision) {
            const decision = await certificates.decision(socket);
            return {...decision, accepted: !!decision.userId && !decision.code};
        }
        const userId = await certificates.identity?.(socket);
        const accepted = certificates.identity ? Boolean(userId) : await certificates.accepts(socket);
        return {accepted, userId, code: accepted ? undefined : 'CLIENT_CERTIFICATE_NOT_ENROLLED'};
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        return {accepted: false, code: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'CLIENT_POLICY_UNAVAILABLE'};
    }
}

function isUserPermissionsRoute(pathname: string): boolean {
    return pathname === USER_ACCOUNTS_ENDPOINT || pathname === AUTH_ACTIVITY_ENDPOINT || pathname === SERVER_CA_CERTIFICATE_ENDPOINT || pathname === CELLS_IDENTITY_ENDPOINT || pathname === CELLS_PROJECT_ACCESS_ENDPOINT || pathname === PERSONAL_MODELS_ENDPOINT || pathname === GLOBAL_MODEL_BUDGETS_ENDPOINT || pathname === USER_MODULE_PERMISSIONS_ENDPOINT;
}

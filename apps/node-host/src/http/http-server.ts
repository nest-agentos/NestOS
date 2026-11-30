import {ConnectionDiagnostics,countConnectionRequest} from '../logging/connection-diagnostics';
import {CELLS_IDENTITY_ENDPOINT, CELLS_PROJECT_ACCESS_ENDPOINT, PERSONAL_MODELS_ENDPOINT, GLOBAL_MODEL_BUDGETS_ENDPOINT, USER_MODULE_PERMISSIONS_ENDPOINT, USER_PERMISSIONS_HEADER, NATIVE_SESSION_RECOVERY_ENDPOINT} from '@nestos/app-contracts';
import {traceAuthenticatedUser,traceRequest} from '../logging/request-trace';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import {Socket} from 'node:net';
import { FSError } from '@nestos/vfs-core';
import type { CertificateAuth } from './certificates';
import { auditRequest, type AuditPort } from '../logging/audit-log';
import { sendError } from './http-response';
import { serveStatic } from './static-files';
import type { IncomingMessage as ApplicationRequest, ServerResponse as ApplicationResponse } from 'node:http';
export interface HostedApi { handle(request: ApplicationRequest, response: ApplicationResponse, authorize?: () => Promise<boolean>): Promise<void> }
import { json } from './http-response';
import {channelRoute} from './channel';
import type {UserPermissionsApi} from './user-permissions-api';

export interface HttpServerOptions {
    multiUser?: boolean;
    userPermissions?: UserPermissionsApi;
    userAudit?(userId: string): AuditPort;
    build?: { mode: string; version?: string;serviceId?:string };
    application?: HostedApi;
    certificates: CertificateAuth; staticDir: string; audit: AuditPort;
}
/** Every public resource requires both TLS client validation and explicit certificate enrollment. */
export function createHttpServer(options: HttpServerOptions): Server {
    const diagnostics=new ConnectionDiagnostics(options.audit);
    const server = createServer(options.certificates.tls, (request, response) => {
        countConnectionRequest(request);
        void traceRequest(request, response, () => serve(request, response, options).catch(error => sendError(response, error)));
    });
    server.on('connection',socket=>{if(socket instanceof Socket)diagnostics.accept(socket);});
    server.on('secureConnection', socket => {const connectionId=diagnostics.secure(socket);void validateConnection(socket, options,connectionId); });
    server.on('tlsClientError', (error, socket) => diagnostics.reject(error,socket));
    server.requestTimeout = 120000; server.headersTimeout = 30000;
    return server;
}
async function validateConnection(socket: TLSSocket, options: HttpServerOptions,connectionId:string): Promise<void> {
    const started = Date.now(), auth = await authenticate(socket, options.certificates);
    options.audit.write({event: auth.accepted ? 'auth.accepted' : 'auth.rejected', connectionId,remoteAddress: socket.remoteAddress,
        userId: auth.userId, certificate: socket.getPeerCertificate()?.fingerprint256, code: auth.code,
        operation: 'certificate.authenticate', stage: 'enrollment', result: auth.accepted ? 'success' : 'failure', durationMs: Date.now() - started});
    if (!auth.accepted) socket.destroy();
}
async function serve(request: IncomingMessage, response: ServerResponse, options: HttpServerOptions): Promise<void> {
    const auth = await authenticate(request.socket as TLSSocket, options.certificates);
    if (!auth.accepted) {
        options.audit.write({event: 'auth.rejected', remoteAddress: request.socket.remoteAddress, code: auth.code,
            operation: 'certificate.authenticate', stage: 'request', result: 'failure'});
        request.socket.destroy(); return;
    }
    const pathname = new URL(request.url ?? '/', 'https://localhost').pathname;
    const channel = channelRoute(pathname);
    const route = channel ? '/api/channel' : ['/api/identity', '/api/vfs', '/api/health', '/api/application', '/api/application/events', '/api/application/files', NATIVE_SESSION_RECOVERY_ENDPOINT, CELLS_IDENTITY_ENDPOINT, CELLS_PROJECT_ACCESS_ENDPOINT, PERSONAL_MODELS_ENDPOINT, GLOBAL_MODEL_BUDGETS_ENDPOINT, USER_MODULE_PERMISSIONS_ENDPOINT, '/api/tool-connections/callback', '/api/tool-connections/result'].includes(pathname) ? pathname : pathname.startsWith('/api/') ? '/api/unknown' : '/ui';
    const userId = auth.userId;
    if (userId && userId !== 'admin' && !options.multiUser) throw new FSError('EACCES', 'User mappings require multi-user hosting');
    if ((pathname.startsWith('/api/application') || isUserPermissionsRoute(pathname) || channel) && request.headers['x-nestos-user'] !== undefined
        && request.headers['x-nestos-user'] !== (userId ?? 'admin'))
        throw new FSError('EACCES', 'Certificate user changed; reload this page');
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
    if (request.method === 'POST' || pathname.startsWith('/api/application') || channel) validateOrigin(request);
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
    if (['/api/application', '/api/application/events', '/api/application/files', NATIVE_SESSION_RECOVERY_ENDPOINT].includes(pathname)) {
        if (!options.application) throw new FSError('ECAPABILITY', 'Application hosting is disabled');
        if (pathname === '/api/application' && options.userPermissions) response.setHeader(USER_PERMISSIONS_HEADER, 'cells');
        if(!options.multiUser&&pathname==='/api/application'&&request.method==='POST')response.setHeader('X-NestOS-Authenticated-User',userId??'admin');
        await traceAuthenticatedUser(userId??'admin',()=>options.application!.handle(request,response,
            ()=>options.certificates.accepts(request.socket as TLSSocket))); return;
    }
    if (pathname === '/api/vfs') throw new FSError('EACCES', 'Storage is private to the daemon');
    if (pathname === '/api/health') { json(response, 200, { ready: true, ...options.build }); return; }
    if (pathname.startsWith('/api/')) throw new FSError('ENOENT', 'Unknown API route');
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405); response.end(); return; }
    await serveStatic(response, request.method, options.staticDir, pathname, request.headers['accept-encoding'] ?? false, request.headers['if-none-match']);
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
    if (request.headers.origin && request.headers.origin !== `https://${request.headers.host}`) throw new FSError('EACCES', 'Cross-origin requests are denied');
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new FSError('EACCES', 'Cross-site requests are denied');
}
async function authenticate(socket: TLSSocket, certificates: CertificateAuth): Promise<{accepted: boolean; userId?: string; code?: string}> {
    try {
        const userId = await certificates.identity?.(socket);
        const accepted = certificates.identity ? Boolean(userId) : await certificates.accepts(socket);
        return {accepted, userId, code: accepted ? undefined : 'CLIENT_CERTIFICATE_NOT_ENROLLED'};
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        return {accepted: false, code: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'CLIENT_POLICY_UNAVAILABLE'};
    }
}

function isUserPermissionsRoute(pathname: string): boolean {
    return pathname === CELLS_IDENTITY_ENDPOINT || pathname === CELLS_PROJECT_ACCESS_ENDPOINT || pathname === PERSONAL_MODELS_ENDPOINT || pathname === GLOBAL_MODEL_BUDGETS_ENDPOINT || pathname === USER_MODULE_PERMISSIONS_ENDPOINT;
}

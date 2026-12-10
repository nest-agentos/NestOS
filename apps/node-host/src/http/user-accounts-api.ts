import {randomUUID, X509Certificate} from 'node:crypto';
import type {TLSSocket} from 'node:tls';
import {diagnosticContext} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import {AUTH_ACTIVITY_ENDPOINT, SERVER_CA_CERTIFICATE_ENDPOINT, type ServerCaCertificateBundle} from '@nestos/app-contracts/user-permissions';
import type {AuditPort} from '../logging/audit-log';
import {connectionId} from '../logging/connection-diagnostics';
import {readAuthActivity} from '../logging/auth-activity';
import type {CertificateAuth} from './certificates';
import {validUserId} from './certificates';
import {json, readJson} from './http-response';
import {userErrorCode} from './user-application';
import {userAccountCommand, type UserAccounts} from './user-accounts';
import type {UserPermissionsApi} from './user-permissions-api';

export function userAccountsApi(accounts: UserAccounts, certs: CertificateAuth, audit: AuditPort, auditFile: string,
    stop: (id: string) => Promise<void>, revokeLogin: (id: string, fingerprint?: string, passwordOnly?: boolean) => void): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        const operationId = randomUUID(), started = Date.now();
        let stage = 'authorize', operation = request.method === 'POST' ? 'user.account.change' : 'user.account.read';
        let policyTargetId: string | undefined, certificate: string | undefined;
        const report = (result: string, code?: string) => audit.write({...diagnosticContext(), event: 'auth.account.change', userId: actor,
            remoteAddress: request.socket.remoteAddress, connectionId: connectionId(request), operationId, operation, stage, result, code,
            policyTargetId, certificate, durationMs: Date.now() - started});
        try {
            if (actor !== 'admin' || !await authorize()) throw new FSError('EACCES', 'Account administration requires a verified administrator');
            const url = new URL(request.url ?? '/', 'https://localhost');
            if (url.pathname === AUTH_ACTIVITY_ENDPOINT) return json(response, 200, await activity(request.method, url, auditFile));
            if (url.pathname === SERVER_CA_CERTIFICATE_ENDPOINT) {
                operation = 'user.account.ca-certificate';
                return json(response, 200, readServerCaCertificate(request.method, certs));
            }
            const peer = await certs.decision!(request.socket as TLSSocket);
            if (!peer.fingerprint || peer.code) throw new FSError('EACCES', 'Administrator certificate changed; sign in again');
            if (request.method === 'GET') return json(response, 200, await accounts.overview(peer.fingerprint));
            if (request.method !== 'POST') throw new FSError('EINVAL', 'Account administration requires GET or POST');
            stage = 'validate'; const input = userAccountCommand.safeParse(await readJson(request, undefined, 8192));
            if (!input.success) throw new FSError('EINVAL', 'Invalid account or certificate command');
            const {userId, action} = input.data;
            operation = 'user.account.' + action; policyTargetId = userId;
            certificate = 'fingerprint' in input.data ? input.data.fingerprint : undefined;
            stage = 'commit'; const result = await accounts.change(input.data, peer.fingerprint, authorize);
            if (action === 'delete' || action === 'disable') {
                revokeLogin(userId);
                await stopAccount(stop, userId);
            }
            if (action === 'revoke' || action === 'rotate' || action === 'disable-certificate') revokeLogin(userId, certificate);
            if (action === 'set-password' || action === 'remove-password') revokeLogin(userId, undefined, true);
            certificate = result.bundle?.fingerprint ?? certificate;
            report('success'); json(response, 200, result);
        } catch (error) {
            const detail = (error as {remoteCode?: string; outcome?: string});
            if (detail?.outcome === 'committed') stage = 'runtime-shutdown';
            report('failure', detail?.remoteCode ?? userErrorCode(error, 'USER_ACCOUNT_CHANGE_FAILED'));
            throw error;
        }
    };
}

async function activity(method: string | undefined, url: URL, file: string) {
    if (method !== 'GET') throw new FSError('EINVAL', 'Authentication activity requires GET');
    const userId = url.searchParams.get('userId') ?? undefined;
    if (userId !== undefined && !validUserId(userId)) throw new FSError('EINVAL', 'Invalid activity user filter');
    return readAuthActivity(file, {userId, failuresOnly: url.searchParams.get('failuresOnly') === 'true'});
}

function readServerCaCertificate(method: string | undefined, certs: CertificateAuth): ServerCaCertificateBundle {
    if (method !== 'GET') throw new FSError('EINVAL', 'Server CA certificate requires GET');
    const raw = Array.isArray(certs.tls.ca) ? certs.tls.ca[0] : certs.tls.ca;
    const pem = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '';
    if (!pem.includes('BEGIN CERTIFICATE')) throw new FSError('ECAPABILITY', 'Server CA certificate is unavailable');
    const fingerprint = new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase();
    return {fileName: 'nestos-ca.crt', pem, fingerprint};
}

async function stopAccount(stop: (id: string) => Promise<void>, userId: string) {
    try {await stop(userId);}
    catch {throw Object.assign(new FSError('EIO', 'Account access revoked; runtime shutdown could not be confirmed'),
        {outcome: 'committed', remoteCode: 'USER_RUNTIME_STOP_UNCONFIRMED'});}
}

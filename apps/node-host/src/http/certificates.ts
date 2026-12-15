import {parseUniqueJSON} from '../runtime/strict-json';
import {sniCertificate} from './sni-certificate';
import { X509Certificate } from 'node:crypto';
import { readFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import type { ServerOptions } from 'node:https';
import type { TLSSocket } from 'node:tls';
import type {issueLoginCertificate} from './create-user-certificate';

export interface CertificateDecision {
    userId?: string;
    fingerprint?: string;
    code?: string;
    certificateExpiresAt?: number;
    certificateRevision?: number;
}

export interface CertificateAuth {
    tls: ServerOptions;
    accepts(socket: TLSSocket): Promise<boolean>;
    identity?(socket: TLSSocket): Promise<string | undefined>;
    users?(): Promise<string[]>;
    decision?(socket: TLSSocket): Promise<CertificateDecision>;
    enrollments?(): Promise<Array<[string, string]>>;
    issue?(userId: string): ReturnType<typeof issueLoginCertificate>;
}

export async function loadCertificates(directory: string, readClients?: () => Promise<unknown>): Promise<CertificateAuth> {
    const [key, cert, ca] = await Promise.all(['server.key', 'server.crt', 'ca.crt'].map(file => readFile(path.join(directory, file))));
    const keyMode = await lstat(path.join(directory, 'server.key'));
    if (keyMode.isSymbolicLink() || (keyMode.mode & 0o077)) throw new Error('Server private key must be a private regular file (0600)');
    const allowFile = path.join(directory, 'clients.json');
    const readEnrollment = async () => readClients ? parseEnrollments(await readClients()) : enrollments(allowFile);
    await readEnrollment();
    const certificate = new X509Certificate(cert);
    if (Date.parse(certificate.validTo) <= Date.now()) throw new Error('Server certificate expired');
    const decision = (socket: TLSSocket) => enrollmentDecision(socket, async fingerprint =>
        (await readEnrollment()).find(([value]) => value === fingerprint)?.[1]);
    const identity = async (socket: TLSSocket) => {const value = await decision(socket); return value.code ? undefined : value.userId;};
    return { tls: { key, cert, ca, SNICallback: sniCertificate(path.join(directory, 'sni.pem'), ca), requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2', handshakeTimeout: 10000,
        // Resumption skips the full mTLS handshake on new connections. Enrollment, expiry and fingerprint are
        // re-checked on every request from the retained peer certificate, so revocation is unaffected.
        sessionTimeout: 300 }, identity, decision, enrollments: readEnrollment,
        issue: async userId => (await import('./create-user-certificate')).issueLoginCertificate(path.resolve(directory), userId), accepts: async socket => Boolean(await identity(socket)),
        users: async () => [...new Set((await readEnrollment()).map(([, user]) => user))] };
}

export async function enrollmentDecision(socket: TLSSocket, lookup: (fingerprint: string) => Promise<CertificateDecision | string | undefined>): Promise<CertificateDecision> {
    if (!socket.authorized) return {code: 'CLIENT_TLS_NOT_AUTHORIZED'};
    const raw = socket.getPeerCertificate()?.raw;
    if (!raw) return {code: 'CLIENT_CERTIFICATE_MISSING'};
    const cert = new X509Certificate(raw), now = Date.now();
    const fingerprint = cert.fingerprint256.replaceAll(':', '').toLowerCase();
    const certificateExpiresAt = Date.parse(cert.validTo);
    if (!(certificateExpiresAt > now)) return {fingerprint, code: 'CLIENT_CERTIFICATE_EXPIRED'};
    if (Date.parse(cert.validFrom) > now) return {fingerprint, code: 'CLIENT_CERTIFICATE_NOT_YET_VALID'};
    try {
        const value = await lookup(fingerprint);
        return {...(typeof value === 'string' ? {userId: value} : value ?? {code: 'CLIENT_CERTIFICATE_NOT_ENROLLED'}),
            fingerprint, certificateExpiresAt};
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return {fingerprint, code: code === 'CLIENT_POLICY_INVALID' ? code : 'CLIENT_POLICY_UNAVAILABLE'};
    }
}

export function validUserId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
}

async function enrollments(file: string): Promise<Array<[string, string]>> {
    const source = await readFile(file, 'utf8');
    let value: unknown;
    try {value = parseUniqueJSON(source);}
    catch {throw Object.assign(new Error('Invalid client enrollment JSON'), {code: 'CLIENT_POLICY_INVALID'});}
    return parseEnrollments(value);
}
export function parseEnrollments(value: unknown): Array<[string, string]> {
    const entries = !Array.isArray(value) && value && typeof value === 'object' ? Object.entries(value).map(([fingerprint, user]) => [fingerprint,
            user && typeof user === 'object' && Object.keys(user).length === 1 ? (user as {userId?: unknown}).userId : undefined]) : [];
    if (!entries.length || entries.length > 100 || entries.some(([fingerprint, user]) =>
        typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint) || !validUserId(user))) {
        throw Object.assign(new Error('Expected explicitly allowed certificate fingerprints with valid userId mappings'), {code: 'CLIENT_POLICY_INVALID'});
    }
    return entries as Array<[string, string]>;
}

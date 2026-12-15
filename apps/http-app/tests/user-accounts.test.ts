import {initializeAuthRoot} from '@nestos/node-host/http';
import {afterAll, beforeAll, expect, it} from 'vitest';
import {Agent} from 'node:https';
import {connect} from 'node:http2';
import {once} from 'node:events';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {AUTH_ACTIVITY_ENDPOINT, USER_ACCOUNTS_ENDPOINT, type AuthActivity, type LoginCertificateBundle, type UserAccountCommand, type UserAccountReceipt, type UserAccountsOverview} from '@nestos/app-contracts/user-permissions';
import {createCertificates, loadCertificates, startHost} from '@nestos/node-host/http';
import {authenticatedFetch, certificateFetch} from './tls-fixture';

let temp: string, host: Awaited<ReturnType<typeof startHost>>, url: string, certs: string;
let admin: Awaited<ReturnType<typeof authenticatedFetch>>;
const devices: Agent[] = [];

beforeAll(async () => {
    temp = await mkdtemp(path.join(tmpdir(), 'nestos-accounts-'));
    certs = path.join(temp, 'certs'); const staticDir = path.join(temp, 'ui');
    await mkdir(staticDir); await writeFile(path.join(staticDir, 'index.html'), 'fixture');
    await createCertificates(certs, ['127.0.0.1']);
    await initializeAuthRoot({root:path.join(temp, 'root'), usersDir:path.join(temp, 'users')});
    admin = await authenticatedFetch(certs);
    await start();
}, 30_000);

async function start(passwordLoginPort?: number) {
    host = await startHost({authMode: 'multi-user', root: path.join(temp, 'root'), sidecar: path.join(temp, 'sidecar'), authDir: path.join(temp, 'auth'),
        usersDir: path.join(temp, 'users'), staticDir: path.join(temp, 'ui'), auditFile: path.join(temp, 'audit.jsonl'),
        certificates: await loadCertificates(certs), passwordLogin: true, passwordLoginPort, passwordLoginAddresses: ['127.0.0.1'], port: 0, host: '127.0.0.1', backlog: 32});
    url = 'https://127.0.0.1:' + (host.server.address() as {port: number}).port;
}

afterAll(async () => {
    admin?.close(); for (const agent of devices) agent.destroy();
    await host?.close(); if (temp) await rm(temp, {recursive: true, force: true});
});

async function overview(): Promise<UserAccountsOverview> {
    const result = await admin.fetcher(url + USER_ACCOUNTS_ENDPOINT);
    expect(result.status).toBe(200); return result.json();
}

type Change = UserAccountCommand extends infer T ? T extends UserAccountCommand ? Omit<T, 'expectedRevision'> : never : never;
async function request(command: Change, revision: number) {
    return admin.fetcher(url + USER_ACCOUNTS_ENDPOINT, {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({...command, expectedRevision: revision})});
}
async function change(command: Change): Promise<UserAccountReceipt> {
    const reply = await request(command, (await overview()).revision);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    return reply.json();
}

async function device(bundle: LoginCertificateBundle) {
    const ca = await readFile(path.join(certs, 'ca.crt'));
    const agent = new Agent({ca, pfx: Buffer.from(bundle.base64, 'base64'), passphrase: bundle.password, keepAlive: true, maxCachedSessions: 0});
    devices.push(agent); return certificateFetch(agent).fetcher;
}

it('manages accounts and PKCS#12 credentials without editing the bootstrap policy', async () => {
    const users = await overview(), userId = 'reviewer';
    const initialFile = await readFile(path.join(certs, 'clients.json'), 'utf8');
    expect((await request({userId: 'admin', action: 'revoke', fingerprint: users.currentCertificate}, users.revision)).status).toBe(403);
    await change({action: 'add', userId});
    expect((await request({action: 'add', userId: 'stale'}, users.revision)).status).toBe(409);
    const first = (await change({action: 'issue', userId})).bundle!, fetcher = await device(first);
    const identity = () => fetcher(url + '/api/identity');
    expect(await (await identity()).json()).toEqual({userId});
    expect((await fetcher(url + USER_ACCOUNTS_ENDPOINT)).status).toBe(403);
    expect((await fetcher(url + AUTH_ACTIVITY_ENDPOINT)).status).toBe(403);
    await disableWithOpenStream(userId, first.fingerprint, fetcher);
    await expect(identity()).rejects.toThrow();
    await change({action: 'enable-certificate', userId, fingerprint: first.fingerprint});
    expect((await identity()).status).toBe(200);
    await change({action: 'disable', userId});
    await expect(identity()).rejects.toThrow();
    await change({action: 'enable', userId});
    expect((await identity()).status).toBe(200);
    await verifyRotation(userId, first, identity);
    expect(await readFile(path.join(certs, 'clients.json'), 'utf8')).toBe(initialFile);
}, 30_000);

it('accepts a password-only ordinary account and revokes its session when the password changes', async () => {
    const userId = 'password-user', password = 'first outdoor password 194', next = 'second outdoor password 269';
    await change({action: 'add', userId});
    expect((await request({action: 'set-password', userId: 'admin', password}, (await overview()).revision)).status).toBe(403);
    expect((await change({action: 'set-password', userId, password})).overview.accounts
        .find(account => account.userId === userId)?.passwordEnabled).toBe(true);
    const browser = new Agent({ca: await readFile(path.join(certs, 'ca.crt')), keepAlive: true, maxCachedSessions: 0});
    devices.push(browser);
    const fetcher = certificateFetch(browser).fetcher;
    const login = (id: string, secret: string, origin = url, remember = false) => fetcher(url + '/login', {method: 'POST',
        headers: {origin, 'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({userId: id, password: secret, ...(remember && {remember: '1'})}).toString()});
    expect((await fetcher(url)).headers.get('location')).toBe('/login');
    const page = await fetcher(url + '/login');
    expect(page.headers.get('referrer-policy')).toBe('same-origin');
    const form = await page.text();
    expect(form).toContain('autocomplete="current-password"');
    expect(form).toContain('name="remember" type="checkbox" value="1"');
    expect(form).not.toMatch(/<input[^>]+name="remember"[^>]+\bchecked\b/);
    expect((await fetcher(url + '/api/identity')).status).toBe(401);
    expect((await login(userId, password, 'https://foreign.invalid')).status).toBe(403);
    expect((await login(userId, password, 'null')).status).toBe(403);
    expect((await login('admin', password)).status).toBe(401);
    expect((await login(userId, 'wrong')).status).toBe(401);
    const reply = await login(userId, password);
    expect(reply.status).toBe(303);
    const header = reply.headers.get('set-cookie')!;
    expect(header).toMatch(/^__Host-NestOS-Session=.*; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    expect(header).not.toMatch(/Max-Age|Expires/i);
    const cookie = header.split(';')[0];
    expect(await (await fetcher(url + '/api/identity', {headers: {cookie}})).json()).toEqual({userId});
    expect((await fetcher(url + '/login', {headers: {cookie}})).headers.get('location')).toBe('/');
    expect((await fetcher(url + USER_ACCOUNTS_ENDPOINT, {headers: {cookie}})).status).toBe(403);
    expect((await fetcher(url + '/api/application', {method: 'POST', headers: {cookie, origin: url, 'X-NestOS-User': 'admin'}})).status).toBe(403);
    expect(await (await admin.fetcher(url + '/api/identity', {headers: {cookie}})).json()).toEqual({userId: 'admin'});
    const h2 = connect(url, {ca: await readFile(path.join(certs, 'ca.crt'))});
    try {
        const stream = h2.request({':path': '/api/identity', cookie});
        const [headers] = await once(stream, 'response');
        expect(headers[':status']).toBe(200);
        stream.resume();
        const closed = once(h2, 'close');
        await change({action: 'set-password', userId, password: next});
        await closed;
    } finally {
        h2.destroy();
    }
    expect((await fetcher(url + '/api/identity', {headers: {cookie}})).status).toBe(401);
    expect((await login(userId, password)).status).toBe(401);
    const persistent = (await login(userId, next, url, true)).headers.get('set-cookie')!;
    expect(persistent).toContain('Max-Age=43200');
    const fresh = persistent.split(';')[0];
    expect(await (await fetcher(url + '/api/identity', {headers: {cookie: fresh}})).json()).toEqual({userId});
    const logout = await fetcher(url + '/logout', {method: 'POST', headers: {cookie: fresh, origin: url}});
    expect(logout.status).toBe(303);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await fetcher(url + '/api/identity', {headers: {cookie: fresh}})).status).toBe(401);
    await change({action: 'remove-password', userId});
    expect((await login(userId, next)).status).toBe(401);
    const catalog = await readFile(path.join(temp, 'root', '_meta', 'user-permissions', 'accounts.json'), 'utf8');
    expect(catalog).not.toContain(password);
    expect(catalog).not.toContain(next);
}, 30_000);

it('separates certificate and password authentication across two listeners', async () => {
    await host.close();
    await start(0);
    if (!('passwordServer' in host) || !host.passwordServer) throw new Error('Missing password listener');
    const address = host.passwordServer.address() as {address: string; port: number};
    expect(address.address).toBe('127.0.0.1');
    const passwordUrl = 'https://127.0.0.1:' + address.port;
    const browser = new Agent({ca: await readFile(path.join(certs, 'ca.crt')), maxCachedSessions: 0});
    devices.push(browser);
    const fetcher = certificateFetch(browser).fetcher;
    const userId = 'split-login-user', password = 'separate listener password 350';
    await change({action: 'add', userId});
    await change({action: 'set-password', userId, password});
    expect(await (await admin.fetcher(url + '/api/identity')).json()).toEqual({userId: 'admin'});
    await expect(fetcher(url + '/login')).rejects.toThrow();
    expect((await admin.fetcher(passwordUrl + '/api/identity')).status).toBe(401);
    const login = (id: string) => fetcher(passwordUrl + '/login', {method: 'POST',
        headers: {origin: passwordUrl, 'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({userId: id, password}).toString()});
    expect((await login('admin')).status).toBe(401);
    const reply = await login(userId);
    expect(reply.status).toBe(303);
    const cookie = reply.headers.get('set-cookie')!.split(';')[0];
    const identity = () => fetcher(passwordUrl + '/api/identity', {headers: {cookie}});
    expect(await (await identity()).json()).toEqual({userId});
    await change({action: 'remove-password', userId});
    expect((await identity()).status).toBe(401);
}, 30_000);

it('restores password sessions across host restart and does not restore revoked sessions', async () => {
    await host.close(); await start(0);
    const userId = 'restart-login-user', password = 'restart fixture password 873';
    await change({action: 'add', userId});
    await change({action: 'set-password', userId, password});
    const browser = new Agent({ca: await readFile(path.join(certs, 'ca.crt')), maxCachedSessions: 0});
    devices.push(browser);
    const {fetcher} = certificateFetch(browser);
    const origin = () => {
        if (!('passwordServer' in host) || !host.passwordServer) throw new Error('Missing password listener');
        return 'https://127.0.0.1:' + (host.passwordServer.address() as {port: number}).port;
    };
    const send = async (route: string, body?: URLSearchParams, cookie?: string) => fetcher(origin() + route, {method: 'POST',
        headers: {origin: origin(), ...(cookie && {cookie}), 'content-type': 'application/x-www-form-urlencoded'}, body: body?.toString()});
    const login = async (remember: boolean) => {
        const reply = await send('/login', new URLSearchParams({userId, password, ...(remember && {remember: '1'})}));
        expect(reply.status).toBe(303);
        return reply.headers.get('set-cookie')!.split(';')[0];
    };
    const identity = (cookie: string) => fetcher(origin() + '/api/identity', {headers: {cookie}});
    const session = await login(false), remembered = await login(true), ended = await login(true);
    expect((await send('/logout', undefined, ended)).status).toBe(303);
    await host.close(); await start(0);
    expect(await (await identity(session)).json()).toEqual({userId});
    expect(await (await identity(remembered)).json()).toEqual({userId});
    expect((await identity(ended)).status).toBe(401);
    await change({action: 'disable', userId}); await host.close(); await start(0);
    await change({action: 'enable', userId});
    expect((await identity(remembered)).status).toBe(401);
    expect((await identity(await login(false))).status).toBe(200);
}, 30_000);

async function disableWithOpenStream(userId: string, fingerprint: string, fetcher: typeof fetch) {
    const stream = await fetcher(url + '/api/application/events?clientId=login-revocation-fixture');
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const started = performance.now();
    await change({action: 'disable-certificate', userId, fingerprint});
    const closed = await reader.read().then(value => value.done, () => true);
    expect(closed).toBe(true);
    expect(performance.now() - started).toBeLessThan(5000);
}

async function verifyRotation(userId: string, first: LoginCertificateBundle, identity: () => Promise<Response>) {
    const rotated = (await change({action: 'rotate', userId, fingerprint: first.fingerprint})).bundle!;
    const updated = await device(rotated);
    await expect(identity()).rejects.toThrow();
    expect(await (await updated(url + '/api/identity')).json()).toEqual({userId});
    await host.close(); await start();
    await expect(identity()).rejects.toThrow();
    expect(await (await updated(url + '/api/identity')).json()).toEqual({userId});
    await change({action: 'delete', userId});
    await expect(updated(url + '/api/identity')).rejects.toThrow();
    expect((await overview()).accounts.map(account => account.userId)).not.toContain(userId);
    expect((await request({action: 'add', userId}, (await overview()).revision)).status).toBe(409);
    await assertActivity(userId, first, rotated);
}

async function assertActivity(userId: string, ...bundles: LoginCertificateBundle[]) {
    const query = url + AUTH_ACTIVITY_ENDPOINT + '?userId=' + userId + '&failuresOnly=true';
    await expect.poll(async () => {
        const reply = await admin.fetcher(query);
        const rows: AuthActivity[] = await reply.json();
        return rows.map(row => row.code);
    }).toEqual(expect.arrayContaining(['CLIENT_CERTIFICATE_DISABLED', 'CLIENT_ACCOUNT_DISABLED', 'CLIENT_CERTIFICATE_REVOKED', 'CLIENT_ACCOUNT_DELETED']));
    const audit = await readFile(path.join(temp, 'audit.jsonl'), 'utf8');
    expect(audit).toContain('user.account.rotate');
    expect(audit).toContain('user.account.delete');
    for (const bundle of bundles) {
        expect(audit).not.toContain(bundle.password);
        expect(audit).not.toContain(bundle.base64.slice(0, 80));
    }
}

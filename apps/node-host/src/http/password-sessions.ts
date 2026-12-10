import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {matchPassword, type StoredPassword} from './password-credentials';
import type {IncomingMessage} from './message-types';
import type {AuditPort} from '../logging/audit-log';
import {PasswordSessionStore, type StoredPasswordSession} from '../storage/password-session-store';
import {FSError} from '@nestos/vfs-core';

const cookie = '__Host-NestOS-Session';
const lifetime = 12 * 60 * 60 * 1000;
const windowMs = 5 * 60 * 1000;
type PasswordConnection = {destroy(): unknown; once(event: 'close', listener: () => void): unknown};
type Credential = StoredPassword & {epoch: number};
type Session = StoredPasswordSession & {connections: Set<PasswordConnection>};
const keyOf = (token: string) => createHash('sha256').update(token).digest('hex');
const credentialBinding = (credential: Credential) => keyOf(JSON.stringify([credential.algorithm, credential.salt, credential.hash, credential.epoch]));

export function passwordConnection(request: IncomingMessage): PasswordConnection | undefined {
    return 'stream' in request ? request.stream.session : request.socket;
}

export class PasswordSessions {
    private readonly sessions = new Map<string, Session>();
    private readonly attempts = new Map<string, {count: number; expires: number}>();
    private verifying = 0;

    private constructor(private readonly credential: (userId: string) => Credential | undefined,
        private readonly store: PasswordSessionStore, private readonly audit: AuditPort) {}

    static async open(directory: string, credential: (userId: string) => Credential | undefined, audit: AuditPort) {
        const store = await PasswordSessionStore.open(directory);
        const sessions = new PasswordSessions(credential, store, audit);
        try {sessions.persist('restore', () => sessions.restore()); return sessions;}
        catch (error) {store.close(); throw error;}
    }

    readonly close = () => {this.sessions.clear(); this.store.close();};

    private restore(): number {
        for (const session of this.store.read(Date.now())) {
            if (this.matches(session)) this.sessions.set(session.id, {...session, connections: new Set()});
            else this.store.remove(session.id);
        }
        return this.sessions.size;
    }

    async signIn(userId: string, password: string, address: string, remember = false) {
        if (this.verifying >= 3 || !this.allowAttempt(address, userId)) return {state: 'throttled'} as const;
        this.verifying++;
        try {
            const credential = userId === 'admin' ? undefined : this.credential(userId);
            if (!await matchPassword(password, credential) || !credential)
                return {state: 'denied'} as const;
            const binding = credentialBinding(credential);
            if (!this.matches({userId, credential: binding})) return {state: 'denied'} as const;
            const now = Date.now();
            this.prune(now);
            if (this.sessions.size >= 512) return {state: 'throttled'} as const;
            const token = randomBytes(32).toString('base64url');
            const session = {id: keyOf(token), userId, credential: binding, expires: now + lifetime};
            this.persist('issue', () => this.store.insert(session), userId);
            this.sessions.set(session.id, {...session, connections: new Set()});
            return {state: 'accepted', header: cookieHeader(token, remember ? lifetime / 1000 : undefined)} as const;
        } finally {
            this.verifying--;
        }
    }

    verify(header: string | undefined, connection?: PasswordConnection) {
        const id = sessionId(header);
        const session = id && this.sessions.get(id);
        if (!session || session.expires <= Date.now() || !this.matches(session))
            return undefined;
        if (connection && !session.connections.has(connection)) {
            if (session.connections.size >= 128) return undefined;
            session.connections.add(connection);
            connection.once('close', () => session.connections.delete(connection));
        }
        return {userId: session.userId, sessionId: id};
    }

    signOut(header: string | undefined, connection?: PasswordConnection): string {
        const id = sessionId(header);
        if (id && this.sessions.has(id)) {
            this.persist('logout', () => this.store.remove(id));
            this.drop(id, connection);
        }
        return cookieHeader('', 0);
    }

    revoke(userId: string): void {
        const sessions = [...this.sessions.values()].filter(session => session.userId === userId);
        if (!sessions.length) return;
        try {this.persist('revoke', () => this.store.removeUser(userId), userId);}
        finally {for (const session of sessions) this.drop(session.id);}
    }

    private matches(session: Pick<Session, 'userId' | 'credential'>): boolean {
        const current = session.userId === 'admin' ? undefined : this.credential(session.userId);
        return !!current && credentialBinding(current) === session.credential;
    }

    private prune(now: number): void {
        const expired = [...this.sessions.values()].filter(session => session.expires <= now);
        if (!expired.length) return;
        this.persist('prune', () => this.store.removeExpired(now));
        for (const session of expired) this.drop(session.id);
    }

    private persist(stage: string, work: () => void | number, userId?: string): void {
        const started = Date.now(), operationId = randomUUID(), operation = 'auth.password-session';
        const fields = {event: operation, operation, operationId, stage, userId};
        try {
            const count = work();
            this.audit.write({...fields, result: 'success', ...(typeof count === 'number' && {count}), durationMs: Date.now() - started});
        } catch {
            const code = 'PASSWORD_SESSION_STORAGE_FAILED';
            this.audit.write({...fields, result: 'failure', code, durationMs: Date.now() - started});
            throw Object.assign(new FSError('EIO', 'Password session persistence failed'), {remoteCode: code});
        }
    }

    private drop(id: string, except?: PasswordConnection): void {
        const session = this.sessions.get(id);
        this.sessions.delete(id);
        for (const connection of session?.connections ?? []) if (connection !== except) connection.destroy();
    }

    private allowAttempt(address: string, userId: string): boolean {
        const now = Date.now();
        for (const [key, info] of this.attempts) if (info.expires <= now) this.attempts.delete(key);
        const keys = [`ip:${address}`, `account:${userId}`];
        const entries = keys.map(key => this.attempts.get(key));
        if (this.attempts.size + entries.filter(entry => !entry).length > 2048
            || (entries[0]?.count ?? 0) >= 30 || (entries[1]?.count ?? 0) >= 6) return false;
        keys.forEach((key, index) => this.attempts.set(key, {count: (entries[index]?.count ?? 0) + 1, expires: entries[index]?.expires ?? now + windowMs}));
        return true;
    }
}

function sessionId(header: string | undefined): string | undefined {
    const candidates = header?.split(';').map(value => value.trim()).filter(value => value.startsWith(cookie + '='));
    if (candidates?.length !== 1) return undefined;
    const token = candidates[0].slice(cookie.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? keyOf(token) : undefined;
}

function cookieHeader(token: string, age?: number): string {
    const expiry = age === undefined ? '' : `; Max-Age=${age}`;
    return `${cookie}=${token}${expiry}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

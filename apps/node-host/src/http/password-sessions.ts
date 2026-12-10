import {createHash, randomBytes} from 'node:crypto';
import {matchPassword, type StoredPassword} from './password-credentials';
import type {IncomingMessage} from './message-types';

const cookie = '__Host-NestOS-Session';
const lifetime = 12 * 60 * 60 * 1000;
const windowMs = 5 * 60 * 1000;
type PasswordConnection = {destroy(): unknown; once(event: 'close', listener: () => void): unknown};
type Session = {userId: string; credential: string; expires: number; connections: Set<PasswordConnection>};
const keyOf = (token: string) => createHash('sha256').update(token).digest('hex');

export function passwordConnection(request: IncomingMessage): PasswordConnection | undefined {
    return 'stream' in request ? request.stream.session : request.socket;
}

export class PasswordSessions {
    private readonly sessions = new Map<string, Session>();
    private readonly attempts = new Map<string, {count: number; expires: number}>();
    private verifying = 0;

    constructor(private readonly credential: (userId: string) => StoredPassword | undefined) {}

    async signIn(userId: string, password: string, address: string, remember = false) {
        if (this.verifying >= 3 || !this.allowAttempt(address, userId)) return {state: 'throttled'} as const;
        this.verifying++;
        try {
            const credential = userId === 'admin' ? undefined : this.credential(userId);
            if (!await matchPassword(password, credential) || !credential || this.credential(userId)?.hash !== credential.hash)
                return {state: 'denied'} as const;
            const now = Date.now();
            for (const [id, session] of this.sessions) if (session.expires <= now) this.drop(id);
            if (this.sessions.size >= 512) return {state: 'throttled'} as const;
            const token = randomBytes(32).toString('base64url');
            this.sessions.set(keyOf(token), {userId, credential: credential.hash, expires: now + lifetime, connections: new Set()});
            return {state: 'accepted', header: cookieHeader(token, remember ? lifetime / 1000 : undefined)} as const;
        } finally {
            this.verifying--;
        }
    }

    verify(header: string | undefined, connection?: PasswordConnection) {
        const id = sessionId(header);
        const session = id && this.sessions.get(id);
        if (!session || session.userId === 'admin' || session.expires <= Date.now() || this.credential(session.userId)?.hash !== session.credential)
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
        if (id) this.drop(id, connection);
        return cookieHeader('', 0);
    }

    revoke(userId: string): void {
        for (const [id, session] of this.sessions) if (session.userId === userId) this.drop(id);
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

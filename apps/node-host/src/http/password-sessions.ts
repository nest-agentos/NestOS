import {createHash, randomBytes} from 'node:crypto';
import type {TLSSocket} from 'node:tls';
import {matchPassword, type StoredPassword} from './password-credentials';

const cookie = '__Host-NestOS-Session';
const lifetime = 12 * 60 * 60 * 1000;
const windowMs = 5 * 60 * 1000;
type Session = {userId: string; credential: string; expires: number; sockets: Set<TLSSocket>};
const keyOf = (token: string) => createHash('sha256').update(token).digest('hex');

export class PasswordSessions {
    private readonly sessions = new Map<string, Session>();
    private readonly attempts = new Map<string, {count: number; expires: number}>();
    private verifying = 0;

    constructor(private readonly credential: (userId: string) => StoredPassword | undefined) {}

    async signIn(userId: string, password: string, address: string) {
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
            this.sessions.set(keyOf(token), {userId, credential: credential.hash, expires: now + lifetime, sockets: new Set()});
            return {state: 'accepted', header: cookieHeader(token, lifetime / 1000)} as const;
        } finally {
            this.verifying--;
        }
    }

    verify(header: string | undefined, socket?: TLSSocket) {
        const id = sessionId(header);
        const session = id && this.sessions.get(id);
        if (!session || session.userId === 'admin' || session.expires <= Date.now() || this.credential(session.userId)?.hash !== session.credential)
            return undefined;
        if (socket && !session.sockets.has(socket)) {
            if (session.sockets.size >= 128) return undefined;
            session.sockets.add(socket);
            socket.once('close', () => session.sockets.delete(socket));
        }
        return {userId: session.userId, sessionId: id};
    }

    signOut(header: string | undefined, socket: TLSSocket): string {
        const id = sessionId(header);
        if (id) this.drop(id, socket);
        return cookieHeader('', 0);
    }

    revoke(userId: string): void {
        for (const [id, session] of this.sessions) if (session.userId === userId) this.drop(id);
    }

    private drop(id: string, except?: TLSSocket): void {
        const session = this.sessions.get(id);
        this.sessions.delete(id);
        for (const socket of session?.sockets ?? []) if (socket !== except) socket.destroy();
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

function cookieHeader(token: string, age: number): string {
    return `${cookie}=${token}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

import type {Http2SecureServer, ServerHttp2Session} from 'node:http2';
import type {Socket} from 'node:net';
import type {TLSSocket} from 'node:tls';
import type {IncomingMessage, ServerResponse} from './message-types';

export const HTTP_REQUEST_TIMEOUT_MS = 120_000;

/** Drain each protocol without letting a stalled peer keep the server alive. */
export class TransportConnections {
    private readonly sockets = new Set<Socket>();
    private readonly sessions = new Set<ServerHttp2Session>();
    private readonly http1 = new Map<TLSSocket, number>();
    private draining = false;

    constructor(private readonly server: Http2SecureServer) {
        server.on('connection', socket => {
            this.sockets.add(socket);
            socket.once('close', () => this.sockets.delete(socket));
        });
        server.on('secureConnection', socket => {
            if (socket.alpnProtocol === 'h2') return;
            this.http1.set(socket, 0);
            socket.once('close', () => this.http1.delete(socket));
            if (this.draining) socket.end();
        });
        server.on('session', session => {
            this.sessions.add(session);
            session.once('close', () => this.sessions.delete(session));
            if (this.draining) session.close();
        });
    }

    track(request: IncomingMessage, response: ServerResponse): void {
        if ('stream' in request) {
            request.stream.setTimeout(HTTP_REQUEST_TIMEOUT_MS, () => request.stream.close());
            return;
        }
        const socket = request.socket as TLSSocket;
        this.http1.set(socket, (this.http1.get(socket) ?? 0) + 1);
        const done = () => {
            response.off('close', done);
            response.off('finish', done);
            const active = this.http1.get(socket);
            if (active === undefined) return;
            this.http1.set(socket, active - 1);
            if (this.draining && active === 1) socket.end();
        };
        response.once('close', done);
        response.once('finish', done);
    }

    closeAll(): void {
        for (const session of this.sessions) session.destroy();
        for (const socket of this.sockets) socket.destroy();
    }

    stop(): Promise<void> {
        this.draining = true;
        return new Promise(resolve => {
            const deadline = setTimeout(() => this.closeAll(), 5000);
            deadline.unref();
            this.server.close(() => {clearTimeout(deadline); resolve();});
            for (const session of this.sessions) session.close();
            for (const [socket, active] of this.http1) if (active === 0) socket.end();
        });
    }
}

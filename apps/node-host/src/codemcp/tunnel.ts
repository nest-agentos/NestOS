import {request, type IncomingHttpHeaders, type IncomingMessage} from 'node:http';
import {connect as unix} from 'node:net';
import {connect as tls} from 'node:tls';
import type {loadConfig} from './config';

type Config = Awaited<ReturnType<typeof loadConfig>>;
export async function callGuest(config: Config, method: string, headers: Record<string, string>, body: Buffer) {
    const signal = AbortSignal.timeout(25_000);
    const transport = unix(config.socket);
    const secure = tls({socket: transport, servername: config.guestName, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
        ca: config.guestCA, cert: config.clientCert, key: config.clientKey, rejectUnauthorized: true});
    transport.on('error', error => secure.destroy(error));
    const abort = () => secure.destroy(new Error('CodeMCP timeout'));
    signal.addEventListener('abort', abort, {once: true});
    secure.once('close', () => signal.removeEventListener('abort', abort));
    try {
        await new Promise<void>((resolve, reject) => {secure.once('secureConnect', resolve); secure.once('error', reject);});
        return await new Promise<IncomingMessage>((resolve, reject) => {
            const outgoing = request({method, path: '/mcp', host: config.guestName, headers: {...headers, connection: 'close', 'content-length': body.length},
                createConnection: () => secure, signal}, resolve);
            outgoing.on('error', reject);
            outgoing.end(body);
        });
    } catch (error) { secure.destroy(); throw error; }
}

export function protocolHeaders(headers: IncomingHttpHeaders, reply = false): Record<string, string> {
    const allowed = reply ? ['content-type', 'mcp-session-id', 'allow'] : ['mcp-session-id', 'mcp-protocol-version', 'content-type', 'accept'];
    const result: Record<string, string> = {};
    for (const name of allowed) {
        const value = headers[name];
        if (typeof value === 'string' && value.length <= 256) result[name] = value;
    }
    return result;
}

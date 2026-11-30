import {createHash} from 'node:crypto';
import {createConnection} from 'node:net';
import type {Client, ClientChannel} from 'ssh2';
import {SshError} from './ssh-errors';
import type {SshConnection} from '@nestos/app-contracts/services';
import {validSessionName} from './ssh-store';

const timeoutMs = 4500;
const terminalSize = {term: 'xterm-256color', cols: 80, rows: 24};

interface SshLink {
    client: Client;
    close(): void;
}

interface DialOptions {privateKey?: string; fingerprint?: string; observe?: (fingerprint: string) => void}

function fingerprintFor(key: Buffer | string): string {
    return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

export async function dial(connection: SshConnection, signal: AbortSignal, options: DialOptions): Promise<SshLink> {
    const {default: ssh2} = await import('ssh2');
    signal.throwIfAborted();
    const socket = createConnection({host: connection.host, port: connection.port}), client = new ssh2.Client();
    socket.setNoDelay(true);
    const close = () => { signal.removeEventListener('abort', close); socket.destroy(); };
    signal.addEventListener('abort', close, {once: true});
    socket.once('close', () => signal.removeEventListener('abort', close));
    try {
        await handshake(client, socket, connection, options);
        return {client, close};
    } catch (error) { close(); throw error; }
}

function handshake(client: Client, socket: ReturnType<typeof createConnection>, connection: SshConnection, options: DialOptions): Promise<void> {
    return new Promise((resolve, reject) => {
        let rejectedHost: SshError | undefined;
        const finish = (error?: Error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
        };
        const timer = setTimeout(() => finish(new SshError('SSH_UNREACHABLE')), timeoutMs);
        socket.once('close', () => finish(rejectedHost ?? new SshError('SSH_UNREACHABLE')));
        socket.on('error', () => finish(new SshError('SSH_UNREACHABLE')));
        client.on('error', error => finish(rejectedHost ?? new SshError(error.level === 'client-authentication' ? 'SSH_AUTH_FAILED' : 'SSH_UNREACHABLE')));
        client.once('ready', () => finish());
        try {
            client.connect({sock: socket, username: connection.username, privateKey: options.privateKey, readyTimeout: timeoutMs,
                keepaliveInterval: 5000, keepaliveCountMax: 2, hostVerifier: (key: Buffer) => {
                    const fingerprint = fingerprintFor(key);
                    options.observe?.(fingerprint);
                    if (options.fingerprint === fingerprint) return true;
                    rejectedHost = new SshError(options.fingerprint ? 'SSH_CHANGED_HOST' : 'SSH_UNKNOWN_HOST');
                    return false;
                }});
        } catch { finish(new SshError('SSH_AUTH_FAILED')); }
    });
}

function execute(link: SshLink, command: string, pty = false, preserveLink = false): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            reject(new SshError('SSH_REMOTE_TIMEOUT'));
            if (!preserveLink) link.close();
        }, timeoutMs);
        link.client.exec(command, pty ? {pty: terminalSize} : {}, (error, stream) => {
            clearTimeout(timer);
            if (timedOut) { stream?.close(); return; }
            if (error) reject(new SshError('SSH_REMOTE_COMMAND'));
            else resolve(stream);
        });
    });
}

export function openShell(link: SshLink): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(new SshError('SSH_REMOTE_TIMEOUT')); link.close(); }, timeoutMs);
        link.client.shell(terminalSize, (error, stream) => {
            clearTimeout(timer);
            if (error) reject(new SshError('SSH_SHELL_REJECTED'));
            else resolve(stream);
        });
    });
}

function collect(link: SshLink, channel: ClientChannel, failure: 'SSH_TMUX_WINDOW' | 'SSH_DISCONNECTED' = 'SSH_DISCONNECTED',
    maxBytes = 65536): Promise<string> {
    return new Promise((resolve, reject) => {
        let data = '', size = 0;
        const abort = (error: SshError) => {
            clearTimeout(timer);
            reject(error);
            if (failure === 'SSH_TMUX_WINDOW') channel.close();
            else link.close();
        };
        const timer = setTimeout(() => abort(new SshError('SSH_REMOTE_TIMEOUT')), timeoutMs);
        channel.setEncoding('utf8');
        channel.on('data', (chunk: string) => {
            size += Buffer.byteLength(chunk);
            if (size > maxBytes) abort(new SshError(failure === 'SSH_TMUX_WINDOW' ? failure : 'SSH_REMOTE_COMMAND'));
            else data += chunk;
        });
        channel.stderr.resume();
        channel.on('error', () => { clearTimeout(timer); reject(new SshError('SSH_DISCONNECTED')); });
        channel.once('close', (code?: number) => {
            clearTimeout(timer);
            if (code === 0) resolve(data);
            else reject(new SshError(code === 41 ? 'SSH_NO_TMUX' : code === 42 ? 'SSH_NO_SESSIONS' : failure));
        });
    });
}

export interface TmuxSession { id: string; name: string }

export async function tmuxSessions(link: SshLink): Promise<TmuxSession[]> {
    const channel = await execute(link, "command -v tmux >/dev/null 2>&1 || exit 41; tmux list-sessions -F '#{session_id} #{session_name}' || exit 42");
    const result = await collect(link, channel);
    const sessions = result.split('\n').flatMap(line => {
        const row = /^(\$[0-9]+) (.*)$/.exec(line);
        return row && validSessionName(row[2]) ? [{id: row[1]!, name: row[2]}] : [];
    });
    if (!sessions.length) throw new SshError('SSH_NO_SESSIONS');
    return sessions;
}

export function attachTmux(link: SshLink, {id}: TmuxSession): Promise<ClientChannel> {
    if (!/^\$[0-9]+$/.test(id)) throw new SshError('SSH_TARGET_GONE');
    return execute(link, `command -v tmux >/dev/null 2>&1 || exit 41; tmux attach-session -t '${id}' || exit 43`, true);
}

export async function runRemoteTmux(link: SshLink, args: string[], maxBytes?: number): Promise<string> {
    const quoted = args.map(arg => "'" + arg.replace(/'/g, "'\"'\"'") + "'").join(' ');
    return collect(link, await execute(link, 'tmux ' + quoted, false, true), 'SSH_TMUX_WINDOW', maxBytes);
}

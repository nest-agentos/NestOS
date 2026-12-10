import {execFile, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import ssh2, {type Connection, type ServerChannel, type Session} from 'ssh2';
import type {IPty} from 'node-pty';

const exec = promisify(execFile);

export function makeKey() {
    // ssh2 strips leading zero bytes from generated Ed25519 public keys.
    const pair = ssh2.utils.generateKeyPairSync('ecdsa', {bits: 256});
    const publicKey = ssh2.utils.parseKey(pair.public);
    if (publicKey instanceof Error || Array.isArray(publicKey)) throw new Error('Test public key could not be parsed');
    return {privateKey: pair.private, publicKey};
}

export class SshTmuxFixture {
    private readonly clients = new Set<Connection>();
    private readonly accounts = new Map<string, ReturnType<typeof makeKey>>();
    private server?: InstanceType<typeof ssh2.Server>;
    private readonly processEnv = {...process.env, TERM: 'xterm-256color'};
    authRequests = 0;
    connectionsSeen = 0;
    hostFingerprint = '';
    tmuxAvailable = true;
    beforeAttach?: () => Promise<unknown>;
    lastSize?: {cols: number; rows: number};
    port = 0;

    constructor(private readonly root: string) {}

    addUser(user: string) {
        const pair = makeKey();
        this.accounts.set(user, pair);
        return pair.privateKey;
    }

    private environment(user: string) { return {...this.processEnv, TMUX: '', TMUX_TMPDIR: path.join(this.root, user)}; }

    async tmux(user: string, ...args: string[]) {
        await mkdir(path.join(this.root, user), {recursive: true, mode: 0o700});
        return (await exec('tmux', ['-f', '/dev/null', ...args], {env: this.environment(user)})).stdout.trim();
    }

    async start(rotate = false): Promise<void> {
        const key = makeKey();
        this.hostFingerprint = 'SHA256:' + createHash('sha256').update(key.publicKey.getPublicSSH()).digest('base64').replace(/=+$/, '');
        const server = this.server = new ssh2.Server({hostKeys: [key.privateKey]}, client => this.connection(client));
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(rotate ? this.port : 0, '127.0.0.1', resolve);
        });
        this.port = (server.address() as {port: number}).port;
    }

    private connection(client: Connection): void {
        this.connectionsSeen++;
        this.clients.add(client);
        let user = '';
        client.on('error', () => {});
        client.once('close', () => this.clients.delete(client));
        client.on('authentication', ctx => {
            this.authRequests++;
            const key = this.accounts.get(ctx.username)?.publicKey;
            if (ctx.method !== 'publickey' || !key || !key.getPublicSSH().equals(ctx.key.data)
                || (ctx.signature && key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true)) {
                ctx.reject(['publickey']);
                return;
            }
            user = ctx.username;
            ctx.accept();
        });
        client.on('ready', () => client.on('session', accept => this.session(accept(), user)));
    }

    private session(session: Session, user: string): void {
        let size: {cols: number; rows: number} | undefined, terminal: IPty | undefined;
        session.on('pty', (accept, _reject, info) => {size = {cols: info.cols, rows: info.rows}; accept();});
        session.on('window-change', (accept, _reject, info) => {
            this.lastSize = {cols: info.cols, rows: info.rows};
            terminal?.resize(info.cols, info.rows);
            accept?.();
        });
        session.on('exec', (accept, _reject, {command}) => {
            const channel = accept();
            if (!size) this.readCommand(channel, command, user);
            else void this.interactive(channel, command, user, size).then(value => {terminal = value;});
        });
        session.on('shell', accept => {
            const channel = accept();
            if (size) void this.interactive(channel, 'exec /bin/bash --noprofile --norc -i', user, size).then(value => {terminal = value;});
            else channel.close();
        });
    }

    private readCommand(channel: ServerChannel, command: string, user: string): void {
        channel.on('error', () => {});
        const env = this.environment(user);
        const child = spawn('/bin/sh', ['-c', command], {env: this.tmuxAvailable ? env : {...env, PATH: '/nonexistent'}});
        child.stdout.on('data', chunk => channel.write(chunk));
        child.stderr.on('data', chunk => channel.stderr.write(chunk));
        child.once('close', code => {channel.exit(code ?? 1); channel.end();});
        channel.once('close', () => child.kill());
    }

    private async interactive(channel: ServerChannel, command: string, user: string, size: {cols: number; rows: number}): Promise<IPty | undefined> {
        channel.on('error', () => {});
        const {spawn} = await import('node-pty');
        await this.beforeAttach?.();
        if (channel.destroyed) return;
        const pty = spawn('/bin/sh', ['-c', command], {...size, name: 'xterm-256color', env: this.environment(user)});
        channel.on('data', (chunk: Buffer) => pty.write(chunk.toString()));
        pty.onData(data => channel.write(data));
        pty.onExit(({exitCode}) => {channel.exit(exitCode); channel.end();});
        channel.once('close', () => {try {pty.kill('SIGHUP');} catch { /* The PTY already exited. */ }});
        return pty;
    }

    disconnect(): void { for (const client of this.clients) client.end(); }

    async close(): Promise<void> {
        this.disconnect();
        if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()));
    }
}

import type {UserModuleGate} from '../storage/user-module-permissions';
import {randomUUID} from 'node:crypto';
import {createModuleLogger} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {RemoteTerminals, SshConnection, SshConnectionDraft, SshHostIdentity} from '@nestos/app-contracts/services';
import {attachTmux, dial, openShell, runRemoteTmux, tmuxSessions} from './ssh-client';
import type {ClientChannel} from 'ssh2';
import type {TerminalStore} from './terminal-store';
import type {TmuxWindows} from '@nestos/app-contracts/services';
import {tmuxWindows} from './tmux-windows';
import {SshError} from './ssh-errors';
import {SshStore, validSessionName} from './ssh-store';
import {SshTerminal} from './ssh-terminal';

const logger = createModuleLogger('remote-terminal');

export class NodeRemoteTerminals implements RemoteTerminals {
    private readonly lifetime = new AbortController();
    private readonly terminals = new Set<SshTerminal>();
    private connecting = 0;
    private readonly stopPolicy?: () => void;
    readonly listSessions?: RemoteTerminals['listSessions'];
    readonly attachSession?: RemoteTerminals['attachSession'];
    constructor(private readonly store: SshStore, private readonly history?: TerminalStore,
        private readonly policy?: UserModuleGate, allowTmux = true) {
        if (allowTmux) {
            this.listSessions = id => this.withConnection('listSessions', id,
                async link => ({value: (await tmuxSessions(link)).map(session => session.name)}));
            this.attachSession = (id, target) => this.attachTmuxSession(id, target);
        }
        this.stopPolicy = policy?.subscribe(() => {
            if (policy.allows('ssh.view') && policy.allows('ssh.execute')) return;
            for (const terminal of this.terminals) void terminal.dispose();
        });
    }
    private requireOperation(operation: string): void {
        if (operation === 'list') this.policy?.require('ssh.view');
        else if (['save', 'delete', 'confirmHost', 'inspectHost'].includes(operation)) this.policy?.require('ssh.configure');
        else this.requireTerminal();
        if (operation === 'confirmHost' || operation === 'inspectHost') this.policy?.require('ssh.execute');
    }
    private requireTerminal(): void {
        this.policy?.require('ssh.view');
        this.policy?.require('ssh.execute');
    }

    listConnections() { return this.run('list', 'storage', () => this.store.list()); }
    saveConnection(draft: SshConnectionDraft) { return this.run('save', 'storage', () => this.store.save(draft)); }
    deleteConnection(id: string) { return this.run('delete', 'storage', () => this.store.delete(id)); }

    inspectHost(id: string) {
        const operationId = randomUUID();
        return this.run('inspectHost', 'host-verification', async () => {
            const {connection, fingerprint: trustedFingerprint} = await this.run('inspectHost', 'storage', () => this.store.identify(id), operationId);
            const fingerprint = await this.probe(connection);
            this.store.verifyVmmHost(connection, fingerprint);
            return {host: connection.host, port: connection.port, fingerprint, trustedFingerprint};
        }, operationId);
    }

    confirmHost(id: string, identity: SshHostIdentity) {
        const operationId = randomUUID();
        return this.run('confirmHost', 'host-verification', async () => {
            if (!identity || typeof identity.fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(identity.fingerprint))
                throw new FSError('EINVAL', 'Inspect the SSH host to obtain its fingerprint');
            const {connection} = await this.run('confirmHost', 'storage', () => this.store.identify(id), operationId);
            const {host, port, fingerprint, trustedFingerprint} = identity;
            if (connection.host !== host || connection.port !== port) throw new FSError('EBUSY', 'The SSH host changed. Inspect it again');
            this.store.verifyVmmHost(connection, fingerprint);
            if (await this.probe(connection) !== fingerprint) throw new SshError('SSH_CHANGED_HOST');
            await this.run('confirmHost', 'storage', () => this.store.confirm(connection, fingerprint, trustedFingerprint), operationId);
        }, operationId);
    }

    private async probe(connection: SshConnection): Promise<string> {
        if (this.connecting >= 3) throw new FSError('EBUSY', 'Wait for the current SSH connection attempts to finish');
        this.connecting++;
        let observed: string | undefined;
        try {
            const link = await dial(connection, this.lifetime.signal, {observe: value => { observed = value; }});
            link.close();
        } catch (error) {
            if (observed && error instanceof SshError && error.category === 'SSH_UNKNOWN_HOST') return observed;
            throw error;
        } finally { this.connecting--; }
        throw new SshError('SSH_UNKNOWN_HOST');
    }

    openShell(id: string) {
        return this.withConnection('openShell', id, async (link, _connection, operationId) => {
            const channel = await openShell(link);
            return this.retainTerminal(channel, link.close, operationId, 'ssh:' + id);
        }, 'shell');
    }

    private attachTmuxSession(id: string, target?: string) {
        return this.withConnection('attachSession', id, async (link, connection, operationId) => {
            const selected = target ?? connection.target;
            if (!validSessionName(selected)) throw new FSError('EINVAL', 'Choose an existing tmux session first');
            const match = (await tmuxSessions(link)).find(session => session.name === selected);
            if (!match) throw new SshError('SSH_TARGET_GONE');
            const channel = await attachTmux(link, match);
            const windows = tmuxWindows(match.id, (args, maxBytes) => {this.requireTerminal(); return runRemoteTmux(link, args, maxBytes);});
            return this.retainTerminal(channel, link.close, operationId, 'ssh-tmux:' + id, windows);
        });
    }

    private async retainTerminal(channel: ClientChannel, close: () => void, operationId: string, scope: string, windows?: TmuxWindows) {
        const source = this.history?.inputHistory(scope, this.lifetime.signal);
        const history = source ? {
            listInputs: () => {this.requireTerminal(); return source.listInputs();},
            saveInput: (input: string) => {this.requireTerminal(); return source.saveInput(input);},
        } : undefined;
        const terminal = new SshTerminal(channel, close, () => this.terminals.delete(terminal),
            (operation, durationMs, code) => this.log(operation, operationId, 'channel', durationMs, code),
            history, windows, () => this.requireTerminal());
        try {this.requireTerminal();} catch (error) {await terminal.dispose(); throw error;}
        if (this.lifetime.signal.aborted) { await terminal.dispose(); throw new SshError('SSH_VIEW_CLOSED'); }
        this.terminals.add(terminal);
        return {value: terminal, retained: true};
    }

    private withConnection<T>(operation: string, id: string, action: (link: Awaited<ReturnType<typeof dial>>, connection: SshConnection, operationId: string) => Promise<{value: T; retained?: boolean}>, stage = 'tmux'): Promise<T> {
        const operationId = randomUUID();
        return this.run(operation, stage, async () => {
            if (this.terminals.size + this.connecting >= 3) throw new FSError('EBUSY', 'Close an existing SSH terminal before connecting');
            this.connecting++;
            try {
                const {connection, privateKey, fingerprint} = await this.run(operation, 'storage', () => this.store.resolve(id), operationId);
                this.store.verifyVmmHost(connection, fingerprint);
                const link = await this.run(operation, 'handshake', () => dial(connection, this.lifetime.signal, {privateKey, fingerprint}), operationId);
                let retained = false;
                try {
                    this.requireTerminal();
                    const result = await action(link, connection, operationId);
                    retained = result.retained ?? false;
                    return result.value;
                } finally { if (!retained) link.close(); }
            } finally { this.connecting--; }
        }, operationId);
    }

    private async run<T>(operation: string, stage: string, action: () => Promise<T>, operationId = randomUUID()): Promise<T> {
        const started = Date.now();
        try {
            if (this.lifetime.signal.aborted) throw new SshError('SSH_VIEW_CLOSED');
            this.requireOperation(operation);
            const value = await action();
            this.log(operation, operationId, stage, Date.now() - started);
            return value;
        } catch (error) {
            const failure = error instanceof FSError ? error : this.unexpectedFailure(stage);
            const code = failure instanceof SshError ? failure.category : stage === 'storage' && !(error instanceof FSError)
                ? 'SSH_STORAGE_FAILED' : failure.code;
            this.log(operation, operationId, stage, Date.now() - started, code);
            throw failure;
        }
    }

    private unexpectedFailure(stage: string): FSError {
        if (stage === 'storage') return new FSError('EIO', 'Could not access SSH terminal settings. Check the service storage permissions');
        if (stage === 'shell') return new SshError('SSH_SHELL_REJECTED');
        return new SshError(stage === 'tmux' ? 'SSH_REMOTE_COMMAND' : 'SSH_UNREACHABLE');
    }

    private log(operation: string, operationId: string, stage: string, durationMs: number, code?: string): void {
        const detail = {operation, operationId, stage, durationMs, result: code ? 'failure' : 'success', code};
        if (code) logger.warn('Remote terminal operation failed', detail);
        else logger.info('Remote terminal operation completed', detail);
    }

    async dispose(): Promise<void> {
        this.stopPolicy?.();
        const terminals = [...this.terminals];
        const closing = terminals.map(terminal => terminal.dispose());
        this.lifetime.abort(new SshError('SSH_VIEW_CLOSED'));
        await Promise.all(closing);
    }
}

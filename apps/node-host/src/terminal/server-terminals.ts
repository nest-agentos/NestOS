import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {createModuleLogger} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {ServerTerminal, ServerTerminals, TerminalInputHistory, TmuxWindows} from '@nestos/app-contracts/services';
import type {IPty} from 'node-pty';
import {TerminalStore} from './terminal-store';
import type {TerminalCommand} from '@nestos/app-contracts/services';
import {LocalTmuxError, localTmuxSessions, runLocalTmux, tmuxEnvironment, tmuxSocket, validLocalTarget} from './local-tmux';
import {tmuxWindows} from './tmux-windows';
import {USER_VMM_HELPER, userVmmAvailable} from '@nestos/vmmmanager';
import {vmmUserId} from '../http/user-vmm-api';
import {TerminalOutputNotifier} from './output-notifier';

const logger = createModuleLogger('server-terminal');
const BUFFER_LIMIT = 256 * 1024;

/** No command, output, environment value or native error text enters diagnostics. */
export class NodeServerTerminals implements ServerTerminals {
    private readonly store?: TerminalStore;
    private readonly sessions = new Set<LiveTerminal>();
    private opening = 0;
    private readonly lifetime = new AbortController();
    private get closed() { return this.lifetime.signal.aborted; }
    constructor(directory?: string) { if (directory) this.store = new TerminalStore(directory); }
    private requireStore(): TerminalStore { if (this.closed) throw new FSError('EIO', 'Terminal view is closed'); if (!this.store) throw new FSError('ECAPABILITY', 'Terminal command storage is unavailable'); return this.store; }
    listCommands(): Promise<TerminalCommand[]> {return this.storage('listCommands', () => this.requireStore().listCommands());}
    saveCommand(command: TerminalCommand): Promise<void> {return this.storage('saveCommand', () => this.requireStore().saveCommand(command));}
    deleteCommand(id: string): Promise<void> {return this.storage('deleteCommand', () => this.requireStore().deleteCommand(id));}
    listHistory(): Promise<string[]> {return this.storage('listHistory', () => this.requireStore().listHistory());}
    private async storage<T>(operation: string, action: () => Promise<T>): Promise<T> {
        const operationId = randomUUID(), started = Date.now();
        try {const result = await action(); logger.info('Terminal storage operation', {operation, operationId, stage: 'storage', result: 'success', durationMs: Date.now()-started}); return result;}
        catch (error) {logger.warn('Terminal storage operation failed', {operation, operationId, stage: 'storage', result: 'failure', code: error instanceof FSError ? error.code : 'TERMINAL_STORAGE_FAILED', durationMs: Date.now()-started});
            if (error instanceof FSError) throw error; throw new FSError('EIO', 'Terminal storage failed; check private storage permissions');}
    }
    openTerminal(): Promise<ServerTerminal> {
        return this.open('open', 'history', async id => {
            const history = await this.store?.prepareHistory(id);
            return {
                file: '/bin/bash',
                args: history ? ['--noprofile', '--rcfile', history.rc, '-i'] : ['--noprofile', '--norc', '-i'],
                env: {...process.env, TERM: 'xterm-256color', ...(history ? {HISTFILE: history.history,
                    NESTOS_TERMINAL_HISTORY_FILE: history.history, NESTOS_TERMINAL_HISTORY_LOCK: history.lock} : {})},
            };
        });
    }
    openVmmShell(userId: string): Promise<ServerTerminal> {
        return this.open('openVmmShell', 'vmm', async () => {
            if (!vmmUserId.safeParse(userId).success || !userVmmAvailable())
                throw new FSError('ECAPABILITY', 'An approved user VMM is required');
            return {file:'/usr/bin/sudo', args:['-n', '--', USER_VMM_HELPER, 'shell', userId],
                env:{PATH:'/usr/bin:/bin', TERM:'xterm-256color'}};
        });
    }
    async listLocalSessions(): Promise<string[]> {
        const operationId = randomUUID(), started = Date.now();
        const detail = {operation: 'listLocalSessions', operationId, stage: 'tmux'};
        try {
            const sessions = await localTmuxSessions(this.lifetime.signal);
            logger.info('Local tmux sessions listed', {...detail, result: 'success', durationMs: Date.now() - started, count: sessions.length});
            return sessions.map(session => session.name);
        } catch (error) {
            logger.warn('Local tmux listing failed', {...detail, result: 'failure', durationMs: Date.now() - started,
                code: error instanceof LocalTmuxError ? error.category : error instanceof FSError ? error.code : 'LOCAL_TMUX_LIST_FAILED'});
            throw error;
        }
    }
    attachLocalSession(target: string): Promise<ServerTerminal> {
        return this.open('attachLocalSession', 'tmux', async () => {
            if (!validLocalTarget(target)) throw new FSError('EINVAL', 'Choose an existing local tmux session first');
            const match = (await localTmuxSessions(this.lifetime.signal)).find(session => session.name === target);
            if (!match) throw new FSError('ENOENT', 'The local tmux session is unavailable. Refresh the session list');
            return {file: 'tmux', args: [...tmuxSocket, 'attach-session', '-t', match.id], env: tmuxEnvironment(), tmux: match.id};
        });
    }
    private async open(operation: string, prepareStage: 'history' | 'tmux' | 'vmm',
        prepare: (id: string) => Promise<{file: string; args: string[]; env: NodeJS.ProcessEnv; tmux?: string}>): Promise<ServerTerminal> {
        if (this.closed) throw new FSError('EIO', 'Terminal view is closed');
        if (this.sessions.size + this.opening >= 2) throw new FSError('EBUSY', 'Close an existing server terminal first');
        const id = randomUUID(), started = Date.now(); let stage = 'driver'; this.opening++;
        try {
            if (process.platform === 'win32') throw new FSError('ECAPABILITY', 'Server terminals require a Unix host');
            const {spawn} = await import('node-pty');
            if (this.closed) throw new FSError('EIO', 'Terminal view is closed');
            stage = prepareStage;
            const {file, args, env, tmux} = await prepare(id);
            if (this.closed) throw new FSError('EIO', 'Terminal view is closed');
            stage = 'spawn';
            const pty = spawn(file, args, {name: 'xterm-256color', cols: 80, rows: 24, cwd: homedir(), env});
            const inputHistory = prepareStage !== 'vmm' ? this.store?.inputHistory(tmux ? 'local-tmux' : 'bash', this.lifetime.signal) : undefined;
            const terminal = new LiveTerminal(id, pty, () => this.sessions.delete(terminal), inputHistory, tmux);
            this.sessions.add(terminal);
            logger.info('Server terminal opened', {operation, operationId: id, stage, result: 'success', durationMs: Date.now() - started});
            return terminal;
        } catch (error) {
            const code = error instanceof LocalTmuxError ? error.category : error instanceof FSError ? error.code :
                stage === 'driver' ? 'TERMINAL_DRIVER_UNAVAILABLE' : stage === 'history' ? 'TERMINAL_HISTORY_FAILED' : 'TERMINAL_SPAWN_FAILED';
            logger.error('Server terminal could not open', {operation, operationId: id, stage, result: 'failure', code, durationMs: Date.now() - started});
            if (error instanceof FSError) throw error;
            throw new FSError('ECAPABILITY', stage === 'driver'
                ? 'Server terminal driver is unavailable; check the node-pty native module'
                : prepareStage === 'vmm' ? 'Could not start the approved VMM SSH terminal'
                : prepareStage === 'tmux' ? 'Local tmux could not start; check tmux and the service account’s default socket'
                : stage === 'history' ? 'Terminal history storage is unavailable; check private storage permissions' : 'Server Bash could not start; check /bin/bash and the service account home directory');
        } finally { this.opening--; }
    }
    async dispose(): Promise<void> {
        this.lifetime.abort();
        await Promise.all([...this.sessions].map(session => session.dispose()));
    }
}

class LiveTerminal implements ServerTerminal {
    readonly tmux?: TmuxWindows;
    private readonly lifetime = new AbortController();
    private readonly output: TerminalOutputNotifier;
    private buffer = '';
    private offset = 0;
    private exited = false;
    private exitCode: number | null = null;
    private disposed = false;
    private readonly subscriptions: Array<{dispose(): void}>;
    private readonly started = Date.now();
    private stopped!: () => void;
    private readonly stoppedPromise = new Promise<void>(resolve => { this.stopped = resolve; });
    private closing?: Promise<void>;
    constructor(readonly id: string, private readonly pty: IPty, private readonly release: () => void,
        readonly inputHistory?: TerminalInputHistory, tmux?: string) {
        this.output = new TerminalOutputNotifier(id);
        if (tmux) this.tmux = tmuxWindows(tmux, (args, maxBytes) => {
            this.requireLive();
            return runLocalTmux(args, this.lifetime.signal, maxBytes);
        });
        this.subscriptions = [pty.onData(data => this.append(data)), pty.onExit(event => {
            this.exited = true; this.exitCode = event.exitCode; this.stopped();
            this.output.changed(this.offset + this.buffer.length, true);
            logger.info('Server terminal exited', {operation: 'exit', operationId: id, stage: 'process', result: event.exitCode === 0 ? 'success' : 'failure', exitCode: event.exitCode, durationMs: Date.now() - this.started});
        })];
    }
    private append(data: string): void {
        const startOffset = this.offset + this.buffer.length;
        this.buffer += data;
        this.output.changed(startOffset + data.length, false, startOffset, data);
        if (this.buffer.length <= BUFFER_LIMIT) return;
        const removed = this.buffer.length - BUFFER_LIMIT;
        this.buffer = this.buffer.slice(removed); this.offset += removed;
    }
    async onOutput(listener: (cursor: number, ended: boolean, startOffset?: number, chunk?: string) => void): Promise<() => void> {
        if (this.disposed) throw new FSError('EIO', 'Server terminal has exited; open a new terminal');
        return this.output.subscribe(listener);
    }
    async readOutput(cursor: number) {
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.offset + this.buffer.length)
            throw new FSError('EINVAL', 'Invalid terminal output cursor');
        const start = Math.max(cursor, this.offset), output = this.buffer.slice(start - this.offset, start - this.offset + 32768);
        return {output, cursor: start + output.length, truncated: cursor < this.offset,
            exited: this.exited && start + output.length === this.offset + this.buffer.length, exitCode: this.exitCode};
    }
    async sendInput(data: string): Promise<void> {
        this.requireLive();
        if (typeof data !== 'string' || Buffer.byteLength(data) > 16384) throw new FSError('EINVAL', 'Terminal input exceeds 16 KiB');
        this.perform('write', () => this.pty.write(data));
    }
    async resizeTerminal(cols: number, rows: number): Promise<void> {
        this.requireLive();
        if (![cols, rows].every(value => Number.isInteger(value) && value >= 2 && value <= 500))
            throw new FSError('EINVAL', 'Terminal dimensions must be between 2 and 500');
        this.perform('resize', () => this.pty.resize(cols, rows));
    }
    private perform(operation: string, action: () => void): void {
        const started = Date.now();
        try { action(); }
        catch {
            logger.error('Server terminal operation failed', {operation, operationId: this.id, stage: 'process', result: 'failure', code: 'TERMINAL_IO_FAILED', durationMs: Date.now() - started});
            throw new FSError('EIO', `Server terminal ${operation} failed; close and reopen the terminal`);
        }
    }
    private requireLive(): void {
        if (this.disposed || this.exited) throw new FSError('EIO', 'Server terminal has exited; open a new terminal');
    }
    dispose(): Promise<void> { return this.closing ??= this.close(); }
    private async close(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;
        this.output.clear();
        this.lifetime.abort();
        let result = 'failure';
        try {
            if (!this.exited) {
                this.perform('close', () => this.pty.kill('SIGHUP'));
                let timer: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([this.stoppedPromise, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
                clearTimeout(timer);
                if (!this.exited) this.perform('kill', () => this.pty.kill('SIGKILL'));
            }
            result = 'success';
        }
        finally {
            this.subscriptions.forEach(subscription => subscription.dispose()); this.release();
            logger.info('Server terminal closed', {operation: 'close', operationId: this.id, stage: 'cleanup', result, durationMs: Date.now() - this.started});
        }
    }
}

import {randomUUID} from 'node:crypto';
import type {ClientChannel} from 'ssh2';
import {FSError} from '@nestos/vfs-core';
import type {ServerTerminal, TerminalInputHistory, TmuxWindows} from '@nestos/app-contracts/services';
import {SshError} from './ssh-errors';
import {TerminalOutputNotifier} from './output-notifier';

type Category = ConstructorParameters<typeof SshError>[0];
type LogExit = (operation: string, durationMs: number, code?: Category) => void;
const BUFFER_LIMIT = 256 * 1024;

export class SshTerminal implements ServerTerminal {
    readonly id = randomUUID();
    private buffer = '';
    private offset = 0;
    private ended = false;
    private disposed = false;
    private exitCode: number | null = null;
    private failure?: Category;
    private readonly output = new TerminalOutputNotifier(this.id);

    constructor(private readonly channel: ClientChannel, private readonly disconnect: () => void,
        private readonly release: () => void, private readonly log: LogExit,
        readonly inputHistory?: TerminalInputHistory, readonly tmux?: TmuxWindows, private readonly authorize?: () => void) {
        const started = Date.now();
        channel.setEncoding('utf8');
        channel.on('data', (chunk: string) => this.append(chunk));
        channel.stderr.resume();
        channel.on('error', () => { this.failure = 'SSH_DISCONNECTED'; });
        channel.once('close', (code?: number) => {
            this.ended = true;
            this.exitCode = code ?? null;
            if (!this.disposed && (typeof code !== 'number' || (tmux && code !== 0)))
                this.failure ??= tmux && code === 41 ? 'SSH_NO_TMUX' : tmux && code === 43 ? 'SSH_TARGET_GONE' : 'SSH_DISCONNECTED';
            this.output.changed(this.offset + this.buffer.length, true);
            this.disconnect();
            this.log('exit', Date.now() - started, this.failure);
        });
    }

    private append(data: string): void {
        const startOffset = this.offset + this.buffer.length;
        this.buffer += data;
        this.output.changed(startOffset + data.length, false, startOffset, data);
        const discard = Math.max(0, this.buffer.length - BUFFER_LIMIT);
        if (discard) { this.buffer = this.buffer.slice(discard); this.offset += discard; }
    }
    async onOutput(listener: (cursor: number, ended: boolean, startOffset?: number, chunk?: string) => void): Promise<() => void> {
        this.authorize?.();
        if (this.disposed) throw new SshError('SSH_DISCONNECTED');
        return this.output.subscribe(listener);
    }

    async readOutput(cursor: number) {
        this.authorize?.();
        if (this.disposed) throw new SshError('SSH_DISCONNECTED');
        const end = this.offset + this.buffer.length;
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > end)
            throw new FSError('EINVAL', 'Invalid terminal output cursor');
        if (this.ended && this.failure && cursor === end) throw new SshError(this.failure);
        const start = Math.max(cursor, this.offset), output = this.buffer.slice(start - this.offset, start - this.offset + 32768);
        return {output, cursor: start + output.length, truncated: cursor < this.offset,
            exited: this.ended && !this.failure && start + output.length === end, exitCode: this.exitCode};
    }

    async sendInput(data: string): Promise<void> {
        if (typeof data !== 'string' || Buffer.byteLength(data) > 16384) throw new FSError('EINVAL', 'Terminal input exceeds 16 KiB');
        if (this.channel.writableLength + Buffer.byteLength(data) > 65536)
            throw new FSError('EBUSY', 'The SSH host is not reading terminal input. Wait for it or reconnect');
        await this.io('write', () => this.channel.write(data));
    }

    async resizeTerminal(cols: number, rows: number): Promise<void> {
        if (![cols, rows].every(value => Number.isInteger(value) && value >= 2 && value <= 500))
            throw new FSError('EINVAL', 'Terminal dimensions must be between 2 and 500');
        await this.io('resize', () => this.channel.setWindow(rows, cols, 0, 0));
    }

    private async io(operation: string, action: () => unknown): Promise<void> {
        this.authorize?.();
        if (this.ended || this.disposed) throw new SshError(this.failure ?? 'SSH_DISCONNECTED');
        const started = Date.now();
        try { action(); }
        catch { this.log(operation, Date.now() - started, 'SSH_IO_FAILED'); throw new SshError('SSH_IO_FAILED'); }
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        const started = Date.now();
        this.disposed = true;
        this.output.clear();
        this.disconnect();
        this.release();
        this.log('close', Date.now() - started);
    }
}

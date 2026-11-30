import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {FSError} from '@nestos/vfs-core';

const exec = promisify(execFile);
export const tmuxSocket = ['-L', 'default'];
export class LocalTmuxError extends FSError {
    constructor(readonly category: string, code: 'EIO' | 'ECAPABILITY', message: string) { super(code, message); }
}

export function tmuxEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {...process.env, TERM: 'xterm-256color'};
    delete env.TMUX;
    delete env.TMUX_PANE;
    return env;
}

export function validLocalTarget(target: unknown): target is string {
    return typeof target === 'string' && target.length > 0 && !/[\x00-\x1f\x7f]/.test(target);
}

export async function runLocalTmux(args: string[], signal: AbortSignal, maxBuffer = 65536): Promise<string> {
    if (process.platform === 'win32') throw new FSError('ECAPABILITY', 'Local tmux requires a Unix host');
    const {stdout} = await exec('tmux', [...tmuxSocket, ...args],
        {env: {...tmuxEnvironment(), LC_ALL: 'C'}, timeout: 3000, maxBuffer, signal});
    return stdout;
}

export async function localTmuxSessions(signal: AbortSignal): Promise<Array<{id: string; name: string}>> {
    try {
        const stdout = await runLocalTmux(['list-sessions', '-F', '#{session_id} #{session_name}'], signal);
        return stdout.split('\n').flatMap(line => {
            const row = /^(\$[0-9]+) (.*)$/.exec(line);
            return row && validLocalTarget(row[2]) ? [{id: row[1]!, name: row[2]}] : [];
        });
    } catch (error) {
        if (error instanceof FSError) throw error;
        const {code, stderr, killed} = error as {code?: string; stderr?: string; killed?: boolean};
        if (signal.aborted) throw new LocalTmuxError('LOCAL_TMUX_VIEW_CLOSED', 'EIO', 'Terminal view is closed');
        if (code === 'ENOENT') throw new LocalTmuxError('LOCAL_TMUX_NOT_INSTALLED', 'ECAPABILITY', 'Install tmux on the NestOS host and make it available on the service PATH');
        if (stderr?.startsWith('no server running') || stderr?.endsWith('(No such file or directory)\n')) return [];
        if (killed) throw new LocalTmuxError('LOCAL_TMUX_TIMEOUT', 'EIO', 'Local tmux did not respond in time. Check the service account’s tmux server');
        throw new LocalTmuxError('LOCAL_TMUX_LIST_FAILED', 'EIO', 'Could not list local tmux sessions. Check the service account’s default tmux socket');
    }
}

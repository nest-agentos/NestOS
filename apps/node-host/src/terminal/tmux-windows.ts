import {randomUUID} from 'node:crypto';
import {createModuleLogger} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {TmuxWindows, TmuxWindow} from '@nestos/app-contracts/services';

const logger = createModuleLogger('tmux-windows');
const format = '#{window_id} #{window_index} #{window_active} #{window_name}';

export function tmuxWindows(session: string, run: (args: string[]) => Promise<string>): TmuxWindows {
    return {
        listWindows: () => operation('listWindows', async () => {
            const output = await run(['list-windows', '-t', session, '-F', format]);
            return output.split('\n').flatMap(parseWindow);
        }),
        selectWindow: id => operation('selectWindow', async () => {
            if (typeof id !== 'string' || !/^@[0-9]+$/.test(id)) throw new FSError('EINVAL', 'Choose an existing tmux window');
            await run(['select-window', '-t', session + ':' + id]);
        }),
    };
}

function parseWindow(line: string): TmuxWindow[] {
    const match = /^(@[0-9]+) ([0-9]+) ([01]) (.*)$/.exec(line);
    return match ? [{id: match[1]!, index: Number(match[2]), active: match[3] === '1', name: match[4]!}] : [];
}

async function operation<T>(operation: string, action: () => Promise<T>): Promise<T> {
    const details = {operation, operationId: randomUUID(), stage: 'tmux'};
    const started = Date.now();
    try {
        const value = await action();
        logger.debug('Tmux window operation completed', {...details, result: 'success', durationMs: Date.now() - started});
        return value;
    } catch (error) {
        const failure = error instanceof FSError ? error : new FSError('EIO', 'Tmux window is unavailable. Refresh the window list');
        logger.warn('Tmux window operation failed', {...details, code: failure.code, result: 'failure', durationMs: Date.now() - started});
        throw failure;
    }
}

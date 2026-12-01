import {randomUUID} from 'node:crypto';
import {createModuleLogger} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {TmuxWindows, TmuxWindow, TmuxPaneSnapshot} from '@nestos/app-contracts/services';

const logger = createModuleLogger('tmux-windows');
const format = '#{window_id} #{window_index} #{window_active} #{window_name}';
const CAPTURE_LIMIT = 4 * 1024 * 1024;
const HISTORY_ROWS = 3000;
const IN_COPY_MODE = '#{==:#{pane_mode},copy-mode}';
const CAN_ENTER_HISTORY = '#{&&:#{==:#{pane_mode},},#{>:#{history_size},0}}';
type TmuxCommand = (args: string[], maxBytes?: number) => Promise<string>;

export function tmuxWindows(session: string, run: TmuxCommand): TmuxWindows {
    return {
        listWindows: () => operation('listWindows', async () => {
            const output = await run(['list-windows', '-t', session, '-F', format]);
            return output.split('\n').flatMap(parseWindow);
        }),
        selectWindow: id => operation('selectWindow', async () => {
            if (typeof id !== 'string' || !/^@[0-9]+$/.test(id)) throw new FSError('EINVAL', 'Choose an existing tmux window');
            await run(['select-window', '-t', session + ':' + id]);
        }),
        scrollHistory: lines => operation('scrollHistory', () => scrollHistory(session, lines, run),
            'Cannot scroll the tmux pane history'),
        capturePane: historyRows => operation('capturePane', () => capturePane(session, run, historyRows),
            'Cannot read the active tmux pane output'),
    };
}

async function capturePane(session: string, run: TmuxCommand, historyRows = HISTORY_ROWS): Promise<TmuxPaneSnapshot> {
    if (!Number.isInteger(historyRows) || historyRows < 1 || historyRows > HISTORY_ROWS)
        throw new FSError('EINVAL', 'Invalid tmux pane history range');
    const state = await run(['display-message', '-p', '-t', session + ':',
        '#{pane_id}|#{history_size}|#{scroll_position}|#{pane_width}|#{pane_height}']);
    const match = /^(%[0-9]+)\|([0-9]+)\|([0-9]*)\|([0-9]+)\|([0-9]+)$/.exec(state.trim());
    if (!match) throw new FSError('EIO', 'Cannot find the active tmux pane');
    const history = Number(match[2]), offset = Number(match[3]), width = Number(match[4]), height = Number(match[5]);
    const rows = Math.min(historyRows, history, Math.max(0, Math.floor(CAPTURE_LIMIT / 2 / (width * 8 + 1)) - height));
    const text = await run(['capture-pane', '-p', '-t', match[1]!, '-S', String(-rows)], CAPTURE_LIMIT);
    return {text, top: Math.max(0, rows - offset), truncated: history > rows};
}

async function scrollHistory(session: string, lines: number, run: (args: string[]) => Promise<string>): Promise<void> {
    if (!Number.isInteger(lines) || Math.abs(lines) > 64) throw new FSError('EINVAL', 'Invalid tmux history scroll distance');
    if (!/^\$[0-9]+$/.test(session)) throw new FSError('EINVAL', 'Invalid tmux session');
    const target = session + ':';
    const conditional = ['if-shell', '-F', '-t', target];
    const keys = lines === 0 ? 'cancel' : `-N ${Math.abs(lines)} ${lines < 0 ? 'scroll-up' : 'scroll-down'}`;
    const scroll = [...conditional, IN_COPY_MODE, `send-keys -t '${target}' -X ${keys}`];
    // Format conditions run in tmux's command queue, without a shell or a separate state query.
    const enter = [...conditional, CAN_ENTER_HISTORY, `copy-mode -e -t '${target}'`];
    await run(lines < 0 ? [...enter, ';', ...scroll] : scroll);
}

function parseWindow(line: string): TmuxWindow[] {
    const match = /^(@[0-9]+) ([0-9]+) ([01]) (.*)$/.exec(line);
    return match ? [{id: match[1]!, index: Number(match[2]), active: match[3] === '1', name: match[4]!}] : [];
}

async function operation<T>(operation: string, action: () => Promise<T>,
    failureMessage = 'Tmux window is unavailable. Refresh the window list'): Promise<T> {
    const details = {operation, operationId: randomUUID(), stage: 'tmux'};
    const started = Date.now();
    try {
        const value = await action();
        logger.debug('Tmux window operation completed', {...details, result: 'success', durationMs: Date.now() - started});
        return value;
    } catch (error) {
        const failure = error instanceof FSError ? error : new FSError('EIO', failureMessage);
        logger.warn('Tmux window operation failed', {...details, code: failure.code, result: 'failure', durationMs: Date.now() - started});
        throw failure;
    }
}

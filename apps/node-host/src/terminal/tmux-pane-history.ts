import {createHash} from 'node:crypto';
import type {TmuxPaneHistoryPage} from '@nestos/app-contracts/services';
import {FSError} from '@nestos/vfs-core';
import {CAPTURE_LIMIT, captureRowLimit, describePane, parsePaneState, type TmuxCommand, type TmuxPaneState} from './tmux-pane';

const PAGE_ROWS = 600;
const ANCHOR_ROWS = 8;
const LOOKBACK_ROWS = PAGE_ROWS;
type Cursor = {pane: string; width: number; alternate: boolean; index: number; count: number; hash: string};

export async function readPaneHistory(session: string, run: TmuxCommand, before?: string): Promise<TmuxPaneHistoryPage> {
    const cursor = before === undefined ? undefined : decodeCursor(before);
    const pane = parsePaneState(await run(describePane(session + ':')));
    if (cursor && (cursor.pane !== pane.id || cursor.width !== pane.width || cursor.alternate !== pane.alternate))
        throw historyChanged();
    return cursor ? readOlder(pane, cursor, run) : readRecent(pane, run);
}

async function readRecent(pane: TmuxPaneState, run: TmuxCommand): Promise<TmuxPaneHistoryPage> {
    const visibleRows = pane.alternate ? 0 : pane.height;
    const rows = Math.min(PAGE_ROWS, Math.max(0, captureRowLimit(pane.width) - visibleRows));
    if (pane.alternate && (!pane.history || !rows))
        return {text: '', top: 0, truncated: false, alternateScreen: 'empty'};
    const {state, text} = await captureRange(pane, run, -rows, pane.alternate ? -1 : undefined);
    if (state.alternate && !state.history) return {text: '', top: 0, truncated: false, alternateScreen: 'empty'};
    const captured = Math.min(state.history, rows);
    const index = state.history - captured;
    return {text, top: Math.max(0, captured - state.offset), truncated: index > 0,
        before: encodeCursor(state, index, splitRows(text)), ...alternateHistory(state)};
}

async function readOlder(pane: TmuxPaneState, cursor: Cursor, run: TmuxCommand): Promise<TmuxPaneHistoryPage> {
    const stop = Math.min(pane.history, cursor.index + cursor.count);
    const budget = Math.min(PAGE_ROWS + LOOKBACK_ROWS + cursor.count, captureRowLimit(pane.width));
    if (stop < cursor.count || budget <= cursor.count) throw historyChanged();
    const start = Math.max(0, stop - budget);
    const {state, text} = await captureRange(pane, run, start - pane.history, stop - pane.history - 1);
    const rows = splitRows(text);
    const base = Math.max(0, state.history + start - pane.history);
    const anchor = locateAnchor(rows, cursor, cursor.index - base);
    const first = Math.max(0, anchor - PAGE_ROWS);
    const index = base + first;
    if (first === anchor && index > 0) throw historyChanged();
    return {text: first === anchor ? '' : rows.slice(first, anchor).join('\n') + '\n', top: 0,
        truncated: index > 0, before: encodeCursor(state, index, rows.slice(first, first + ANCHOR_ROWS)), ...alternateHistory(state)};
}

function alternateHistory(state: TmuxPaneState): Pick<TmuxPaneHistoryPage, 'alternateScreen'> {
    return state.alternate ? {alternateScreen: 'retained'} : {};
}

async function captureRange(pane: TmuxPaneState, run: TmuxCommand, start: number, end?: number) {
    // Read the coordinates and the grid in the same tmux command queue turn.
    const capture = ['capture-pane', '-p', '-t', pane.id, '-S', String(start)];
    if (end !== undefined) capture.push('-E', String(end));
    const output = await run([...describePane(pane.id), ';', ...capture], CAPTURE_LIMIT);
    const lineEnd = output.indexOf('\n');
    if (lineEnd < 0) throw historyChanged();
    const state = parsePaneState(output.slice(0, lineEnd));
    if (state.width !== pane.width || state.height !== pane.height || state.alternate !== pane.alternate) throw historyChanged();
    return {state, text: output.slice(lineEnd + 1)};
}

function locateAnchor(rows: string[], cursor: Cursor, expected: number): number {
    const last = Math.min(rows.length - cursor.count, expected);
    const matches = (index: number) => digest(rows.slice(index, index + cursor.count)) === cursor.hash;
    if (last === expected && last >= 0 && matches(last)) return last;
    let found = -1;
    // tmux may evict older rows in batches when it reaches history-limit.
    for (let index = last; index >= 0; index--) {
        if (!matches(index)) continue;
        if (found !== -1) throw historyChanged();
        found = index;
    }
    if (found === -1) throw historyChanged();
    return found;
}

function splitRows(text: string): string[] {return text.replace(/\n$/, '').split('\n');}
function digest(rows: string[]): string {return createHash('sha256').update(rows.join('\n')).digest('hex');}

function encodeCursor(pane: TmuxPaneState, index: number, rows: string[]): string | undefined {
    if (!index) return undefined;
    const anchor = rows.slice(0, ANCHOR_ROWS);
    return [pane.id, pane.width, index, anchor.length, digest(anchor), Number(pane.alternate)].join(':');
}

function decodeCursor(value: unknown): Cursor {
    const match = typeof value === 'string' && /^(%[0-9]{1,10}):([0-9]{1,9}):([1-9][0-9]{0,8}):([1-8]):([a-f0-9]{64})(?::([01]))?$/.exec(value);
    if (!match) throw new FSError('EINVAL', 'Invalid tmux pane history cursor');
    return {pane: match[1]!, width: Number(match[2]), index: Number(match[3]), count: Number(match[4]), hash: match[5]!,
        alternate: match[6] === '1'};
}

function historyChanged(): FSError {
    return new FSError('ECONFLICT', 'Tmux history has changed. Return to live output, then reopen history.');
}

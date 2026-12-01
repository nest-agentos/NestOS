import {FSError} from '@nestos/vfs-core';

export const CAPTURE_LIMIT = 4 * 1024 * 1024;
export type TmuxCommand = (args: string[], maxBytes?: number) => Promise<string>;
export interface TmuxPaneState {id: string; history: number; offset: number; width: number; height: number; alternate: boolean}

export function describePane(target: string): string[] {
    return ['display-message', '-p', '-t', target, '#{pane_id}|#{history_size}|#{scroll_position}|#{pane_width}|#{pane_height}|#{alternate_on}'];
}

export function parsePaneState(state: string): TmuxPaneState {
    const match = /^(%[0-9]+)\|([0-9]+)\|([0-9]*)\|([0-9]+)\|([0-9]+)\|([01])$/.exec(state.trim());
    if (!match) throw new FSError('EIO', 'Cannot find the active tmux pane');
    return {id: match[1]!, history: Number(match[2]), offset: Number(match[3]), width: Number(match[4]), height: Number(match[5]),
        alternate: match[6] === '1'};
}

export function captureRowLimit(width: number): number {return Math.floor(CAPTURE_LIMIT / 2 / (width * 8 + 1));}

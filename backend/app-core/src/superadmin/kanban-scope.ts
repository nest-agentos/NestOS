import type {KanbanClient} from '@nestos/kanban/contracts';
import {FSError} from '@nestos/vfs-core';

export type KanbanBoardSelector = {boardId?: string; boardName?: string};
type Board = {id: string; title: string; deletedAt?: number};

export function kanbanQueryError(code: string, message: string, choices?: readonly Board[]) {
    return Object.assign(new FSError(code === 'KANBAN_BOARD_NOT_FOUND' ? 'ENOENT' : 'EINVAL', message), {remoteCode: code,
        ...(choices ? {boards: choices.slice(0, 12).map(({id, title}) => ({id, title}))} : {})});
}

export async function selectKanbanBoards(client: Pick<KanbanClient, 'boardHeaders' | 'catalog'>, selector: KanbanBoardSelector) {
    const boardId = selector.boardId?.trim(), boardName = selector.boardName?.trim();
    if (boardId && boardName) throw kanbanQueryError('KANBAN_BOARD_SELECTOR_CONFLICT', 'Supply either a board ID or an exact board title');
    const boards = (await (client.boardHeaders?.() ?? client.catalog())).filter(board => !board.deletedAt);
    if (!boardId && !boardName) return boards;
    const normalize = (value: string) => value.trim().normalize('NFC').toLowerCase();
    const matching = boards.filter(board => boardId ? board.id === boardId : normalize(board.title) === normalize(boardName!));
    if (!matching.length) throw kanbanQueryError('KANBAN_BOARD_NOT_FOUND', 'Kanban board unavailable');
    if (matching.length > 1) throw kanbanQueryError('KANBAN_BOARD_AMBIGUOUS', 'Multiple authorized boards have that title', matching);
    return matching;
}

/** Read tools can hand ambiguity back to the model without losing earlier results in the round. */
export function recoverKanbanQuery(error: unknown, code: string): unknown {
    const boards = (error as {boards?: unknown})?.boards;
    if (code === 'KANBAN_BOARD_AMBIGUOUS') return {status: 'needs_board_selection', code, boards};
    if (code === 'KANBAN_BOARD_REQUIRED') return {status: 'needs_board_selection', code,
        guidance: 'Reuse the current report for cross-board questions and cite its references. For single-board details supply boardId or exact boardName.',
        verificationQuery: {tool: 'superadmin_kanban_activity', input: {focus: 'verification'}}};
    if (code === 'KANBAN_BOARD_NOT_FOUND' || code === 'KANBAN_BOARD_SELECTOR_CONFLICT') return {status: 'needs_board_selection', code,
        guidance: 'Find the authorized board by title and supply its exact ID.'};
    if (code === 'KANBAN_DECISION_STATE_INVALID' || code === 'KANBAN_TASK_PHASE_INVALID') return {status: 'invalid_filter', code,
        guidance: 'Use the state or phase shown in the latest result. For unfinished verification use waiting-verification, or focus the activity report on verification.'};
}

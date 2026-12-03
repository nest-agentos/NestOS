import {RoundLog, type PersistedRound} from '@nestos/llm-session';
import {assistantResponseText, type ConversationManifest, type ISessionRepository} from '@nestos/llm-session/contracts';

export const SESSION_HISTORY_LIMIT = 12;
export const DEFAULT_SESSION_HISTORY_LIMIT = 6;

export async function readSessionHistory(repository: ISessionRepository, manifest: ConversationManifest, limit: number, signal: AbortSignal) {
    const log = new RoundLog(repository, manifest.id), rounds = [];
    const visited = new Set<string>();
    let id = manifest.currentHead, historyGap = false;
    while (id && visited.size < limit) {
        signal.throwIfAborted();
        if (visited.has(id)) {historyGap = true; break;}
        visited.add(id);
        const round = await log.readRound(id, manifest.currentBranch, manifest);
        if (!round || round.sessionId !== manifest.id) {historyGap = true; break;}
        id = round.historyParentIds[0] ?? null;
        if (!round._deleted && (!round.exposure || round.exposure === 'public')) rounds.push(summarizeRound(round));
    }
    signal.throwIfAborted();
    return {branch: manifest.currentBranch, rounds: rounds.reverse(), scanned: visited.size, hasMore: !historyGap && !!id, historyGap};
}

function summarizeRound(round: PersistedRound) {
    const request = round.input.filter(message => message.role === 'user').map(message => typeof message.content === 'string'
        ? message.content : message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')).join('\n').trim();
    const response = assistantResponseText(round);
    return {createdAt: round.createdAt, status: round.status, request: request.slice(0, 1600), response: response.slice(0, 2400),
        truncated: request.length > 1600 || response.length > 2400};
}

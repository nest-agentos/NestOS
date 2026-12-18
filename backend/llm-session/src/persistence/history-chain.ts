import type { PersistedRound, RoundManifest } from './round-types';

export interface SessionHistoryChain {
    chain: string[];
    rounds: PersistedRound[];
    branch: string;
}

/** The reverse index cannot tell which parent of a merge comes first. Stop the page at that round. */
function singleParents(children: RoundManifest['children']): Map<string, string | null> {
    const parents = new Map<string, string | null>();
    for (const [parent, ids] of Object.entries(children ?? {})) {
        for (const id of ids) {
            const previous = parents.get(id);
            parents.set(id, previous === undefined || previous === parent ? parent : null);
        }
    }
    return parents;
}

function historyPage(head: string, parents: Map<string, string | null>, visited: Set<string>): string[] {
    const page = new Set<string>();
    let current: string | null | undefined = head;
    while (current && page.size < 256 && !visited.has(current) && !page.has(current)) {
        page.add(current);
        current = parents.get(current);
    }
    return [...page];
}

/** Only the document establishes the next logical ID. A stale edge ends the batch, never the history. */
export async function collectIndexedHistory(manifest: RoundManifest,
    read: (ids: string[], indexed: boolean) => Promise<(string | undefined)[]>, selected?: string[]): Promise<SessionHistoryChain> {
    const {currentBranch: branch, currentHead} = manifest;
    if (!currentHead) return {chain: [], rounds: [], branch};
    const chain: string[] = [], rounds: PersistedRound[] = [], visited = new Set<string>();
    const parents = singleParents(manifest.children), overrides = manifest.branchMeta[branch]?.roundOverrides;
    let current: string | undefined = currentHead;
    while (current && !visited.has(current)) {
        const ids = historyPage(current, parents, visited);
        const documents = await read(ids.map(id => overrides?.[id] ?? id), parents.size > 0);
        for (const [i, id] of ids.entries()) {
            if (id !== current) break;
            visited.add(id);
            chain.push(id);
            const round = parseRoundDocument(documents[i]);
            if (round) {
                selected?.push(documents[i]!);
                rounds.push(overrides?.[id] ? {...round, id} : round);
            }
            current = round?.historyParentIds[0];
        }
    }
    return {chain: chain.reverse(), rounds: rounds.reverse(), branch};
}

/** Only immutable document strings cross readers. A missing parent has an ID but no document. */
export function historyReader(history: SessionHistoryChain, selected: string[]) {
    const ids = history.chain.slice(), {branch} = history;
    const logicalIds = history.rounds.map(round => round.id);
    selected.reverse();
    return (): SessionHistoryChain => ({
        branch, chain: ids.slice(),
        rounds: selected.map((raw, index) => {
            const round = JSON.parse(raw) as PersistedRound;
            round.id = logicalIds[index];
            return round;
        }),
    });
}

/** Read only the selected parent chain; unrelated branches and assets stay untouched. */
export async function collectHistoryChain(
    manifest: Pick<RoundManifest, 'currentHead' | 'currentBranch'>,
    readRound: (id: string) => Promise<PersistedRound | null>,
): Promise<SessionHistoryChain> {
    const chain: string[] = [], rounds: PersistedRound[] = [], visited = new Set<string>();
    let current: string | null | undefined = manifest.currentHead;
    while (current && !visited.has(current)) {
        visited.add(current);
        chain.push(current);
        const round = await readRound(current);
        if (round) rounds.push(round);
        current = round?.historyParentIds[0];
    }
    return { chain: chain.reverse(), rounds: rounds.reverse(), branch: manifest.currentBranch };
}

/** Preserve missing/corrupt-round tolerance for both individual and snapshot reads. */
export async function readRoundDocument(read: () => Promise<string | null>): Promise<PersistedRound | null> {
    return parseRoundDocument(await read());
}

export function parseRoundDocument(content?: string | null): PersistedRound | null {
    try {
        const round = content ? JSON.parse(content) as PersistedRound : null;
        return round && typeof round.id === 'string' && Array.isArray(round.historyParentIds) ? round : null;
    } catch { return null; }
}

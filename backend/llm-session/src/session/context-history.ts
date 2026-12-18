import type {ContextAssemblerDeps, ContextRoundSource} from '@nestos/llm-context';
import {readBranchHistory, type BranchHistoryReader} from '../persistence/branch-history-reader';
import type {SessionHistoryChain} from '../persistence/history-chain';
import type {RoundLog} from '../persistence/round-log';
import type {ISessionRepository} from '../persistence/types';

/** Preserve the logical document key, even when its payload is branch-owned or missing. */
function indexLineage(history: SessionHistoryChain | undefined, branch: string, head: string) {
    if (!history || history.branch !== branch || history.chain.at(-1) !== head) return;
    const offset = history.chain.length - history.rounds.length;
    const records = new Map<string, ContextRoundSource | null>();
    for (const [i, id] of history.chain.entries()) records.set(id, history.rounds[i - offset] ?? null);
    return records;
}

/** One assembler owns the snapshot. The context library still validates parents and applies its profile. */
export async function contextHistory(engine: ISessionRepository & BranchHistoryReader, sessionId: string, log: RoundLog) {
    const load = engine[readBranchHistory]?.bind(engine);
    const session = load ? await engine.getManifest(sessionId) : undefined;
    const manifest = session ?? await log.loadManifest();
    const reader = (branch: string, head: string | null): ContextAssemblerDeps['readRound'] => {
        const single = (id: string) => log.readRound(id, branch, manifest);
        const revision = session?.revision;
        if (!load || !head || revision === undefined || manifest.branches[branch] !== head) return single;
        let pending: Promise<ReturnType<typeof indexLineage>> | undefined;
        return async id => {
            if (id === head) pending ??= load(sessionId, branch, head, revision).then(history => indexLineage(history, branch, head));
            const round = (await pending)?.get(id);
            return round === undefined ? single(id) : round;
        };
    };
    return {manifest, session, reader};
}

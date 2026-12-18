import type {SessionHistoryChain} from './history-chain';

/** Internal execution capability. Never included in the string-based repository or RPC contract. */
export const readBranchHistory = Symbol('readBranchHistory');
export interface BranchHistoryReader {
    [readBranchHistory]?(id: string, branch: string, head: string | null, revision: number): Promise<SessionHistoryChain | undefined>;
}

import type {StartupReadResult} from '@nestos/app-contracts/services';
import {MOBILE_NAVIGATION_QUERY} from '@nestos/ui-common';
import {getFileRecoveryOwner} from '../persistence/file-recovery-store';

export const XIANGQI_ID = 'xiangqi';
export const gameResource = (id: string) => 'games/' + id;
export const gameDocument = (id: string) => 'entertainment-game.' + id;
export type GameStartup = () => StartupReadResult | undefined;
export interface GameSaveSeed {name: string; value: unknown}

/** Desktop opens the first navigation link. Mobile root routes remain on the list. */
export function initialGameDocument(resource?: string): string | undefined {
    if (resource === gameResource(XIANGQI_ID) || (!resource && !globalThis.matchMedia?.(MOBILE_NAVIGATION_QUERY).matches))
        return gameDocument(XIANGQI_ID);
}

/** The first mount consumes the response, including a successfully resolved missing save. */
export function gameSaveSeed(read?: GameStartup): (id: string) => GameSaveSeed | undefined {
    const owner = getFileRecoveryOwner();
    return id => {
        const startup = read?.();
        read = undefined;
        const name = gameDocument(id), documents = startup?.documents?.value;
        if (owner !== getFileRecoveryOwner() || !documents || !startup?.request.documents?.includes(name)) return;
        return {name, value: documents[name]};
    };
}

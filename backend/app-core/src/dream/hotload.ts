import {sha256HexSync} from '@nestos/common';
import {assembleDreamHotload as assemblePortableHotload, type DreamHotloadEntry, type DreamHotloadItem} from '@nestos/dream';

export type {DreamHotloadEntry, DreamHotloadItem};

/** Count the exact injected UTF-8 text conservatively and never split an entry. */
export function assembleDreamHotload(owner: string, items: readonly DreamHotloadItem[], limit: number, budget: number,
    query?: string): DreamHotloadEntry[] {
    return assemblePortableHotload(owner, items, limit, budget, sha256HexSync, query);
}

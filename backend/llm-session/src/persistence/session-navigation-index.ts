import {invalidateDirectory,markPresent,clearIfEmpty} from './navigation-directory';
import {FSError, type ISeqFileReadTransaction, type ISeqFileTransaction} from '@nestos/vfs-core';
import type {SeqKeyPage, SeqKeyQuery} from '@nestos/vfs-core/seq';
import type { SessionSummary } from './types';

export const NAVIGATION_PATH = '/var/lib/sessions/folders.seq';
export const NAVIGATION_VERSION = 'navigation-version';
export const NAVIGATION_REVISION = 'navigation-revision';
export const NAVIGATION_SCHEMA = '4';
export const sessionDeletionKey = (id: string) => `deleting/${id}`;
export const recentNavigationPrefix = (folder: string | null, agentId?: string, rootsOnly = false) =>
    rootsOnly ? `session-roots/${encodeURIComponent(folder ?? '')}/`
        : `recent/${encodeURIComponent(folder ?? '')}/${agentId ? 'agent/' + encodeURIComponent(agentId) : 'all'}/`;
export function recentNavigationKey(folder: string | null, updatedAt: number, id: string, agentId?: string, rootsOnly = false): string {
    const time = Number.isFinite(updatedAt) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(updatedAt))) : 0;
    return recentNavigationPrefix(folder, agentId, rootsOnly) + `${String(Number.MAX_SAFE_INTEGER - time).padStart(16, '0')}/${id}`;
}
function recentKeys(session: SessionSummary): string[] {
    return [recentNavigationKey(session.folder ?? null, session.updatedAt, session.id),
        ...(!session.parentSessionId ? [recentNavigationKey(session.folder ?? null, session.updatedAt, session.id, undefined, true)] : []),
        ...(session.createdWithAgentId ? [recentNavigationKey(session.folder ?? null, session.updatedAt, session.id, session.createdWithAgentId)] : [])];
}
function serializeRecentSummary(session: SessionSummary): string {
    const {id, title, createdAt, updatedAt, lastResponseAt, folder, parentSessionId, createdWithAgentId, archivedAt} = session;
    return JSON.stringify({id, title, createdAt, updatedAt, lastResponseAt, folder, parentSessionId, createdWithAgentId,
        ...(archivedAt !== undefined ? {archivedAt} : {})});
}
async function indexRecent(tx: ISeqFileTransaction, session: SessionSummary, before?: SessionSummary | null): Promise<void> {
    const location = `recent-location/${session.id}`, keys = recentKeys(session);
    const old: string[] = before ? recentKeys(before) : JSON.parse(await tx.getEntry(NAVIGATION_PATH, location) ?? '[]');
    for (const key of old) if (!keys.includes(key)) await tx.deleteEntry(NAVIGATION_PATH, key);
    const encoded = serializeRecentSummary(session);
    for (const key of keys) await tx.setEntry(NAVIGATION_PATH, key, encoded);
    await tx.setEntry(NAVIGATION_PATH, location, JSON.stringify(keys));
}
export const navigationPrefix = (folder: string | null) => `navigation/${encodeURIComponent(folder ?? '')}/`;
export const childNavigationPrefix = (parent: string) => `session-children/${parent}/`;
const countKey = (parent: string) => `session-child-count/${parent}`;

export async function resetFamilyNavigation(tx: ISeqFileTransaction): Promise<void> {
    for (const keyPrefix of ['session-roots/', 'session-child-parent/', 'session-children/', 'session-child-count/']) {
        const keys: string[] = [];
        await tx.walkEntries(NAVIGATION_PATH, entry => {keys.push(entry.key); return true;}, {keyPrefix});
        for (const key of keys) await tx.deleteEntry(NAVIGATION_PATH, key);
    }
}

export async function attachChildFlags(tx: ISeqFileReadTransaction, rows: SessionSummary[]): Promise<SessionSummary[]> {
    if (!rows.length) return rows;
    const counts = await tx.getEntries(NAVIGATION_PATH, rows.map(row => countKey(row.id)));
    return rows.map(row => ({...row, hasChildren: Number(counts[countKey(row.id)] ?? 0) > 0}));
}

async function indexParent(tx: ISeqFileTransaction, id: string, summary?: SessionSummary): Promise<void> {
    const location = `session-child-parent/${id}`;
    const previous = await tx.getEntry(NAVIGATION_PATH, location), parent = summary?.parentSessionId ?? null;
    if (previous && previous !== parent) {
        await tx.deleteEntry(NAVIGATION_PATH, childNavigationPrefix(previous) + id);
        if (await tx.increment(NAVIGATION_PATH, countKey(previous), -1) <= 0) await tx.deleteEntry(NAVIGATION_PATH, countKey(previous));
        await tx.deleteEntry(NAVIGATION_PATH, location);
    }
    if (!parent || !summary) return;
    if (previous !== parent) {
        await tx.increment(NAVIGATION_PATH, countKey(parent), 1);
        await tx.setEntry(NAVIGATION_PATH, location, parent);
    }
    await tx.setEntry(NAVIGATION_PATH, childNavigationPrefix(parent) + id, serializeRecentSummary(summary));
}

// Read navigation, relocation fences and child counts from one snapshot, bounded by the page.
export async function readRecentSummaries(tx:ISeqFileReadTransaction,query:SeqKeyQuery,roots:boolean){
    const {keys,values,hasMore}=await recentWindow(tx,query);
    return {rows: await readNavigationKeys(tx, keys, roots, values), hasMore};
}

export async function readNavigationKeys(tx: ISeqFileReadTransaction, keys: string[], roots: boolean, values?: string[]) {
    const ids=keys.map(key=>key.slice(key.lastIndexOf('/')+1));
    const fields=ids.flatMap(id=>roots?['moving/'+id,countKey(id)]:['moving/'+id]);
    const request=values?fields:keys.concat(fields);
    const entries=request.length?await tx.getEntries(NAVIGATION_PATH,request):{};
    const rows=keys.map((key,i)=>{
        const id=ids[i]!,raw=values?.[i]??entries[key];
        if(raw===undefined)throw new FSError('EIO','Missing recent Session summary in snapshot');
        return {raw,id,moving:Object.hasOwn(entries,'moving/'+id),hasChildren:Number(entries[countKey(id)]??0)>0};
    });
    return rows;
}

async function recentWindow(tx:ISeqFileReadTransaction,query:SeqKeyQuery){
    if(tx.keyPages&&tx.ioctl){
        const page=await tx.ioctl(NAVIGATION_PATH,'seq.keys.page.v1',query) as SeqKeyPage;
        return {keys:page.keys,hasMore:!!page.next,values:undefined};
    }
    const keys:string[]=[],values:string[]=[];
    await tx.walkEntries(NAVIGATION_PATH,entry=>{
        keys.push(entry.key);values.push(entry.value);return true;
    },{...query,order:'key',limit:query.limit+1});
    return {keys:keys.slice(0,query.limit),values,hasMore:keys.length>query.limit};
}

export function serializeSessionSummary(session: SessionSummary): string {
    const { id, title, summary, origin, createdAt, updatedAt, lastResponseAt, folder, parentSessionId, createdWithAgentId, archivedAt } = session;
    return JSON.stringify({ id, title, summary, origin, createdAt, updatedAt, lastResponseAt, folder, parentSessionId, createdWithAgentId,
        ...(archivedAt !== undefined ? {archivedAt} : {}) });
}

/** Publish directory rows in the same transaction as the authoritative Session metadata. */
export async function indexSessionSummary(tx: ISeqFileTransaction, session: SessionSummary, before?: SessionSummary | null): Promise<void> {
    if (await tx.getEntry(NAVIGATION_PATH, sessionDeletionKey(session.id))) return;
    if (session.navigationHidden) {
        if (before !== null && !before?.navigationHidden) await removeSessionSummary(tx, session.id);
        return;
    }
    const location = `navigation-location/${session.id}`;
    const previous = before === undefined ? await tx.getEntry(NAVIGATION_PATH, location)
        : before ? navigationPrefix(before.folder ?? null) + before.id : null;
    const key = navigationPrefix(session.folder ?? null) + session.id;
    if (previous && previous !== key) {
        await tx.deleteEntry(NAVIGATION_PATH, previous);
        await clearIfEmpty(tx,previous);
    }
    if (previous !== key || before?.navigationHidden) await markPresent(tx,key);
    await tx.setEntry(NAVIGATION_PATH, key, serializeSessionSummary(session));
    await tx.setEntry(NAVIGATION_PATH, location, key);
    await indexRecent(tx, session, before);
    await indexParent(tx, session.id, session);
    await invalidateDirectory(tx);
    if (await tx.getEntry(NAVIGATION_PATH, NAVIGATION_VERSION) !== NAVIGATION_SCHEMA) {
        const revision = Number(await tx.getEntry(NAVIGATION_PATH, NAVIGATION_REVISION) ?? 0);
        await tx.setEntry(NAVIGATION_PATH, NAVIGATION_REVISION, String(revision + 1));
    }
}

export async function removeSessionSummary(tx: ISeqFileTransaction, id: string): Promise<void> {
    const location = `navigation-location/${id}`;
    const key = await tx.getEntry(NAVIGATION_PATH, location);
    if (key) {
        await tx.deleteEntry(NAVIGATION_PATH,key);
        await clearIfEmpty(tx,key);
    }
    await tx.deleteEntry(NAVIGATION_PATH, location);
    const recentLocation = `recent-location/${id}`;
    const recent: string[] = JSON.parse(await tx.getEntry(NAVIGATION_PATH, recentLocation) ?? '[]');
    for (const key of recent) await tx.deleteEntry(NAVIGATION_PATH, key);
    await tx.deleteEntry(NAVIGATION_PATH, recentLocation);
    await indexParent(tx, id);
    await invalidateDirectory(tx);
    if (await tx.getEntry(NAVIGATION_PATH, NAVIGATION_VERSION) !== NAVIGATION_SCHEMA) {
        const revision = Number(await tx.getEntry(NAVIGATION_PATH, NAVIGATION_REVISION) ?? 0);
        await tx.setEntry(NAVIGATION_PATH, NAVIGATION_REVISION, String(revision + 1));
    }
}

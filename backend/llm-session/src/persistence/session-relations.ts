import {invalidateDirectory,markPresent,clearIfEmpty,deleting} from './navigation-directory';
import { indexSessionSummary, removeSessionSummary, sessionDeletionKey } from './session-navigation-index';
import { FSError, type IFileSystem, type ISeqFileTransaction } from '@nestos/vfs-core';
import type { ConversationManifest, SessionFolder } from './types';
import { resolveSessionStorageRoot } from './session-storage-locations';

export const RELATIONS_PATH = '/var/lib/sessions/folders.seq';
const REVISION = 'relations-revision';
const metadataPath = async (tx: ISeqFileTransaction, id: string) => `${await resolveSessionStorageRoot(tx, id)}/session.seq`;
interface SessionDeletion { id: string; parentSessionId: string | null; children: string[]; operationId?: string; failureCode?: string; folder?: string | null }
interface RequestedDeletion {id: string; operationId: string; phase: 'requested'; failureCode?: string; folder?: string | null}
type DeletionIntent = SessionDeletion | RequestedDeletion;
export type DeletionRequest = {id: string; operationId: string};
export type DeletionAdmission = DeletionRequest | {id: string; error: unknown; stage: 'write-guard' | 'session-metadata' | 'authorize'};

function decodeDeletion(raw: string | null): DeletionIntent | undefined {
    return raw ? JSON.parse(raw) : undefined;
}

function requested(intent: DeletionIntent | undefined): intent is RequestedDeletion {
    return !!intent && 'phase' in intent && intent.phase === 'requested';
}

export async function touchSessionRelations(tx: ISeqFileTransaction): Promise<void> {
    const revision = Number(await tx.getEntry(RELATIONS_PATH, REVISION) ?? 0);
    await tx.setEntry(RELATIONS_PATH, REVISION, String(revision + 1));
}
export async function assertSessionAvailable(tx: ISeqFileTransaction, id: string): Promise<void> {
    if (await tx.getEntry(RELATIONS_PATH, sessionDeletionKey(id))) throw new FSError('EBUSY', 'Session deletion is pending');
}
export async function readSessionMetadata(tx: ISeqFileTransaction, id: string): Promise<ConversationManifest> {
    const raw = await tx.getEntry(await metadataPath(tx, id), 'session');
    if (!raw) throw new FSError('ENOENT', 'Session not found');
    return JSON.parse(raw);
}

/** Serialize structural edits against a durable revision, including newly created Sessions. */
export class SessionRelations {
    constructor(private readonly fs: IFileSystem, private readonly list: () => Promise<ConversationManifest[]>,
        private readonly ensureWritable?: (ids: string[], purpose?: 'deletion') => Promise<void>) {}
    private async mutate<T>(run: (tx: ISeqFileTransaction, sessions: ConversationManifest[]) => Promise<T>,
        affected: (sessions: ConversationManifest[]) => string[], purpose?: 'deletion'): Promise<T> {
        for (let attempt = 0; attempt < 8; attempt++) {
            const revision = await this.fs.meta.seq!.getEntry(RELATIONS_PATH, REVISION);
            const sessions = await this.list();
            await this.ensureWritable?.([...new Set(affected(sessions))], purpose);
            const result = await this.fs.meta.seq!.transaction!(async tx => {
                if (await tx.getEntry(RELATIONS_PATH, REVISION) !== revision) return { retry: true } as const;
                const current = await Promise.all(sessions.map(item => readSessionMetadata(tx, item.id)));
                const value = await run(tx, current);
                await touchSessionRelations(tx);
                return { retry: false, value } as const;
            });
            if (!result.retry) return result.value;
        }
        throw new FSError('EBUSY', 'Session hierarchy changed; retry the operation');
    }
    async move(id: string, parent: string | null | undefined, folder?: string | null): Promise<void> {
        await this.mutate(async (tx, sessions) => {
            const source = required(sessions, id);
            const parentId = parent === undefined ? folder !== undefined && folder !== source.folder ? null : source.parentSessionId ?? null : parent;
            const destination = parentId ? required(sessions, parentId) : undefined;
            const subtree = descendants(sessions, id);
            if (parentId && subtree.has(parentId)) throw new FSError('EINVAL', 'Cannot move a Session into itself or its descendants');
            for (const member of subtree) await assertSessionAvailable(tx, member);
            if (parentId) await assertSessionAvailable(tx, parentId);
            const targetFolder = folder === undefined ? destination?.folder ?? source.folder ?? null : folder;
            if (destination && (destination.folder ?? null) !== targetFolder) throw new FSError('EINVAL', 'Child Sessions must share their parent folder');
            const folders: SessionFolder[] = JSON.parse(await tx.getEntry(RELATIONS_PATH, 'folders') ?? '[]');
            if (targetFolder && !folders.some(item => item.path === targetFolder)) throw new FSError('ENOENT', 'Session folder not found');
            if (folder === undefined && projectOf(folders, source.folder) && projectOf(folders, source.folder) !== projectOf(folders, targetFolder)) throw new FSError('EACCES', 'Cannot move Sessions between projects');
            for (const item of sessions.filter(item => subtree.has(item.id))) {
                await this.patch(tx, item.id, { folder: targetFolder, ...(item.id === id ? { parentSessionId: parentId } : {}) });
            }
        }, sessions => [...descendants(sessions, id), ...(parent ? [parent] : [])]);
    }
    async requestDeletion(id: string, operationId: string, authorize?: (folder: string | null | undefined) => void): Promise<string> {
        const row = (await this.requestDeletions([{id, operationId}], authorize))[0]!;
        if ('error' in row) throw row.error;
        return row.operationId;
    }
    async requestDeletions(items: readonly DeletionRequest[], authorize?: (folder: string | null | undefined) => void): Promise<DeletionAdmission[]> {
        return this.fs.meta.seq!.transaction!(async tx => {
            const rows: DeletionAdmission[] = [];
            let changed = false;
            for (const item of items) {
                const result = await this.stageDeletion(tx, item, authorize);
                rows.push(result.row);
                changed ||= result.changed;
            }
            if (changed) await touchSessionRelations(tx);
            return rows;
        });
    }
    private async stageDeletion(tx: ISeqFileTransaction, {id, operationId}: DeletionRequest,
        authorize?: (folder: string | null | undefined) => void): Promise<{row: DeletionAdmission; changed: boolean}> {
        const key = sessionDeletionKey(id), existing = decodeDeletion(await tx.getEntry(RELATIONS_PATH, key));
        let stage: 'session-metadata' | 'authorize' = 'session-metadata';
        let folder = existing?.folder;
        try {
            if (!existing?.operationId || authorize) {
                if (folder === undefined) folder = (await readSessionMetadata(tx, id)).folder ?? null;
                stage = 'authorize';
                authorize?.(folder);
            }
        } catch (error) {
            if (!(error instanceof FSError) || !['ENOENT', 'EACCES'].includes(error.code)) throw error;
            return {row: {id, error, stage}, changed: false};
        }
        if (existing?.operationId) {
            if (existing.failureCode) await tx.setEntry(RELATIONS_PATH, key, JSON.stringify({...existing, failureCode: undefined}));
            return {row: {id, operationId: existing.operationId}, changed: false};
        }
        const intent: DeletionIntent = existing ? {...existing, operationId, folder} : {id, operationId, folder, phase: 'requested'};
        await invalidateDirectory(tx);
        await markPresent(tx,deleting);
        await tx.setEntry(RELATIONS_PATH, key, JSON.stringify(intent));
        await removeSessionSummary(tx, id);
        return {row: {id, operationId}, changed: true};
    }
    async recordDeletionFailure(id: string, operationId: string, failureCode: string): Promise<boolean> {
        return this.fs.meta.seq!.transaction!(async tx => {
            const key = sessionDeletionKey(id), intent = decodeDeletion(await tx.getEntry(RELATIONS_PATH, key));
            if (intent?.operationId !== operationId) return false;
            await tx.setEntry(RELATIONS_PATH, key, JSON.stringify({...intent, failureCode}));
            return true;
        });
    }
    async prepareDeletion(id: string): Promise<boolean> {
        const key = sessionDeletionKey(id), existing = decodeDeletion(await this.fs.meta.seq!.getEntry(RELATIONS_PATH, key));
        if (existing && !requested(existing)) return false;
        return this.mutate(async (tx, sessions) => {
            const current = decodeDeletion(await tx.getEntry(RELATIONS_PATH, key));
            if (current && !requested(current)) return false;
            const session = required(sessions, id);
            const parent = session.parentSessionId ?? null;
            const children = sessions.filter(item => item.parentSessionId === id);
            await this.assertDeletionRelations(tx, parent, children);
            const intent: SessionDeletion = { id, parentSessionId: parent, children: children.map(item => item.id), operationId: current?.operationId, folder: session.folder ?? null };
            await invalidateDirectory(tx);
            await markPresent(tx,deleting);
            await tx.setEntry(RELATIONS_PATH, key, JSON.stringify(intent));
            for (const child of children) await this.patch(tx, child.id, { parentSessionId: parent });
            return !current?.operationId || children.length > 0;
        }, sessions => [id, ...sessions.filter(item => item.parentSessionId === id).map(item => item.id)], 'deletion');
    }
    private async assertDeletionRelations(tx: ISeqFileTransaction, parent: string | null, children: readonly ConversationManifest[]): Promise<void> {
        const related = [...(parent ? [parent] : []), ...children.map(child => child.id)];
        const rows = await tx.getEntries(RELATIONS_PATH, related.map(sessionDeletionKey));
        for (const row of Object.values(rows)) {
            const intent = decodeDeletion(row);
            if (intent && !requested(intent)) throw new FSError('EBUSY', 'A related Session deletion is in progress');
        }
    }
    async pending(): Promise<DeletionIntent[]> {
        if (!await this.fs.driver.exists(RELATIONS_PATH)) return [];
        const result: DeletionIntent[] = [];
        await this.fs.meta.seq!.walkEntries(RELATIONS_PATH, entry => { result.push(JSON.parse(entry.value)); return true; }, { keyPrefix: 'deleting/' });
        return result;
    }
    async finishDeletion(id: string, finalize?: (tx: ISeqFileTransaction, id: string) => Promise<void>): Promise<boolean> {
        return this.fs.meta.seq!.transaction!(async tx => {
            const accepted = !!decodeDeletion(await tx.getEntry(RELATIONS_PATH, sessionDeletionKey(id)))?.operationId;
            await finalize?.(tx, id);
            await tx.deleteEntry(RELATIONS_PATH, sessionDeletionKey(id));
            await invalidateDirectory(tx);
            await clearIfEmpty(tx,deleting);
            await removeSessionSummary(tx, id);
            await touchSessionRelations(tx);
            return accepted;
        });
    }
    private async patch(tx: ISeqFileTransaction, id: string, patch: Partial<ConversationManifest>): Promise<void> {
        const raw = await tx.getEntry(await metadataPath(tx, id), 'session');
        if (!raw) throw new FSError('ENOENT', 'Session not found');
        const current = JSON.parse(raw);
        const next = { ...current, ...patch, updatedAt: Date.now(), revision: current.revision + 1 };
        await tx.setEntry(await metadataPath(tx, id), 'session', JSON.stringify(next));
        await indexSessionSummary(tx, next, current);
    }
}

function required(sessions: ConversationManifest[], id: string): ConversationManifest {
    const session = sessions.find(item => item.id === id);
    if (!session) throw new FSError('ENOENT', 'Session not found');
    return session;
}
export function descendants(sessions: ConversationManifest[], id: string): Set<string> {
    const children = new Map<string, string[]>();
    for (const item of sessions) if (item.parentSessionId) children.set(item.parentSessionId, [...children.get(item.parentSessionId) ?? [], item.id]);
    const result = new Set<string>(), queue = [id];
    for (let i = 0; i < queue.length; i++) {
        const current = queue[i]!;
        if (result.has(current)) continue;
        result.add(current); queue.push(...children.get(current) ?? []);
    }
    return result;
}
function projectOf(folders: SessionFolder[], path?: string | null): string | null {
    return folders.filter(item => item.project && path && (path === item.path || path.startsWith(item.path + '/')))
        .sort((a, b) => b.path.length - a.path.length)[0]?.project?.id ?? null;
}

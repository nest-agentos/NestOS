import {directoryVersion,NavigationDirectory,preparePresence,deleting} from './navigation-directory';
import {prepareRootWindow, readRootWindow} from './session-root-window';
import {readBranchHistory} from './branch-history-reader';
import {seqKeys} from '@nestos/vfs-core/seq';
import { attachChildFlags, childNavigationPrefix, resetFamilyNavigation, serializeSessionSummary, indexSessionSummary, navigationPrefix, NAVIGATION_VERSION, NAVIGATION_REVISION, NAVIGATION_SCHEMA, readRecentSummaries, recentNavigationPrefix, recentNavigationKey, sessionDeletionKey } from './session-navigation-index';
import { sessionSettings, mergeSessionSettings } from './session-settings';
import { SessionRelations, assertSessionAvailable, readSessionMetadata, touchSessionRelations, type DeletionRequest, type DeletionAdmission } from './session-relations';
import { ulid } from './ulid';
import { createFileSystemView, FSError, type IFileSystem, type ISeqFileReadTransaction, type ISeqFileTransaction } from '@nestos/vfs-core';
import { DEFAULT_SESSION_SETTINGS, type ChatSessionSettings, type ConversationManifest, type SessionSummary, type ConversationUIState, type ISessionRepository, type SessionFolder, type SessionOrigin, type SessionLoadState, type SessionView, type SessionRepositoryChange } from './types';
import { sessionStorageRoot } from './session-storage-layout';
import { resolveSessionStorageRoot, recoverSessionDataMoves, moveSessionDataDirectory } from './session-storage-locations';
import { reserveSessionStorage, assertSessionStorageLocation, validateProjectSessionStorage } from './session-storage-identity';
import { SessionStorageTrace } from './session-storage-trace';
import type { SessionLogger } from '../utils/host-ports';
import { collectIndexedHistory, historyReader, readRoundDocument, type SessionHistoryChain } from './history-chain';
import type { PersistedRound } from './round-types';

const FOLDERS_PATH = '/var/lib/sessions/folders.seq';
const FOLDERS_KEY = 'folders';

interface SessionPaths { root: string; session: string; history: string }
interface SessionInitialization {
    id: string; title: string; origin: SessionOrigin; folder: string | null; parentSessionId: string | null; now: number; createOnly: boolean;
    initialState?: ConversationUIState; createdWithAgentId?: string; initialContext?: import('../contracts/content-transfer').ContentTransfer; initialTitlePending?: boolean;
}

/** Session identity, history and attachments. No document path is a Session identity. */
export class SessionRepository implements ISessionRepository {
    private readonly listeners = new Set<(change?: SessionRepositoryChange) => void>();
    private closed = false;
    private readonly sessionInitializations = new Map<string, Promise<string>>();
    private readonly pendingViews = new Map<string, {join(): Promise<SessionView>; seal(): void}>();
    private folderDeletionGuard?: (path: string) => Promise<void>;
    setFolderDeletionGuard(guard: (path: string) => Promise<void>): void {this.folderDeletionGuard = guard;}
    async assertFolderDeletable(path: string): Promise<void> {await this.folderDeletionGuard?.(normalizeFolderPath(path) ?? path);}
    private structuralWriteGuard?: (ids: string[], purpose?: 'deletion') => Promise<void>;
    private finalizeDeletion?: (tx: ISeqFileTransaction, id: string) => Promise<void>;
    setDeletionFinalizer(finalize: (tx: ISeqFileTransaction, id: string) => Promise<void>): void {this.finalizeDeletion = finalize;}
    async assertStructuralWritable(ids: string[], purpose?: 'deletion'): Promise<void> { await this.structuralWriteGuard?.(ids, purpose); }
    setStructuralWriteGuard(guard: (ids: string[], purpose?: 'deletion') => Promise<void>): void { this.structuralWriteGuard = guard; }
    private get relations() { return new SessionRelations(this.fs, () => this.list(), this.structuralWriteGuard); }
    constructor(private readonly fs: IFileSystem,
        private readonly initializeNewSession?: (sessionId: string) => Promise<void>, private readonly logger?: SessionLogger,
        private readonly initialTitle?: (session: ConversationManifest, round: PersistedRound) => string | undefined,
        private readonly hideNavigation?: (session: Pick<SessionSummary, 'id' | 'parentSessionId'>) => boolean) {}
    setStorageDirectoryResolver(resolver: (folder: string | null) => Promise<string | undefined>): void { this.storageDirectory = resolver; }
    private storageDirectory?: (folder: string | null) => Promise<string | undefined>;
    private initialization?: Promise<void>;
    init(): Promise<void> {
        if (this.closed) return Promise.reject(new FSError('EACCES', 'Session repository is closed'));
        return this.initialization ??= this.initialize();
    }
    private async initialize(): Promise<void> {
        if (!this.fs.meta.seq?.transaction) throw new Error('Session storage requires record transactions');
        await recoverSessionDataMoves(this.fs, this.logger);
        await this.ensureFolderRecord();
        const navigationVersion = await this.fs.meta.seq!.getEntry(FOLDERS_PATH, NAVIGATION_VERSION);
        await this.ensureNavigationIndex(navigationVersion);
        await preparePresence(this.fs);
        this.rootIndex = await prepareRootWindow(this.fs);
    }
    async dispose(): Promise<void> {
        this.closed = true;
        clearTimeout(this.deletionNotification);
        await this.initialization?.catch(() => {});
        this.listeners.clear();
    }
    subscribe(listener: (change?: SessionRepositoryChange) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    private notify(change: SessionRepositoryChange = {kind: 'session'}): void {
        const start = performance.now();
        for (const listener of [...this.listeners]) {
            if (!this.listeners.has(listener)) continue;
            try { listener(change); }
            catch {
                try {
                    this.logger?.warn('session.storage', {operation: 'session.notify', operationId: ulid(),
                        stage: change.kind, outcome: 'failure', code: 'SESSION_OBSERVER_FAILED',
                        sessionId: change.sessionId, durationMs: Math.round(performance.now() - start)});
                } catch { /* A diagnostic cannot invalidate a committed write. */ }
            }
        }
    }
    private root(id: string) { if (this.closed) throw new FSError('EACCES', 'Session repository is closed'); return resolveSessionStorageRoot(this.fs.meta.seq!, id); }
    private name(name: string): string {
        if (!name || name.includes('/') || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') throw new FSError('EINVAL', 'Invalid Session data name');
        return name;
    }
    private async paths(id: string, reader: Pick<ISeqFileTransaction, 'getEntry'> = this.fs.meta.seq!): Promise<SessionPaths> { const root = await resolveSessionStorageRoot(reader, id); return { root, session: `${root}/session.seq`, history: `${root}/history.seq` }; }
    async createSession(title: string, folder: string | null = null, parentSessionId: string | null = null, initialState?: ConversationUIState, creation?: import('./types').SessionCreation): Promise<string> {
        return this.initializeSession(`node-${ulid()}`, title, 'tauri', folder, parentSessionId, true, structuredClone(initialState), creation?.agentId, structuredClone(creation?.initialContext));
    }
    async createSessionWithId(id: string, title: string, origin: SessionOrigin, folder: string, options?: {initialTitlePending?: boolean}): Promise<string> {
        return this.initializeSession(id, title, origin, folder, null, true, undefined, undefined, undefined, options?.initialTitlePending);
    }
    async indexProjectSessions(directory: string): Promise<void> {
        await new SessionStorageTrace('session.storage.index', { directory }, this.logger)
            .run(trace => this.indexProjectDirectory(directory, trace));
    }
    private async indexProjectDirectory(directory: string, trace: SessionStorageTrace): Promise<void> {
        if (!await this.fs.driver.exists(directory)) return;
        const children = await trace.step('scan-directory', () => this.fs.driver.getChildren(directory));
        await this.ensureFolderRecord();
        const directories = children.filter(child => child.type === 'directory');
        await trace.step('index-transaction', () => this.fs.meta.seq!.transaction!(async tx => {
            const rows = await tx.getEntriesMany(directories.map(child => ({ fileIdOrPath: `${child.path}/session.seq`, key: 'session' })));
            const sessions = rows.map(raw => raw ? JSON.parse(raw) as SessionSummary : null);
            const keys = directories.flatMap((child, index) => {
                const session = sessions[index];
                return [`storage/${child.name}`, `moving/${child.name}`, ...(session ? [navigationPrefix(session.folder ?? null) + session.id, `navigation-location/${session.id}`] : [])];
            });
            const stored = await tx.getEntries(FOLDERS_PATH, keys);
            await trace.step('validate-identities', () => validateProjectSessionStorage(tx, directories, sessions, stored));
            for (const [index, child] of directories.entries()) {
                const raw = rows[index]; if (!raw) continue;
                const previous = stored[`storage/${child.name}`];
                if (!previous) await tx.setEntry(FOLDERS_PATH, `storage/${child.name}`, child.path);
                const session = sessions[index]!;
                const key = navigationPrefix(session.folder ?? null) + session.id;
                if (session.navigationHidden && !stored[key] && !stored[`navigation-location/${session.id}`]) continue;
                if (stored[key] !== serializeSessionSummary(session) || stored[`navigation-location/${session.id}`] !== key)
                    await indexSessionSummary(tx, session);
            }
        }));
    }
    async validateProjectSessions(directory: string): Promise<void> {
        await new SessionStorageTrace('session.storage.validate', { directory }, this.logger)
            .run(trace => trace.step('scan-and-validate', () => this.validateProjectDirectory(directory)));
    }
    private async validateProjectDirectory(directory: string): Promise<void> {
        if (!await this.fs.driver.exists(directory)) return;
        const children = (await this.fs.driver.getChildren(directory)).filter(child => child.type === 'directory');
        await this.readSession(async tx => {
            const rows = await tx.getEntriesMany(children.map(child => ({ fileIdOrPath: `${child.path}/session.seq`, key: 'session' })));
            await validateProjectSessionStorage(tx, children, rows.map(raw => raw ? JSON.parse(raw) : null));
        });
    }
    private async prepareStorage(id: string, folder: string | null, createOnly: boolean): Promise<void> {
        await this.ensureFolderRecord();
        const directory = await this.storageDirectory?.(folder);
        await reserveSessionStorage(this.fs, id, directory ? `${directory}/${id}` : sessionStorageRoot(id), createOnly);
    }
    async relocateProjectStorage(id: string): Promise<void> {
        if (!this.storageDirectory) return;
        const session = await this.getManifest(id), directory = await this.storageDirectory(session.folder ?? null);
        if (!directory) return;
        const from = await this.root(id), to = `${directory}/${id}`;
        if (from !== to) await moveSessionDataDirectory(this.fs, from, to, this.logger);
    }
    /** Idempotently create a Session with a host-supplied durable identity. */
    async ensureSession(id: string, title: string, origin: SessionOrigin = 'tauri', folder: string | null = null, parentSessionId: string | null = null,
        creation?: import('./types').SessionCreation): Promise<string> {
        return this.initializeSession(id, title, origin, folder, parentSessionId, false, undefined, creation?.agentId, structuredClone(creation?.initialContext));
    }
    private initializeSession(...args: Parameters<SessionRepository['initializeSessionData']>): Promise<string> {
        const id = args[0], previous = this.sessionInitializations.get(id);
        const operation = (previous ?? Promise.resolve()).catch(() => undefined).then(() => this.initializeSessionData(...args));
        this.sessionInitializations.set(id, operation);
        void operation.finally(() => {
            if (this.sessionInitializations.get(id) === operation) this.sessionInitializations.delete(id);
        }).catch(() => {});
        return operation;
    }

    private async initializeSessionData(id: string, title: string, origin: SessionOrigin, folder: string | null,
        parentSessionId: string | null, createOnly: boolean, initialState?: ConversationUIState, createdWithAgentId?: string, initialContext?: import('../contracts/content-transfer').ContentTransfer, initialTitlePending?: boolean): Promise<string> {
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new FSError('EINVAL', 'Invalid Session identity');
        await this.structuralWriteGuard?.([id, ...(parentSessionId ? [parentSessionId] : [])]);
        await this.prepareStorage(id, folder, createOnly);
        const p = await this.paths(id);
        const normalizedFolder = normalizeFolderPath(folder);
        const now = Date.now();
        const existed = await this.fs.driver.exists(p.session);
        let repaired = await this.ensureSessionFiles(p);
        await this.ensureFolderRecord();
        try {
            if (await this.fs.meta.seq!.transaction!(tx => this.initializeSessionTx(tx, p, { id, title, origin, folder: normalizedFolder, parentSessionId, now, createOnly, initialState, createdWithAgentId, initialContext, initialTitlePending }))) {
                repaired = true;
            }
            if (!existed) await this.initializeNewSession?.(id);
        } catch (error) {
            // Preserve committed identities and concurrent creators; incomplete files can be recovered.
            if (!existed && !await this.fs.meta.seq!.getEntry(p.session, 'session'))
                await this.fs.driver.delete([p.root], { recursive: true }).catch(() => undefined);
            throw error;
        }
        if (repaired) this.notify();
        return id;
    }
    /** Create missing seq files; a fresh file must start empty (records outlive files). */
    private async ensureSessionFiles(p: SessionPaths): Promise<boolean> {
        let repaired = false;
        for (const [path, name] of [[p.session, 'session.seq'], [p.history, 'history.seq']] as const) {
            if (await this.fs.driver.exists(path)) continue;
            await this.fs.driver.createFile({ name, parentPath: p.root, type: 'seqfile', recursive: true });
            await this.clearEntries([path]);
            repaired = true;
        }
        if (!await this.fs.driver.exists(`${p.root}/attachments`)) {
            await this.fs.driver.createDirectory({ name: 'attachments', parentPath: p.root });
            repaired = true;
        }
        return repaired;
    }
    /** Returns whether anything had to be repaired (session, settings or history). */
    private async initializeSessionTx(tx: ISeqFileTransaction, p: SessionPaths, init: SessionInitialization): Promise<boolean> {
        await assertSessionAvailable(tx, init.id);
        await assertSessionStorageLocation(tx, init.id, p.root);
        let repaired = false;
        const rawSession = await tx.getEntry(p.session, 'session');
        if (rawSession) {
            if (init.createOnly) throw new FSError('EEXIST', `Session identity already exists: ${init.id}`, 'create', p.root);
            const session = JSON.parse(rawSession);
            if (session.storageVersion !== 1 || session.id !== init.id) throw new Error('Session storage version incompatible');
        } else {
            await this.writeNewSession(tx, p, init);
            repaired = true;
        }
        if (!await tx.getEntry(p.session, 'settings')) {
            await tx.setEntry(p.session, 'settings', JSON.stringify(DEFAULT_SESSION_SETTINGS));
            repaired = true;
        }
        const rawHistory = await tx.getEntry(p.history, 'index');
        if (rawHistory) {
            const history = JSON.parse(rawHistory);
            if (history?.schemaVersion !== 3) throw new Error('Session history version incompatible');
        } else {
            await tx.setEntry(p.history, 'index', JSON.stringify({ schemaVersion: 3, rootRoundId: null, branches: { main: null }, branchMeta: {}, currentBranch: 'main', currentHead: null, children: {} }));
            repaired = true;
        }
        return repaired;
    }
    private async writeNewSession(tx: ISeqFileTransaction, p: SessionPaths, init: SessionInitialization): Promise<void> {
        const {id, title, origin, parentSessionId, now, initialTitlePending, createdWithAgentId, initialState, initialContext} = init;
        let folder = init.folder, navigationHidden = this.hideNavigation?.(init) === true;
        if (parentSessionId) {
            await assertSessionAvailable(tx, parentSessionId);
            const parent = await readSessionMetadata(tx, parentSessionId);
            folder = parent.folder ?? null;
            navigationHidden ||= parent.navigationHidden === true;
        }
        if (folder && !(await this.readFolderEntries(tx)).some(item => item.path === folder)) {
            throw new FSError('ENOENT', 'Session folder not found');
        }
        const record = {storageVersion: 1, id, title, origin, folder, parentSessionId, createdAt: now, updatedAt: now, revision: 0,
            ...(navigationHidden ? {navigationHidden: true as const} : {}), ...(initialTitlePending !== undefined ? {initialTitlePending} : {}),
            ...(createdWithAgentId ? {createdWithAgentId} : {}), ...(initialState ? {uiState: initialState} : {}), ...(initialContext ? {initialContext} : {})};
        await tx.setEntry(p.session, 'session', JSON.stringify(record));
        await indexSessionSummary(tx, record, null);
        await touchSessionRelations(tx);
    }
    /** Keep pure reads off the writer reservation while preserving a single storage snapshot. */
    private readSession<T>(read: (tx: ISeqFileReadTransaction) => Promise<T>): Promise<T> {
        const seq = this.fs.meta.seq!;
        return seq.readTransaction ? seq.readTransaction(read, FOLDERS_PATH) : seq.transaction!(read);
    }
    async getManifest(id: string): Promise<ConversationManifest> {
        return this.readSession(async tx => this.readManifestTx(tx, await this.paths(id, tx), id));
    }
    async getLoadState(id: string): Promise<SessionLoadState> {
        return this.readSession(async tx => {
            const p = await this.paths(id, tx);
            const rows = await tx.getEntries(p.session, ['session', 'settings']);
            const manifest = await this.readManifestTx(tx, p, id, rows.session ?? null);
            return { manifest, settings: sessionSettings(rows.settings, manifest) };
        });
    }
    /** Admit simultaneous readers only until the transaction starts or the current turn yields. */
    async loadView(id: string): Promise<SessionView> {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        const pending = this.pendingViews.get(id);
        if (pending) return pending.join();
        let accepting = true, shared = false;
        const seal = () => {
            if (accepting) this.pendingViews.delete(id);
            accepting = false;
        };
        const snapshot = this.readSession(tx => {
            seal();
            return this.readView(tx, id, shared);
        });
        if (accepting) {
            this.pendingViews.set(id, {seal, join: async () => { shared = true; return (await snapshot)(); }});
            queueMicrotask(seal);
        }
        return (await snapshot)();
    }
    private async readView(tx: ISeqFileReadTransaction, id: string, shared: boolean): Promise<() => SessionView> {
        const p = await this.paths(id, tx);
        const [raw, preferences, index] = await tx.getEntriesMany([
            {fileIdOrPath: p.session, key: 'session'}, {fileIdOrPath: p.session, key: 'settings'},
            {fileIdOrPath: p.history, key: 'index'},
        ]);
        const state = () => {
            const manifest = this.decodeManifest(id, raw, index);
            return {manifest, settings: sessionSettings(preferences, manifest)};
        };
        const initial = state(), selected: string[] | undefined = shared ? [] : undefined;
        const chain = await this.readIndexedHistoryChain(tx, p, initial.manifest, selected);
        const copy = selected && historyReader(chain, selected);
        let first = true;
        return () => {
            if (!first) return {...state(), chain: copy!()};
            first = false;
            return {...initial, chain};
        };
    }
    /** A read queued after a write must not join a snapshot queued before the write. */
    private writeSession<T>(id: string, update: (tx: ISeqFileTransaction) => Promise<T>): Promise<T> {
        this.pendingViews.get(id)?.seal();
        return this.fs.meta.seq!.transaction!(update);
    }
    /** Resolve a frozen execution branch against the same snapshot as all of its round documents. */
    async [readBranchHistory](id: string, branch: string, head: string | null, revision: number): Promise<SessionHistoryChain | undefined> {
        return this.readSession(async tx => {
            const p = await this.paths(id, tx);
            const manifest = await this.readManifestTx(tx, p, id);
            if (!Number.isSafeInteger(revision) || revision !== manifest.revision
                || !Object.hasOwn(manifest.branches, branch) || manifest.branches[branch] !== head) return undefined;
            return this.readIndexedHistoryChain(tx, p, {...manifest, currentBranch: branch, currentHead: head});
        });
    }
    async readHistoryChain(id: string): Promise<SessionHistoryChain> {
        return this.readSession(async tx => {
            const p = await this.paths(id, tx);
            const manifest = await this.readManifestTx(tx, p, id);
            return this.readIndexedHistoryChain(tx, p, manifest);
        });
    }
    private readIndexedHistoryChain(tx: ISeqFileReadTransaction, p: SessionPaths, manifest: ConversationManifest, selected?: string[]) {
        return collectIndexedHistory(manifest, async (ids, indexed) => {
            const keys = ids.map(id => `document/${this.name(`round-${id}.json`)}`);
            // Unindexed chains disclose only one parent at a time. Avoid building a batch for one key.
            if (!indexed) return [await tx.getEntry(p.history, keys[0]) ?? undefined];
            const rows = await tx.getEntries(p.history, keys);
            return keys.map(key => rows[key]);
        }, selected);
    }
    private async readManifestTx(tx: ISeqFileReadTransaction, p: SessionPaths, id: string,
        sessionValue?: string | null): Promise<ConversationManifest> {
        const raw = sessionValue === undefined ? await tx.getEntry(p.session, 'session') : sessionValue;
        return this.decodeManifest(id, raw, raw && await tx.getEntry(p.history, 'index'));
    }
    private decodeManifest(id: string, raw?: string | null, rawHistory?: string | null): ConversationManifest {
        if (!raw) throw new FSError('ENOENT', `Session not found: ${id}`);
        const session = JSON.parse(raw);
        if (session.storageVersion !== 1 || session.id !== id) throw new Error('Session storage version incompatible');
        if (!rawHistory) throw new FSError('ENOENT', `Session history not found: ${id}`);
        const history = JSON.parse(rawHistory);
        if (history?.schemaVersion !== 3) throw new Error('Session history version incompatible');
        return { ...session, ...history };
    }
    async pendingStorageSessionIds(): Promise<Set<string>> {
        const ids = new Set<string>();
        if (await this.fs.driver.exists(FOLDERS_PATH))
            for await (const key of seqKeys(this.fs.meta.seq!, FOLDERS_PATH, 'moving/')) ids.add(key.slice(7));
        return ids;
    }
    private async ensureNavigationIndex(version: string | null): Promise<void> {
        if (version === NAVIGATION_SCHEMA) return;
        const started = performance.now(), fields = {operation: 'session.navigation-rebuild', operationId: ulid(), stage: 'rebuild', version: NAVIGATION_SCHEMA};
        try {
            const count = await this.rebuildNavigationIndex();
            this.logger?.info('session.navigation', {...fields, result: 'success', count, durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            this.logger?.error('session.navigation', {...fields, result: 'failure', code: error instanceof FSError ? error.code : 'SESSION_INDEX_REBUILD_FAILED',
                durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }
    private async rebuildNavigationIndex(): Promise<number> {
        for (let attempt = 0; attempt < 3; attempt++) {
            const revision = await this.fs.meta.seq!.getEntry(FOLDERS_PATH, NAVIGATION_REVISION);
            const summaries = await this.scanSummaries({includeHidden: true, includeMoving: true});
            const indexed = await this.fs.meta.seq!.transaction!(async tx => {
                if (await tx.getEntry(FOLDERS_PATH, NAVIGATION_REVISION) !== revision) return false;
                await resetFamilyNavigation(tx);
                for (const summary of summaries) await this.rebuildNavigationRow(tx, summary);
                await tx.setEntry(FOLDERS_PATH, NAVIGATION_VERSION, NAVIGATION_SCHEMA);
                return true;
            });
            if (indexed) return summaries.length;
        }
        throw new FSError('EBUSY', 'Session navigation changed during indexing');
    }
    private async rebuildNavigationRow(tx: ISeqFileTransaction, summary: SessionSummary): Promise<void> {
        if (!summary.navigationHidden && this.hideNavigation?.(summary)) {
            const {session} = await this.paths(summary.id, tx);
            const raw = await tx.getEntry(session, 'session');
            if (!raw) return;
            const stored = JSON.parse(raw);
            summary = {...summary, navigationHidden: true};
            await tx.setEntry(session, 'session', JSON.stringify({...stored, navigationHidden: true, revision: stored.revision + 1}));
        }
        await indexSessionSummary(tx, summary);
    }
    async listSummariesInFolder(folder: string | null): Promise<SessionSummary[]> {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        return this.readDirectory(normalizeFolderPath(folder));
    }
    async warmNavigationFolder(folder:string) {
        if (!this.closed && this.directory) await this.readDirectory(normalizeFolderPath(folder),true);
    }
    private async readDirectory(normalized:string|null,warming=false):Promise<SessionSummary[]> {
        const snapshot=await this.directory?.current();
        if (snapshot?.present && !snapshot.present.has(navigationPrefix(normalized))) return [];
        const seq = this.fs.meta.seq!;
        const id=navigationPrefix(normalized);
        const hit=snapshot && this.directory?.lookup(id,snapshot.version);
        if (hit) return hit;
        const read = async (tx:ISeqFileReadTransaction) => {
            const rows:SessionSummary[] = [];
            const keyPrefix=navigationPrefix(normalized);
            await tx.walkEntries(FOLDERS_PATH, entry=>{
                const row=decodeNavigationSummary(entry.value);
                if ((row.folder??null)!==normalized || entry.key!==keyPrefix+row.id)
                    throw new FSError('EIO','Invalid navigation identity');
                rows.push(row);
                return true;
            },{keyPrefix,...(warming && {limit:129})});
            if (warming && rows.length>128) return [];
            const keys=rows.flatMap(row=>['moving/'+row.id,sessionDeletionKey(row.id)]);
            const flags=await tx.getEntries(FOLDERS_PATH,[NAVIGATION_VERSION,directoryVersion,...keys]);
            if (flags[NAVIGATION_VERSION]!==NAVIGATION_SCHEMA) return;
            const visible=rows.filter(row=>!Object.hasOwn(flags,'moving/'+row.id) && !Object.hasOwn(flags,sessionDeletionKey(row.id)));
            visible.sort((a,b)=>b.updatedAt-a.updatedAt);
            if (snapshot) this.directory?.remember(id,flags[directoryVersion]??'',visible);
            return visible;
        };
        const rows=await (seq.readTransaction?seq.readTransaction(read,FOLDERS_PATH):seq.transaction!(read));
        if (!rows) return warming ? [] : (await this.listSummaries()).filter(session=>(session.folder??null)===normalized);
        return rows;
    }
    async listChildSummaries(parentSessionId: string): Promise<SessionSummary[]> {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        const seq = this.fs.meta.seq!;
        const read = async (tx: ISeqFileReadTransaction) => {
            const rows: SessionSummary[] = [];
            await tx.walkEntries(FOLDERS_PATH, entry => {rows.push(decodeNavigationSummary(entry.value)); return true;},
                {keyPrefix: childNavigationPrefix(parentSessionId)});
            return attachChildFlags(tx, rows);
        };
        const [moving, rows] = await Promise.all([this.pendingStorageSessionIds(),
            seq.readTransaction ? seq.readTransaction(read, FOLDERS_PATH) : seq.transaction!(read)]);
        return rows.filter(row => !moving.has(row.id)).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    }
    private directory?:NavigationDirectory;
    setNavigationContext(context:ConstructorParameters<typeof NavigationDirectory>[1]) {
        this.directory=new NavigationDirectory(this.fs,context);
    }
    withNavigationSnapshot<T>(read:()=>Promise<T>) {
        return this.directory?.run(read)??read();
    }
    private rootIndex = false;
    async listActiveRootWindow(folders: string[], limit: number, before?: number) {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        if (!this.rootIndex) return;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new FSError('EINVAL', 'Invalid window size');
        const seq = this.fs.meta.seq!;
        const snapshot=await this.directory?.current();
        const page=JSON.stringify([[...folders].sort(),limit,before]);
        const hit=snapshot && this.directory?.lookup(page,snapshot.version);
        if (hit) return hit;
        let version='';
        const read = async (tx: ISeqFileReadTransaction) => {
            if (snapshot) version=await tx.getEntry(FOLDERS_PATH,directoryVersion)??'';
            return readRootWindow(tx, folders, limit, before);
        };
        const rows = await (seq.readTransaction ? seq.readTransaction(read, FOLDERS_PATH) : seq.transaction!(read));
        const allowed = new Set(folders);
        const result=rows?.map(({raw, id, hasChildren}) => {
            const item = decodeNavigationSummary(raw);
            if (item.id !== id || !item.folder || !allowed.has(item.folder) || item.parentSessionId || item.archivedAt !== undefined)
                throw new FSError('EIO', 'Invalid Session root projection');
            return {...item, hasChildren};
        });
        if (result && snapshot) this.directory?.remember(page,version,result);
        return result;
    }

    async listSummaryPage(folder: string | null, options: Parameters<ISessionRepository['listSummaryPage']>[1]) {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        const limit = options.limit, normalized = normalizeFolderPath(folder);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (options.rootsOnly && options.agentId))
            throw new FSError('EINVAL', 'Invalid session summary page');
        const after = summaryPagePosition(normalized, options.cursor, options.agentId, options.rootsOnly);
        const started = performance.now(), metadata = {operation: 'session.summary-page', operationId: ulid(), stage: 'index-page', limit};
        let parsing = false;
        try {
            const seq = this.fs.meta.seq!, keyPrefix = recentNavigationPrefix(normalized, options.agentId, options.rootsOnly);
            const read = (tx:ISeqFileReadTransaction) => readRecentSummaries(tx,{keyPrefix,after,limit},!!options.rootsOnly);
            const page=await (seq.readTransaction?seq.readTransaction(read,FOLDERS_PATH):seq.transaction!(read));
            parsing=true;
            const rows=page.rows.map(({id,raw,hasChildren})=>{
                const row=decodeNavigationSummary(raw);
                if(row.id!==id)throw new FSError('EIO','Invalid session navigation identity');
                return options.rootsOnly?{...row,hasChildren}:row;
            });
            parsing=false;
            const last=rows.at(-1),items=rows.filter((_,i)=>!page.rows[i]!.moving);
            const nextCursor = last && page.hasMore ? JSON.stringify([last.updatedAt, last.id]) : undefined;
            const result = {items: options.includeParentTitles === false ? items : await this.withParentTitles(items), nextCursor};
            this.logger?.debug('session.navigation', {...metadata, result: 'success', count: result.items.length,
                hasMore: !!nextCursor, durationMs: Math.round(performance.now() - started)});
            return result;
        } catch (error) {
            const code = (error as {code?: unknown})?.code;
            this.logger?.error('session.navigation', {...metadata, result: 'failure', durationMs: Math.round(performance.now() - started),
                code: parsing ? 'SESSION_SUMMARY_PARSE_FAILED' : typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'SESSION_SUMMARY_READ_FAILED'});
            if (parsing) throw new FSError('EIO', 'Invalid session navigation index metadata');
            throw error;
        }
    }
    private async withParentTitles(items: SessionSummary[]): Promise<SessionSummary[]> {
        const titles = new Map(items.map(item => [item.id, item.title]));
        const parents = [...new Set(items.flatMap(item => item.parentSessionId && !titles.has(item.parentSessionId) ? [item.parentSessionId] : []))];
        if (!parents.length) return items;
        const locations = await this.fs.meta.seq!.getEntries(FOLDERS_PATH, parents.map(id => `navigation-location/${id}`));
        const rows = await this.fs.meta.seq!.getEntries(FOLDERS_PATH, Object.values(locations));
        for (const raw of Object.values(rows)) {const parent = decodeNavigationSummary(raw); titles.set(parent.id, parent.title);}
        return items.map(item => item.parentSessionId ? {...item, parentTitle: titles.get(item.parentSessionId)} : item);
    }
    listSummaries(): Promise<SessionSummary[]> { return this.scanSummaries(); }
    /** Visit cold summaries in storage batches; returning false stops before further reads. */
    async walkSummaries(visit: (summary: SessionSummary) => boolean | void | Promise<boolean | void>): Promise<void> {
        await this.scanSummaries({}, visit);
    }
    private async scanSummaries(options: {includeMoving?: boolean; includeHidden?: boolean} = {},
        visit?: (summary: SessionSummary) => boolean | void | Promise<boolean | void>): Promise<SessionSummary[]> {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        if (!await this.fs.driver.exists('/var/lib/sessions')) return [];
        const entries = await this.fs.driver.getChildren('/var/lib/sessions', { fields: 'entry' });
        const ids = entries.flatMap(entry => entry.type === 'directory' ? [entry.name] : []);
        const locations = new Map<string, string>();
        if (await this.fs.driver.exists(FOLDERS_PATH)) await this.fs.meta.seq!.walkEntries(FOLDERS_PATH, entry => { const id = entry.key.slice(8); ids.push(id); locations.set(id, entry.value); return true; }, { keyPrefix: 'storage/' });
        const [moving, deleting] = await Promise.all([this.pendingStorageSessionIds(), this.relations.pending()]);
        const hidden = new Set(deleting.filter(intent => intent.operationId).map(intent => intent.id));
        const uniqueIds = [...new Set(ids)].filter(id => !hidden.has(id) && (options.includeMoving || !moving.has(id)));
        const summaries: SessionSummary[] = [];
        for (let start = 0; start < uniqueIds.length; start += 64) {
            const batch = uniqueIds.slice(start, start + 64);
            const rows = await this.fs.meta.seq!.getEntriesMany(batch.map(id => ({
                fileIdOrPath: `${locations.get(id) ?? sessionStorageRoot(id)}/session.seq`, key: 'session',
            })));
            for (const [index, raw] of rows.entries()) {
                if (raw === null) continue;
                const session = JSON.parse(raw);
                if (session.storageVersion !== 1 || session.id !== batch[index]) throw new Error('Session storage version incompatible');
                if (!options.includeHidden && (session.navigationHidden || this.hideNavigation?.(session))) continue;
                const { id, title, summary, origin, createdAt, updatedAt, lastResponseAt, folder, parentSessionId, createdWithAgentId, navigationHidden, archivedAt } = session;
                const item = { id, title, summary, origin, createdAt, updatedAt, lastResponseAt, folder, parentSessionId, createdWithAgentId,
                    ...(navigationHidden ? {navigationHidden} : {}), ...(archivedAt !== undefined ? {archivedAt} : {}) };
                if (visit) { if (await visit(item) === false) return []; }
                else summaries.push(item);
            }
        }
        return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    async list(): Promise<ConversationManifest[]> {
        if (this.closed) throw new FSError('EACCES', 'Session repository is closed');
        if (!await this.fs.driver.exists('/var/lib/sessions')) return [];
        const candidates: Array<{ id: string; path: string }> = [];
        for (const node of await this.fs.driver.getChildren('/var/lib/sessions', { fields: 'entry' })) {
            if (node.type === 'directory') candidates.push({ id: node.name, path: node.path });
        }
        const seen = new Set(candidates.map(item => item.id));
        if (await this.fs.driver.exists(FOLDERS_PATH)) await this.fs.meta.seq!.walkEntries(FOLDERS_PATH, entry => {
            const id = entry.key.slice(8);
            if (!seen.has(id)) { seen.add(id); candidates.push({id, path: entry.value}); }
            return true;
        }, { keyPrefix: 'storage/' });
        const pending = await this.pendingStorageSessionIds();
        const available = candidates.filter(item => !pending.has(item.id));
        const result: ConversationManifest[] = [];
        // Bound transaction duration without opening a transaction for every Session.
        for (let start = 0; start < available.length; start += 64) {
            const batch = available.slice(start, start + 64);
            const present = await Promise.all(batch.map(async ({ id, path }) =>
                await this.fs.driver.exists(`${path}/session.seq`) ? id : null));
            result.push(...await this.readManifestBatch(present.filter((id): id is string => id !== null)));
        }
        return result.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    private readManifestBatch(ids: string[]): Promise<ConversationManifest[]> {
        return this.readSession(async tx => {
            // Drain every read before the transaction commits or rolls back.
            const reads = await Promise.allSettled(ids.map(async id => this.readManifestTx(tx, await this.paths(id, tx), id)));
            const result: ConversationManifest[] = [];
            for (const read of reads) {
                if (read.status === 'fulfilled') result.push(read.value);
                // Interrupted creation can leave incomplete records until repair.
                else if (!(read.reason instanceof FSError && read.reason.code === 'ENOENT')) throw read.reason;
            }
            return result;
        });
    }
    async deleteSession(id: string): Promise<void> {
        this.pendingViews.get(id)?.seal();
        const p = await this.paths(id);
        await this.prepareSessionDeletion(id);
        const central = sessionStorageRoot(id);
        const roots = p.root === central ? [central] : [central, p.root];
        await new SessionStorageTrace('session.storage.delete', {sessionId: id}, this.logger).run(async trace => {
            if (p.root !== central) await trace.step('validate-runtime-storage', () => this.assertDetachedRuntimeStorage(central));
            await trace.step('delete-directories', () => this.deleteStorageDirectories(roots));
            await trace.step('clear-records', () => this.clearEntries(roots.flatMap(root => [`${root}/session.seq`, `${root}/history.seq`])));
            await trace.step('remove-location', () => this.fs.meta.seq!.deleteEntry(FOLDERS_PATH, `storage/${id}`));
            if (await trace.step('finish-intent', () => this.relations.finishDeletion(id, this.finalizeDeletion))) this.notifyDeletionProgress();
            else this.notify();
        });
    }
    private async assertDetachedRuntimeStorage(root: string): Promise<void> {
        const manifest = await this.readSession(tx => tx.getEntry(`${root}/session.seq`, 'session'));
        if (manifest !== null) {
            throw new FSError('ECONFLICT', 'Central Session storage still holds a manifest');
        }
    }
    private async deleteStorageDirectories(roots: string[]): Promise<void> {
        // Physical storage goes first. Clearing records before a delete that can
        // still fail (fixed Kernel layout, host permissions) loses the Session
        // while leaving its directory behind, which is unrecoverable.
        for (const root of roots) {
            if (await this.fs.driver.exists(root)) await this.fs.driver.delete([root], {recursive: true});
        }
    }
    private deletionNotification?: ReturnType<typeof setTimeout>;
    private notifyDeletionProgress(): void {
        if (this.closed || this.deletionNotification) return;
        this.deletionNotification = setTimeout(() => this.flushDeletionProgress(), 5000);
    }
    flushDeletionProgress(): void {
        if (this.closed || !this.deletionNotification) return;
        clearTimeout(this.deletionNotification);
        this.deletionNotification = undefined;
        this.notify();
    }
    async prepareSessionDeletion(id: string): Promise<void> {
        this.pendingViews.get(id)?.seal();
        await this.ensureFolderRecord();
        if (await this.relations.prepareDeletion(id)) this.notify();
    }
    async requestSessionDeletion(id: string, operationId: string, authorize?: (folder: string | null | undefined) => void): Promise<string> {
        this.pendingViews.get(id)?.seal();
        await this.assertStructuralWritable([id], 'deletion');
        await this.ensureFolderRecord();
        const accepted = await this.relations.requestDeletion(id, operationId, authorize);
        this.notify({kind: 'session', sessionId: id});
        return accepted;
    }
    async requestSessionDeletions(items: readonly DeletionRequest[],
        authorize?: (folder: string | null | undefined) => void): Promise<DeletionAdmission[]> {
        for (const {id} of items) this.pendingViews.get(id)?.seal();
        const rows = new Map<string, DeletionAdmission>();
        const admitted: DeletionRequest[] = [];
        for (const item of items) {
            try {
                await this.assertStructuralWritable([item.id], 'deletion');
                admitted.push(item);
            } catch (error) { rows.set(item.id, {id: item.id, error, stage: 'write-guard'}); }
        }
        if (admitted.length) {
            await this.ensureFolderRecord();
            const results = await this.relations.requestDeletions(admitted, authorize);
            for (const row of results) rows.set(row.id, row);
            if (results.some(row => 'operationId' in row)) this.notify();
        }
        return items.map(item => rows.get(item.id)!);
    }
    async recordSessionDeletionFailure(id: string, operationId: string, code: string): Promise<void> {
        if (await this.relations.recordDeletionFailure(id, operationId, code)) this.notify({kind: 'session', sessionId: id});
    }
    async isSessionDeletionPending(id: string): Promise<boolean> {
        if (!await this.fs.driver.exists(FOLDERS_PATH)) return false;
        return !!await this.fs.meta.seq!.getEntry(FOLDERS_PATH, sessionDeletionKey(id));
    }
    async pendingSessionDeletions(): Promise<Array<{ id: string; operationId?: string; failureCode?: string; folder?: string | null }>> {
        const snapshot=await this.directory?.current();
        if (snapshot?.present && !snapshot.present.has(deleting)) return [];
        return this.relations.pending();
    }
    async listFolders(): Promise<SessionFolder[]> {
        const snapshot=await this.directory?.current();
        return (snapshot ? structuredClone(snapshot.folders) : await this.readFolders()).sort((a, b) => a.path.localeCompare(b.path));
    }
    async createFolder(path: string, project?: SessionFolder['project']): Promise<SessionFolder> {
        const normalized = normalizeFolderPath(path);
        if (!normalized) throw new FSError('EINVAL', 'Invalid Session folder path');
        if (project) this.validateProject(project);
        const folder = await this.mutateFolders(folders => {
            const existing = folders.find(item => item.path === normalized);
            if (existing) {
                if (project && existing.project?.id !== project.id) throw new FSError('EEXIST', 'Project folder already exists');
                return { folders, result: existing };
            }
            const parentPath = folderParent(normalized);
            if (parentPath && !folders.some(item => item.path === parentPath)) throw new FSError('ENOENT', 'Parent Session folder not found');
            const created: SessionFolder = { path: normalized, name: normalized.slice(normalized.lastIndexOf('/') + 1), parentPath, updatedAt: Date.now(),
                ...(project ? { project: { ...project } } : {}) };
            return { folders: [...folders, created], result: created };
        });
        this.notify();
        return folder;
    }
    async promoteProjectFolder(path: string, project: NonNullable<SessionFolder['project']>): Promise<void> {
        this.validateProject(project);
        await this.mutateFolders(folders => {
            const folder = folders.find(item => item.path === normalizeFolderPath(path));
            if (!folder) throw new FSError('ENOENT', 'Session folder not found');
            if (folder.project && folder.project.id !== project.id) throw new FSError('ECONFLICT', 'Project folder identity changed');
            return { folders: folders.map(item => item === folder ? { ...item, project: structuredClone(project), updatedAt: Date.now() } : item), result: undefined };
        });
        this.notify();
    }
    async replaceProjectReference(path: string, expected: NonNullable<SessionFolder['project']>, next: NonNullable<SessionFolder['project']>): Promise<void> {
        this.validateProject(next);
        if (expected.id !== next.id) throw new FSError('EINVAL', 'Project identity cannot change');
        await this.mutateFolders(folders => {
            const folder = folders.find(item => item.path === normalizeFolderPath(path));
            if (!folder) throw new FSError('ENOENT', 'Project folder not found');
            if (JSON.stringify(folder.project) !== JSON.stringify(expected)) throw new FSError('ECONFLICT', 'Project source changed');
            return { folders: folders.map(item => item === folder ? { ...item, project: structuredClone(next), updatedAt: Date.now() } : item), result: undefined };
        });
        this.notify();
    }
    private validateProject(project: NonNullable<SessionFolder['project']>): void {
        if (!/^[a-zA-Z0-9_-]+$/.test(project.id) || !project.directory) throw new FSError('EINVAL', 'Invalid project reference');
        if (project.source && (!['local', 'remote'].includes(project.source.kind)
            || project.source.kind === 'remote' && project.directory !== `project:${project.id}`)) throw new FSError('EINVAL', 'Invalid project source');
    }
    async deleteFolder(path: string, recursive = false): Promise<void> {
        await this.assertFolderDeletable(path);
        const normalized = normalizeFolderPath(path);
        if (!normalized) throw new FSError('EINVAL', 'Invalid Session folder path');
        const folders = await this.readFolders();
        if (!folders.some(folder => folder.path === normalized)) throw new FSError('ENOENT', 'Session folder not found');
        const sessions = (await this.list()).filter(session => session.folder === normalized || session.folder?.startsWith(`${normalized}/`));
        const hasChildren = folders.some(folder => folder.parentPath === normalized);
        if ((hasChildren || sessions.length) && !recursive) throw new FSError('ENOTEMPTY', 'Session folder is not empty');
        if (recursive) for (const session of sessions) await this.deleteSession(session.id);
        await this.mutateFolders(current => ({
            folders: current.filter(folder => folder.path !== normalized && !folder.path.startsWith(`${normalized}/`)),
            result: undefined,
        }));
        this.notify();
    }
    async renameFolder(from: string, to: string): Promise<void> {
        const source = normalizeFolderPath(from), target = normalizeFolderPath(to);
        if (!source || !target) throw new FSError('EINVAL', 'Invalid Session folder path');
        const folders = await this.readFolders();
        if (!folders.some(folder => folder.path === source)) throw new FSError('ENOENT', 'Session folder not found');
        if (folders.some(folder => folder.path === target)) throw new FSError('EEXIST', 'Session folder already exists');
        if (target.startsWith(`${source}/`)) throw new FSError('EINVAL', 'Cannot move a Session folder into itself');
        const parentPath = folderParent(target);
        if (parentPath && !folders.some(folder => folder.path === parentPath)) throw new FSError('ENOENT', 'Parent Session folder not found');
        const now = Date.now();
        const relationRevision = await this.fs.meta.seq!.getEntry(FOLDERS_PATH, 'relations-revision');
        const owned = (await this.list()).filter(session => session.folder === source || session.folder?.startsWith(`${source}/`));
        await this.ensureFolderRecord();
        await this.structuralWriteGuard?.(owned.map(item => item.id));
        // Folder records and every affected Session ownership change commit together,
        // so a failure can never leave Sessions pointing at a folder that is gone.
        await this.fs.meta.seq!.transaction!(async tx => {
            if (await tx.getEntry(FOLDERS_PATH, 'relations-revision') !== relationRevision) throw new FSError('EBUSY', 'Session hierarchy changed; retry the folder move');
            const current = await this.readFolderEntries(tx);
            if (!current.some(folder => folder.path === source)) throw new FSError('ENOENT', 'Session folder not found');
            if (current.some(folder => folder.path === target)) throw new FSError('EEXIST', 'Session folder already exists');
            await tx.setEntry(FOLDERS_PATH, FOLDERS_KEY, JSON.stringify(current.map(folder => {
                if (folder.path === source) return { ...folder, path: target, name: target.slice(target.lastIndexOf('/') + 1), parentPath, updatedAt: now };
                if (folder.path.startsWith(`${source}/`)) {
                    const path = target + folder.path.slice(source.length);
                    return { ...folder, path, parentPath: folderParent(path), updatedAt: now };
                }
                return folder;
            })));
            await touchSessionRelations(tx);
            for (const session of owned) {
                await assertSessionAvailable(tx, session.id);
                const folder = session.folder === source ? target : target + (session.folder ?? '').slice(source.length);
                await this.writeManifestTx(tx, await this.paths(session.id, tx), { folder });
            }
        });
        this.notify();
    }
    /** Recovery holds explicit leases; use its validator without recursively entering the write gate. */
    async reconcileFolder(id: string, folder: string, ensureLeases: (ids: string[]) => Promise<void>): Promise<void> {
        await this.ensureFolderRecord();
        const relations = new SessionRelations(this.fs, () => this.list(), ensureLeases);
        await relations.move(id, undefined, normalizeFolderPath(folder));
        this.notify();
    }
    async updateManifest(id: string, patch: Partial<ConversationManifest>): Promise<void> {
        if (patch.id && patch.id !== id) throw new FSError('EINVAL', 'Session identity cannot change');
        if (patch.folder !== undefined || patch.parentSessionId !== undefined) {
            this.pendingViews.get(id)?.seal();
            await this.ensureFolderRecord();
            await this.relations.move(id, patch.parentSessionId, patch.folder === undefined ? undefined : normalizeFolderPath(patch.folder));
            const { folder: _folder, parentSessionId: _parent, ...rest } = patch;
            patch = rest; this.notify();
        }
        await this.commitManifest(id, patch);
    }
    private async commitManifest(id: string, patch: Partial<ConversationManifest>, expectedRevision?: number) {
        const uiOnly = Object.keys(patch).every(key => key === 'uiState');
        const result = await this.writeSession(id, async tx => {
            if (uiOnly) await assertSessionAvailable(tx, id);
            return this.writeManifestTx(tx, await this.paths(id, tx), patch, expectedRevision);
        });
        if (result.changed) this.notify({ sessionId: id, kind: uiOnly ? 'ui-state' : 'session' });
        return result;
    }
    private async writeManifestTx(tx: ISeqFileTransaction, p: SessionPaths, patch: Partial<ConversationManifest>, expectedRevision?: number):
        Promise<import('./types').SessionUIStateRevision & {changed: boolean}> {
        const raw = await tx.getEntry(p.session, 'session');
        if (!raw) throw new FSError('ENOENT', 'Session not found');
        const current = JSON.parse(raw);
        if (current.storageVersion !== 1) throw new Error('Session storage version incompatible');
        if (expectedRevision !== undefined && current.revision !== expectedRevision)
            throw Object.assign(new Error('Session UI state changed; reload before saving'), {code: 'SESSION_UI_STATE_CONFLICT'});
        const { id: _id, revision: _revision, title, initialTitlePending, summary, origin, folder, parentSessionId: _parent, archivedAt, uiState, flow, initialContext, createdWithAgentId, createdAt: _created, updatedAt: _updated, lastResponseAt: _lastResponseAt, ...historyPatch } = patch;
        if ('initialContext' in patch && JSON.stringify(initialContext) !== JSON.stringify(current.initialContext))
            throw new FSError('EINVAL', 'Session initial context is immutable');
        if ('createdWithAgentId' in patch && createdWithAgentId !== current.createdWithAgentId)
            throw new FSError('EINVAL', 'Session creation agent is immutable');
        const normalizedFolder = folder === undefined ? undefined : normalizeFolderPath(folder);
        if (normalizedFolder && normalizedFolder !== current.folder
            && !(await this.readFolderEntries(tx)).some(item => item.path === normalizedFolder)) {
            throw new FSError('ENOENT', 'Session folder not found');
        }
        const pending = initialTitlePending ?? (title !== undefined && current.initialTitlePending !== undefined ? false : undefined);
        const next = { ...current, ...(title !== undefined ? { title } : {}), ...(pending !== undefined ? {initialTitlePending: pending} : {}), ...(summary !== undefined ? { summary } : {}), ...(origin !== undefined ? { origin } : {}),
            ...(normalizedFolder !== undefined ? { folder: normalizedFolder } : {}),
            ...(uiState ? { uiState: { ...current.uiState, ...uiState, ...(uiState.branchDrafts ? { branchDrafts: { ...current.uiState?.branchDrafts, ...uiState.branchDrafts } } : {}) } } : {}), ...(flow ? { flow } : {}) };
        if ('archivedAt' in patch) {
            if (archivedAt === undefined) delete next.archivedAt;
            else next.archivedAt = archivedAt;
        }
        const historyChanged = await this.writeHistoryPatchTx(tx, p, historyPatch);
        if (!historyChanged && JSON.stringify(current) === JSON.stringify(next))
            return {changed: false, revision: current.revision, uiState: current.uiState};
        const updatedAt = activityChanged(current, next, historyChanged) ? Date.now() : current.updatedAt;
        const revision = current.revision + 1;
        await tx.setEntry(p.session, 'session', JSON.stringify({ ...next, updatedAt, revision }));
        if (updatedAt !== current.updatedAt || ['title', 'summary', 'origin', 'folder', 'archivedAt'].some(key => next[key] !== current[key]))
            await indexSessionSummary(tx, { ...next, updatedAt }, current);
        return {changed: true, revision, uiState: next.uiState};
    }
    private async writeHistoryPatchTx(tx: ISeqFileTransaction, p: SessionPaths, patch: object): Promise<boolean> {
        if (!Object.keys(patch).length) return false;
        const index = JSON.parse(await tx.getEntry(p.history, 'index') ?? 'null');
        if (index?.schemaVersion !== 3) throw new Error('Session history version incompatible');
        const next = JSON.stringify({ ...index, ...patch, schemaVersion: 3 });
        if (JSON.stringify(index) === next) return false;
        await tx.setEntry(p.history, 'index', next);
        return true;
    }
    async getUIState(id: string): Promise<ConversationUIState | null> { return (await this.getManifest(id)).uiState ?? null; }
    async updateUIState(id: string, updates: Partial<ConversationUIState>): Promise<void> {await this.commitManifest(id, {uiState: structuredClone(updates)});}
    async compareAndSetUIState(id: string, expectedRevision: number, updates: Partial<ConversationUIState>,
        returnState?: true): Promise<import('./types').SessionUIStateRevision | void> {
        const patch = structuredClone(updates);
        const started = performance.now(), operationId = ulid();
        try {
            if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
                throw Object.assign(new Error('Invalid Session UI state revision'), {code: 'SESSION_UI_STATE_VERSION_INVALID'});
            const {revision, uiState} = await this.commitManifest(id, {uiState: patch}, expectedRevision);
            this.traceUIStateWrite(id, operationId, started);
            if (returnState === true) return {revision, uiState};
        } catch (error) {this.traceUIStateWrite(id, operationId, started, error); throw error;}
    }
    private traceUIStateWrite(sessionId: string, operationId: string, started: number, error?: unknown): void {
        const code = (error as {code?: unknown})?.code;
        const metadata = {operation: 'session.ui-state.update', operationId, sessionId, stage: 'conditional-write',
            result: error ? 'failure' : 'success', code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : error ? 'UI_STATE_WRITE_FAILED' : undefined,
            durationMs: Math.round(performance.now() - started)};
        try {if (error) this.logger?.warn('session.ui-state', metadata); else this.logger?.debug('session.ui-state', metadata);}
        catch { /* A diagnostic failure must not alter a persisted write or the original rejection. */ }
    }
    async getSessionSettings(id: string): Promise<ChatSessionSettings> {
        return (await this.getLoadState(id)).settings;
    }
    async saveSessionSettings(id: string, patch: Partial<ChatSessionSettings>): Promise<void> {
        const operationId = patch.executionMode === undefined ? undefined : ulid(), started = performance.now();
        try {
            await this.writeSession(id, async tx => {
                await assertSessionAvailable(tx, id);
                const p = await this.paths(id, tx), path = p.session;
                const manifest = await this.readManifestTx(tx, p, id);
                const current = sessionSettings(await tx.getEntry(path, 'settings'), manifest);
                await tx.setEntry(path, 'settings', JSON.stringify(mergeSessionSettings(current, patch)));
            });
        } catch (error) {
            if (operationId) this.traceExecutionPreference(id, operationId, started, error);
            throw error;
        }
        if (operationId) this.traceExecutionPreference(id, operationId, started);
        this.notify({ sessionId: id, kind: 'session' });
    }
    private traceExecutionPreference(sessionId: string, operationId: string, started: number, error?: unknown): void {
        const code = (error as {code?: unknown})?.code;
        const event = {operation: 'session.execution-preference', operationId, sessionId, stage: 'persist',
            result: error ? 'failure' : 'success', code: error
                ? typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SESSION_SETTINGS_WRITE_FAILED' : undefined,
            durationMs: Math.round(performance.now() - started)};
        try {if (error) this.logger?.warn(event.operation, event); else this.logger?.debug(event.operation, event);}
        catch { /* Diagnostics must not change the write result. */ }
    }
    async readDocument(id: string, name: string): Promise<string | null> {
        const key = `document/${this.name(name)}`;
        return this.readSession(async tx => {
            const p = await this.paths(id, tx);
            await this.readManifestTx(tx, p, id);
            return tx.getEntry(p.history, key);
        });
    }
    async writeDocument(id: string, name: string, content: string): Promise<void> {
        const key = `document/${this.name(name)}`;
        const document = JSON.parse(content);
        const round: PersistedRound | undefined = /^round-.+\.json$/.test(name) ? document ?? undefined : undefined;
        const responseAt = roundResponseTime(round);
        const write = () => this.writeSession(id, async tx => {
            const p = await this.paths(id, tx);
            const raw = await tx.getEntry(p.session, 'session');
            const manifest = await this.readManifestTx(tx, p, id, raw);
            await tx.setEntry(p.history, key, content);
            const title = round && (!manifest.rootRoundId || manifest.rootRoundId === round.id) ? this.initialTitle?.(manifest, round) : undefined;
            const lastResponseAt = responseAt && responseAt > (manifest.lastResponseAt ?? 0) ? responseAt : undefined;
            if (!title && lastResponseAt === undefined) return undefined;
            const stored = JSON.parse(raw!);
            const updatedAt = Math.max(stored.updatedAt, lastResponseAt ?? 0, title ? Date.now() : 0);
            const next = {...stored, ...(title && {title, initialTitlePending: false}), ...(lastResponseAt !== undefined && {lastResponseAt}), updatedAt, revision: stored.revision + 1};
            await tx.setEntry(p.session, 'session', JSON.stringify(next));
            await indexSessionSummary(tx, next, manifest);
            return {sessionId: id, kind: 'session' as const, folder: manifest.folder};
        });
        const change = responseAt === undefined ? await write()
            : await new SessionStorageTrace('session.response-time', {sessionId: id}, this.logger)
                .run(trace => trace.step('commit-response-and-summary', write));
        if (change) this.notify(change);
    }

    async restoreInitialTitle(id: string, placeholder?: {expectedTitle: string; title: string}): Promise<void> {
        if (!this.initialTitle) return;
        const change = await this.writeSession(id, async tx => {
            const p = await this.paths(id, tx), manifest = await this.readManifestTx(tx, p, id);
            if (manifest.initialTitlePending === false) return undefined;
            const root = manifest.rootRoundId;
            const round = root ? await readRoundDocument(() => tx.getEntry(p.history, `document/round-${this.name(root)}.json`)) : null;
            const fallback = placeholder?.expectedTitle === manifest.title ? placeholder.title : undefined;
            const session = fallback ? {...manifest, initialTitlePending: true} : manifest;
            const title = round ? this.initialTitle?.(session, round) : undefined;
            if (!title && !fallback) return undefined;
            await this.writeManifestTx(tx, p, {title: title ?? fallback, initialTitlePending: !title});
            return {sessionId: id, kind: 'session' as const, folder: manifest.folder};
        });
        if (change) this.notify(change);
    }

    async listHistory(id: string): Promise<string[]> {
        return this.readSession(async tx => {
            const p = await this.paths(id, tx), names: string[] = [];
            await this.readManifestTx(tx, p, id);
            for await (const key of seqKeys(tx, p.history, 'document/')) names.push(key.slice('document/'.length));
            return names;
        });
    }
    async writeAttachment(id: string, name: string, content: ArrayBuffer): Promise<void> {
        if (await this.isSessionDeletionPending(id)) throw new FSError('EBUSY', 'Session deletion is pending');
        await this.getManifest(id);
        const parentPath = `${await this.root(id)}/attachments`, fileName = this.name(name);
        try { await this.fs.driver.createFile({name: fileName, parentPath, content, overwrite: false}); }
        catch (error) {
            let stored: ArrayBuffer;
            try { stored = await this.fs.driver.readContent(`${parentPath}/${fileName}`, {encoding: 'binary'}); }
            catch { throw error; }
            const expected = new Uint8Array(content);
            if (stored.byteLength !== content.byteLength || !new Uint8Array(stored).every((byte, index) => byte === expected[index]))
                throw new FSError('EEXIST', 'Attachment identity already belongs to different content');
        }
    }
    async openAttachments(id: string) {
        await this.getManifest(id);
        return createFileSystemView({ viewId: `attachments:${id}`, mounts: [{ mountId: 'attachments', at: '/', root: `${await this.root(id)}/attachments`, fs: this.fs, access: 'rw' }] });
    }
    async readSessionAsset(id: string, name: string): Promise<Blob | null> {
        const view = await this.openAttachments(id);
        try { const path = '/' + this.name(name.replace(/^@asset\//, '')); return await view.driver.exists(path) ? new Blob([await view.driver.readContent(path, { encoding: 'binary' })]) : null; }
        finally { await view.dispose(); }
    }
    private async readFolders(): Promise<SessionFolder[]> {
        if (!await this.fs.driver.exists(FOLDERS_PATH)) return [];
        return this.readFolderEntries(this.fs.meta.seq!);
    }
    /** Drop every record of the given seq files (records outlive deleted files). */
    private async clearEntries(paths: string[]): Promise<void> {
        await this.fs.meta.seq!.transaction!(async tx => {
            for (const path of paths) {
                const keys: string[] = [];
                for await (const key of seqKeys(tx, path)) keys.push(key);
                for (const key of keys) await tx.deleteEntry(path, key);
            }
        });
    }
    /** Read-modify-write the folder record inside one transaction (no lost updates). */
    private async mutateFolders<T>(mutate: (folders: SessionFolder[]) => { folders: SessionFolder[]; result: T }): Promise<T> {
        await this.ensureFolderRecord();
        return this.fs.meta.seq!.transaction!(async tx => {
            const { folders, result } = mutate(await this.readFolderEntries(tx));
            await tx.setEntry(FOLDERS_PATH, FOLDERS_KEY, JSON.stringify(folders));
            await touchSessionRelations(tx);
            return result;
        });
    }
    private async readFolderEntries(tx: Pick<ISeqFileTransaction, 'getEntry'>): Promise<SessionFolder[]> {
        const raw = await tx.getEntry(FOLDERS_PATH, FOLDERS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new FSError('EIO', 'Invalid Session folder record');
        return parsed as SessionFolder[];
    }
    private async ensureFolderRecord(): Promise<void> {
        if (await this.fs.driver.exists(FOLDERS_PATH)) return;
        try {
            await this.fs.driver.createFile({ name: 'folders.seq', parentPath: '/var/lib/sessions', type: 'seqfile', recursive: true });
        } catch (error) {
            if (!(error instanceof FSError && error.code === 'EEXIST')) throw error;
        }
    }
}

function normalizeFolderPath(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    const trimmed = String(value).trim();
    if (!trimmed || trimmed === '/') return null;
    const parts = trimmed.split('/').filter(Boolean);
    if (!parts.length || parts.some(part => part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) {
        throw new FSError('EINVAL', 'Invalid Session folder path');
    }
    return '/' + parts.join('/');
}

function roundResponseTime(round: PersistedRound | undefined): number | undefined {
    if (!round || round._deleted || round.status !== 'completed' || !Array.isArray(round.output)) return undefined;
    return round.output.some(message => message.role === 'assistant') && Number.isFinite(round.completedAt)
        ? round.completedAt : undefined;
}

/** Reading, scrolling and folding do not make an old conversation newly active. */
function activityChanged(before: ConversationManifest, after: ConversationManifest, historyChanged: boolean): boolean {
    return historyChanged || JSON.stringify({ ...before, uiState: undefined }) !== JSON.stringify({ ...after, uiState: undefined }) ||
        activeDrafts(before) !== activeDrafts(after);
}

function activeDrafts(manifest: ConversationManifest): string {
    // Editors initialize empty draft slots when opened; only actual text is activity.
    return JSON.stringify(Object.entries(manifest.uiState?.branchDrafts ?? {})
        .filter(([, draft]) => !!draft.inputText).sort(([a], [b]) => a.localeCompare(b)));
}

function folderParent(path: string): string | null {
    const index = path.lastIndexOf('/');
    return index <= 0 ? null : path.slice(0, index);
}

function decodeNavigationSummary(raw: string): SessionSummary {
    let value: SessionSummary;
    try {value = JSON.parse(raw) as SessionSummary;}
    catch {throw new FSError('EIO', 'Invalid session navigation index metadata');}
    if (!value || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string'
        || !Number.isFinite(value.createdAt) || !Number.isFinite(value.updatedAt))
        throw new FSError('EIO', 'Invalid session navigation index metadata');
    return value;
}

function summaryPagePosition(folder: string | null, cursor?: string, agentId?: string, rootsOnly?: boolean): string | undefined {
    if (cursor === undefined) return;
    let value: unknown;
    try {value = JSON.parse(cursor);} catch {throw new FSError('EINVAL', 'Invalid session summary cursor');}
    if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[0]) || value[0] < 0
        || typeof value[1] !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(value[1])) throw new FSError('EINVAL', 'Invalid session summary cursor');
    return recentNavigationKey(folder, value[0], value[1], agentId, rootsOnly);
}

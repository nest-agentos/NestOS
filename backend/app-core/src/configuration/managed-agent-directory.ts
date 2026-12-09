import {createModuleLogger, randomUUID} from '@nestos/common';
import {FSError, type IFileSystem} from '@nestos/vfs-core';

const file = '/.managed-agents.seq';
const key = 'directory';
const log = createModuleLogger('managed-agent-directory');
export interface ManagedAgentOwner {accountId: string; sessionId: string; name: string; ended?: true}
export interface ManagedAgentEntry {id: string; sessionId: string; name: string}
interface Directory {revision: number; owners: Record<string, ManagedAgentOwner>; migrated: string[]}
const empty = (): Directory => ({revision: 0, owners: {}, migrated: []});

function lookup(directory: Directory, id: string): ManagedAgentOwner | undefined {
    return Object.hasOwn(directory.owners, id) ? directory.owners[id] : undefined;
}

export class ManagedAgentDirectory {
    private current = empty();
    private readonly listeners = new Set<() => void>();
    constructor(private readonly fs: IFileSystem, readonly accountId: string) {}

    async refresh(): Promise<void> {
        const raw = await this.seq()?.getEntry(file, key).catch(error => {
            if ((error as {code?: string}).code === 'ENOENT') return null;
            throw error;
        });
        if (raw) this.apply(JSON.parse(raw) as Directory);
    }
    includes(id: string): boolean {return !lookup(this.current, id);}
    subscribe(listener: () => void): () => void {this.listeners.add(listener); return () => {this.listeners.delete(listener);};}
    includesPath(path: string, resource: (id: string) => string | undefined): boolean {
        if (path === file) return false;
        if (!path.endsWith('.agent')) return true;
        const name = path.split('/').at(-1)!;
        if (!this.includes(name.slice(0, -6))) return false;
        return !Object.keys(this.current.owners).some(id => resource(id) === path);
    }
    migrated(): boolean {return this.current.migrated.includes(this.accountId);}
    async owner(id: string): Promise<ManagedAgentOwner | undefined> {
        await this.refresh();
        return this.registeredOwner(id);
    }
    registeredOwner(id: string): ManagedAgentOwner | undefined {return lookup(this.current, id);}

    async record(entries: readonly ManagedAgentEntry[], migration = false): Promise<void> {
        const operationId = randomUUID(), started = performance.now(), stage = migration ? 'migrate' : 'register';
        const metadata = () => ({operationId, stage, agentId: migration || entries.length !== 1 ? undefined : entries[0]!.id,
            count: entries.length, durationMs: Math.round(performance.now() - started)});
        try {
            if (!entries.length && !await this.fs.driver.exists(file)) return;
            const seq = this.seq();
            if (!seq?.transaction) throw new FSError('ECAPABILITY', 'Managed Agent ownership requires a transaction');
            await this.ensureFile();
            this.apply(await seq.transaction(async tx => {
                const raw = await tx.getEntry(file, key), before = raw ? JSON.parse(raw) as Directory : empty();
                const next = this.merge(before, entries, migration);
                if (next !== before) await tx.setEntry(file, key, JSON.stringify(next));
                return next;
            }));
            log.info('agent.directory', {...metadata(), result: 'success'});
        } catch (error) {
            const raw = (error as {code?: unknown}).code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'MANAGED_AGENT_DIRECTORY_FAILED';
            log.warn('agent.directory', {...metadata(), result: 'failure', code});
            throw error;
        }
    }

    async endSession(sessionId: string): Promise<void> {
        const started = performance.now(), operationId = randomUUID();
        try {
            await this.refresh();
            if (!Object.values(this.current.owners).some(owner => this.belongsToActiveSession(owner, sessionId))) return;
            const seq = this.seq();
            if (!seq?.transaction) throw new FSError('ECAPABILITY', 'Managed Agent ownership requires a transaction');
            this.apply(await seq.transaction(async tx => {
                const raw = await tx.getEntry(file, key), before = raw ? JSON.parse(raw) as Directory : empty();
                const ended = Object.entries(before.owners).filter(([, owner]) => this.belongsToActiveSession(owner, sessionId));
                if (!ended.length) return before;
                const owners = {...before.owners, ...Object.fromEntries(ended.map(([id, owner]) => [id, {...owner, ended: true as const}]))};
                const next = {...before, revision: before.revision + 1, owners};
                await tx.setEntry(file, key, JSON.stringify(next)); return next;
            }));
            log.info('agent.directory', {operationId, sessionId, stage: 'end-session', result: 'success', durationMs: Math.round(performance.now() - started)});
        } catch (error) {
            const raw = (error as {code?: unknown}).code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z_0-9]{0,79}$/.test(raw) ? raw : 'MANAGED_AGENT_END_FAILED';
            log.warn('agent.directory', {operationId, sessionId, stage: 'end-session', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            throw error;
        }
    }

    private belongsToActiveSession(owner: ManagedAgentOwner, sessionId: string): boolean {
        return owner.accountId === this.accountId && owner.sessionId === sessionId && !owner.ended;
    }

    private merge(before: Directory, entries: readonly ManagedAgentEntry[], migration: boolean): Directory {
        if (migration && before.migrated.includes(this.accountId)) return before;
        const added: Array<[string, ManagedAgentOwner]> = [];
        for (const entry of entries) {
            const owner = lookup(before, entry.id);
            if (!owner) added.push([entry.id, {accountId: this.accountId, sessionId: entry.sessionId, name: entry.name.slice(0, 160)}]);
            else if (owner.accountId !== this.accountId || owner.sessionId !== entry.sessionId)
                throw new FSError('ECONFLICT', 'Managed Agent ownership changed');
            else if (owner.ended && !migration)
                throw Object.assign(new FSError('EACCES', 'Managed Agent session has ended'), {code: 'MANAGED_AGENT_SESSION_ENDED'});
        }
        if (!added.length && !migration) return before;
        return {revision: before.revision + 1, owners: {...before.owners, ...Object.fromEntries(added)},
            migrated: migration ? [...before.migrated, this.accountId] : before.migrated};
    }
    private seq() {return this.fs.meta.seq;}
    private async ensureFile(): Promise<void> {
        if (await this.fs.driver.exists(file)) return;
        try {await this.fs.driver.createFile({parentPath: '/', name: file.slice(1), type: 'seqfile'});}
        catch (error) {if ((error as {code?: string}).code !== 'EEXIST') throw error;}
    }
    private apply(next: Directory): void {
        if (next.revision <= this.current.revision) return;
        this.current = next;
        for (const listener of this.listeners) {try {listener();} catch { /* The committed directory remains authoritative. */ }}
    }
}

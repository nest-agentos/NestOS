import {createModuleLogger, diagnosticContext, randomUUID} from '@nestos/common';
import {type IFileSystem} from '@nestos/vfs-core';
import type {ApplicationDiagnostics, DiagnosticEvent, DiagnosticPage, DiagnosticQuery} from '@nestos/app-contracts/services';

import {DiagnosticStore, maxEntries, maxBytes} from './store';
import {DiagnosticSeriesTracker, initial} from './series';
import {clean} from './codec';
type Input = Omit<DiagnosticEvent, 'id' | 'timestamp' | 'operationId' | 'series'> & {operationId?: string};
const repeatWriteWindowMs = 250;
const log = createModuleLogger('application-diagnostics');

/** One journal per application runtime, including when several users share a Node process. */
export class DiagnosticJournal implements ApplicationDiagnostics {
    private events: DiagnosticEvent[] = [];
    private listeners = new Set<() => void>();
    private store?: DiagnosticStore;
    private tracker = new DiagnosticSeriesTracker();
    private changes = new Map<string, string | null>();
    private readonly entryLengths=new Map<string,number>();
    private serializedLength=0;
    private persistence: DiagnosticPage['persistence'] = 'memory';
    private persistenceError?: DiagnosticPage['persistenceError'];
    private pending?: Promise<void>;
    private dirty = false;
    private repeatTimer?: ReturnType<typeof setTimeout>;
    private closed = false;

    record(input: Input, persistence: 'default' | 'batch' = 'default'): DiagnosticEvent {
        const event = clean({...input, ...diagnosticContext(), id: randomUUID(), operationId: input.operationId ?? randomUUID(), timestamp: Date.now()});
        const aggregated = this.tracker.add(this.events, event, (entry, removed) => this.change(entry,removed));
        this.trim();
        const data = {...aggregated};
        log[event.level](event.operation, data);
        if (event.result === 'failure') console.warn('[ApplicationDiagnostic]', data);
        this.notify();
        this.schedule(persistence === 'batch' || (event.result === 'success' && aggregated !== event));
        return structuredClone(aggregated);
    }
    async query(query: DiagnosticQuery = {}): Promise<DiagnosticPage> {
        const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 100) || 100));
        const search = typeof query.search === 'string' ? query.search.slice(0, 200).toLowerCase() : '';
        const events = this.events.filter(event => (!query.projectId || event.projectId === query.projectId)
            && (!query.connectionId || event.connectionId === query.connectionId) && (!query.module || event.module === query.module)
            && (!query.level || event.level === query.level)
            && (query.startTime === undefined || event.timestamp >= query.startTime)
            && (query.endTime === undefined || (event.series?.firstAt ?? event.timestamp) <= query.endTime) && (!search || JSON.stringify(event).toLowerCase().includes(search)));
        const requested = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset!)) : 0;
        const offset = Math.min(requested, Math.max(0, Math.ceil(events.length / limit) - 1) * limit);
        return {events: structuredClone(events.slice().reverse().slice(offset, offset + limit)), retained: this.events.length, limit, offset, matchingGroups: events.length,
            totalOccurrences: this.events.reduce((sum, event) => Math.min(Number.MAX_SAFE_INTEGER, sum + (event.series?.count ?? 1)), 0),
            matchingOccurrences: events.reduce((sum, event) => Math.min(Number.MAX_SAFE_INTEGER, sum + (event.series?.count ?? 1)), 0),
            truncated: events.length > offset + limit, persistence: this.persistence, persistenceError: this.persistenceError ? {...this.persistenceError} : undefined};
    }
    onChange(listener: () => void): () => void { this.listeners.add(listener); return () => {this.listeners.delete(listener);}; }
    async attach(fs: IFileSystem): Promise<void> {
        const started = Date.now();
        this.store = new DiagnosticStore(fs);
        try {
            const saved = await this.store.load(), pending = this.events;
            this.events = []; this.tracker = new DiagnosticSeriesTracker();
            this.entryLengths.clear(); this.serializedLength = 0;
            this.changes.clear();
            this.persistence = 'ready'; this.persistenceError = undefined;
            const old = new DiagnosticSeriesTracker();
            for (const event of saved) {
                this.changes.set(event.id, null);
                old.add(this.events, event, () => {});
            }
            for (const event of this.events) {
                event.series ??= initial(event);
                if (event.series.endedAt === undefined) {event.series.endedAt = event.series.lastAt; event.series.ending = 'restarted';}
                this.change(event);
            }
            for (const event of pending) this.tracker.add(this.events, event, (entry, removed) => this.change(entry,removed));
            const count = this.events.length;
            this.trim(); this.schedule();
            log.info('diagnostics.persist', {operationId: randomUUID(), stage: 'load', result: 'success', durationMs: Date.now() - started,
                readCount: saved.length, count: this.events.length, evicted: count - this.events.length});
        } catch (error) {this.persistence = 'unavailable'; this.storageFailure(error, 'load', started);}
    }
    endSource(match: Partial<Pick<DiagnosticEvent, 'projectId' | 'connectionId' | 'mountId' | 'profileId' | 'sessionId'>>, ending: 'changed' | 'recovered' | 'restarted' = 'changed'): void {
        this.tracker.close(this.events, match, Date.now(), ending, event => this.change(event));
        this.trim(); this.notify(); this.schedule();
    }
    async dispose(): Promise<void> {
        if (this.closed) return;
        this.endSource({}, 'restarted'); await this.flush(); this.closed = true; this.listeners.clear();
    }
    async flush(): Promise<void> { do {this.schedule(); await this.pending;} while (this.pending); }
    private schedule(batched = false): void {
        if (this.closed || !this.store || this.persistence !== 'ready') return;
        // Only explicit telemetry batches and repeat counters share this fixed deadline.
        if (batched && !this.dirty) {
            this.repeatTimer ??= setTimeout(() => this.schedule(), repeatWriteWindowMs);
            return;
        }
        clearTimeout(this.repeatTimer); this.repeatTimer = undefined;
        this.dirty = true;
        if (this.pending) return;
        this.pending = Promise.resolve().then(async () => {
            while (this.dirty) {
                this.dirty = false;
                const changes = this.changes; this.changes = new Map();
                const snapshot = this.events.slice(), started = Date.now();
                try {await this.store!.save(snapshot, changes);}
                catch (error) {this.persistence = 'unavailable'; this.storageFailure(error, 'write', started); break;}
            }
        }).finally(() => {this.pending = undefined; if (this.dirty) this.schedule();});
    }
    private change(entry:DiagnosticEvent,removed=false):void {
        const raw=removed?null:JSON.stringify(entry);
        this.serializedLength+=(raw?.length??0)-(this.entryLengths.get(entry.id)??0);
        if(raw===null)this.entryLengths.delete(entry.id);
        else this.entryLengths.set(entry.id,raw.length);
        if(this.persistence!=='unavailable')this.changes.set(entry.id,raw);
    }
    private trim(): void {
        while (this.events.length > maxEntries || (this.serializedLength+Math.max(0,this.events.length-1)+2)*2 > maxBytes) {
            const removed = this.events.shift()!; this.tracker.remove(removed); this.change(removed,true);
        }
    }
    private notify(): void { for (const listener of this.listeners) {try {listener();} catch { /* Observers cannot break an operation. */ }} }
    private storageFailure(error: unknown, stage: 'load' | 'write', started: number): void {
        const raw = (error as {code?: unknown})?.code;
        const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : error instanceof SyntaxError ? 'DIAGNOSTIC_FORMAT_INVALID' : 'DIAGNOSTIC_STORAGE_UNAVAILABLE';
        clearTimeout(this.repeatTimer); this.repeatTimer = undefined;
        this.changes.clear();
        this.persistenceError = {stage, code};
        console.warn('[ApplicationDiagnostic]', {operation: 'diagnostics.persist', operationId: randomUUID(), stage, result: 'failure', code, durationMs: Date.now() - started});
        this.notify();
    }
}

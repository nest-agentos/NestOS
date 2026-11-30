import {lstat, open} from 'node:fs/promises';
import path from 'node:path';
import {diagnosticContext} from '@nestos/common';
import type {AuditPort} from '../logging/audit-log';
import {FSError} from '@nestos/vfs-core';
import type {GlobalModelAccess, GlobalModelRequest, GlobalModelTicket} from '@nestos/kernel-adapters/llm/core';

type Statement = {get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown};
type Database = {exec(sql: string): void; prepare(sql: string): Statement; close(): void};
type State = 'reserved' | 'unknown' | 'settled';
interface Policy {revision: number; allowedConnectionIds: string[] | null; monthlyTokens: number | null}
interface Totals {settled: number; reserved: number; unknown: number}
interface Attempt {period: string; amount: number; state: State; connection_id: string; model: string; request_id: string}
const basePolicy = {revision: 0, allowedConnectionIds: null, monthlyTokens: null};
const emptyTotals = {settled: 0, reserved: 0, unknown: 0};
const monthOf = (now: Date) => now.toISOString().slice(0, 7);

export class GlobalModelBudgets {
    private readonly policies = new Map<string, Policy>();
    private readonly listeners = new Map<string, Set<() => void>>();
    private readonly statements = new Map<string, Statement>();
    private constructor(private readonly db: Database) {}

    static async open(directory: string) {
        const sqliteModule = 'node:sqlite';
        const {DatabaseSync} = await import(sqliteModule) as {DatabaseSync: new (file: string) => Database};
        const file = path.join(directory, 'global-model-budgets.sqlite');
        await ensurePrivateFile(file);
        const db = new DatabaseSync(file);
        try {
            db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
            db.exec(schema);
            const meter = new GlobalModelBudgets(db);
            meter.restore();
            return meter;
        } catch (error) {db.close(); throw error;}
    }

    readonly close = () => {this.listeners.clear(); this.db.close();};

    private restore() {
        this.transaction(() => {
            this.db.exec("UPDATE model_month SET unknown=unknown+reserved, reserved=0 WHERE reserved>0;");
            this.db.exec("UPDATE model_attempt SET state='unknown' WHERE state='reserved';");
        });
        for (const row of this.statement('SELECT user_id, revision, allowed_ids, maximum FROM model_policy').all() as PolicyRow[])
            this.policies.set(row.user_id, {revision: row.revision, allowedConnectionIds: JSON.parse(row.allowed_ids), monthlyTokens: row.maximum});
    }

    forUser(userId: string, enrolled: () => Promise<string[]>, audit?: AuditPort): GlobalModelAccess {
        return {
            canUse: id => this.canUse(userId, id),
            subscribe: listener => this.subscribe(userId, listener),
            admit: async request => {
                const started = performance.now(), context = diagnosticContext();
                const report = (result: string, code?: string) => audit?.write({...context, userId, event: 'model.global.admission',
                    operation: 'model.global.admission', operationId: request.requestId, stage: 'authorize-and-reserve',
                    result, code, durationMs: Math.round(performance.now() - started)});
                try {
                    if (!(await enrolled()).includes(userId)) throw denied('MODEL_ACCOUNT_INACTIVE', 'Model account is no longer enrolled');
                    const ticket = this.admit(userId, request);
                    report(ticket ? 'reserved' : 'allowed');
                    return ticket;
                } catch (error) {report('failure', admissionCode(error)); throw error;}
            },
        };
    }

    overview(userId: string, administrator = false, now = new Date()) {
        const period = monthOf(now), policy = this.policy(userId), totals = this.totals(userId, period);
        const unresolved = administrator ? (this.statement("SELECT request_id, period, amount, connection_id, model FROM model_attempt WHERE user_id=? AND state='unknown' ORDER BY period DESC, rowid DESC LIMIT 100")
            .all(userId) as Attempt[]).map(row => ({requestId: row.request_id, period: row.period, reserved: row.amount, connectionId: row.connection_id, model: row.model})) : undefined;
        return {userId, ...policy, period, ...totals,
            remaining: policy.monthlyTokens === null ? null : Math.max(0, policy.monthlyTokens - totaled(totals)), unresolved};
    }

    save(userId: string, next: Omit<Policy, 'revision'>, expectedRevision: number) {
        const before = this.policy(userId);
        if (before.revision !== expectedRevision) throw new FSError('ECONFLICT', 'Model policy changed; reload before editing');
        const policy = {...next, revision: expectedRevision + 1};
        this.statement('INSERT INTO model_policy VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision, allowed_ids=excluded.allowed_ids, maximum=excluded.maximum')
            .run(userId, policy.revision, JSON.stringify(policy.allowedConnectionIds), policy.monthlyTokens);
        this.policies.set(userId, policy);
        for (const listener of this.listeners.get(userId) ?? []) listener();
        return this.overview(userId, true);
    }

    reconcile(userId: string, requestId: string, actual: number) {
        this.transaction(() => {
            const row = this.attempt(userId, requestId);
            if (!row || row.state !== 'unknown') throw new FSError('ECONFLICT', 'Only unresolved model usage can be reconciled');
            this.finish(userId, requestId, row, 'settled', actual);
        });
        return this.overview(userId, true);
    }

    private canUse(userId: string, connectionId: string): boolean {
        const ids = this.policy(userId).allowedConnectionIds;
        return ids === null || ids.includes(connectionId);
    }
    private policy(userId: string): Policy {return this.policies.get(userId) ?? basePolicy;}
    private subscribe(userId: string, listener: () => void) {
        if (!this.listeners.has(userId)) this.listeners.set(userId, new Set());
        this.listeners.get(userId)!.add(listener);
        return () => {
            const listeners = this.listeners.get(userId);
            listeners?.delete(listener);
            if (!listeners?.size) this.listeners.delete(userId);
        };
    }

    private admit(userId: string, request: GlobalModelRequest): GlobalModelTicket | undefined {
        if (!this.canUse(userId, request.connectionId)) throw denied('MODEL_CONNECTION_NOT_GRANTED', 'This platform model connection is not allowed');
        const limit = this.policy(userId).monthlyTokens;
        if (limit === null) {
            if (this.policies.has(userId) && this.attempt(userId, request.requestId))
                throw new FSError('ECONFLICT', 'This model request already has a usage receipt');
            return;
        }
        if (!request.estimate) throw new FSError('ECAPABILITY', 'This platform operation cannot be metered in tokens; select a personal connection');
        const amount = request.estimate(), period = monthOf(new Date()), {requestId} = request;
        this.transaction(() => {
            if (this.attempt(userId, requestId)) throw new FSError('ECONFLICT', 'This model request already has a usage receipt');
            if (amount > limit - totaled(this.totals(userId, period)))
                throw denied('MODEL_MONTHLY_QUOTA_EXCEEDED', 'Monthly platform model token budget exceeded; select a personal connection');
            this.statement("INSERT INTO model_attempt (user_id, request_id, period, connection_id, model, amount, state) VALUES (?, ?, ?, ?, ?, ?, 'reserved')")
                .run(userId, requestId, period, request.connectionId, request.model, amount);
            this.changeTotals(userId, period, {settled: 0, reserved: amount, unknown: 0});
        });
        return {
            settle: async actual => this.complete(userId, requestId, 'settled', actual),
            unknown: async () => this.complete(userId, requestId, 'unknown'),
            release: async () => this.complete(userId, requestId, 'released'),
        };
    }

    private complete(userId: string, requestId: string, outcome: 'settled' | 'unknown' | 'released', actual = 0) {
        this.transaction(() => {
            const row = this.attempt(userId, requestId);
            if (row?.state === 'reserved') this.finish(userId, requestId, row, outcome, actual);
        });
    }

    private finish(userId: string, requestId: string, row: Attempt, outcome: 'settled' | 'unknown' | 'released', actual: number) {
        const {state, amount, period} = row;
        this.changeTotals(userId, period, {settled: actual, reserved: state === 'reserved' ? -amount : 0,
            unknown: outcome === 'unknown' ? amount : state === 'unknown' ? -amount : 0});
        if (outcome === 'released') this.statement('DELETE FROM model_attempt WHERE user_id=? AND request_id=?').run(userId, requestId);
        else this.statement('UPDATE model_attempt SET state=?, actual=? WHERE user_id=? AND request_id=?')
            .run(outcome, outcome === 'settled' ? actual : null, userId, requestId);
    }
    private changeTotals(userId: string, period: string, delta: Totals) {
        this.statement(`INSERT INTO model_month (user_id, period, settled, reserved, unknown) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, period) DO UPDATE SET settled=settled+excluded.settled, reserved=reserved+excluded.reserved, unknown=unknown+excluded.unknown`)
            .run(userId, period, delta.settled, delta.reserved, delta.unknown);
    }
    private totals(userId: string, period: string): Totals {
        return this.statement('SELECT settled, reserved, unknown FROM model_month WHERE user_id=? AND period=?').get(userId, period) as Totals | undefined ?? emptyTotals;
    }
    private attempt(userId: string, id: string): Attempt | undefined {
        return this.statement('SELECT period, amount, state FROM model_attempt WHERE user_id=? AND request_id=?').get(userId, id) as Attempt | undefined;
    }
    private transaction<T>(run: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {const value = run(); this.db.exec('COMMIT'); return value;}
        catch (error) {this.db.exec('ROLLBACK'); throw error;}
    }
    private statement(sql: string): Statement {
        const entry = this.statements.get(sql) ?? this.db.prepare(sql);
        this.statements.set(sql, entry);
        return entry;
    }
}

async function ensurePrivateFile(file: string): Promise<void> {
    try {await (await open(file, 'wx', 0o600)).close();}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
    const info = await lstat(file);
    if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())))
        throw new FSError('EACCES', 'Global model budget storage must be private');
}

function denied(remoteCode: string, message: string) {
    return Object.assign(new FSError('EACCES', message), {remoteCode});
}
function admissionCode(error: unknown): string {
    const details = error as {remoteCode?: unknown; code?: unknown}, code = details.remoteCode ?? details.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'MODEL_ADMISSION_FAILED';
}

function totaled(totals: Totals): number {return totals.settled + totals.reserved + totals.unknown;}
interface PolicyRow {user_id: string; revision: number; allowed_ids: string; maximum: number | null}
const schema = `
CREATE TABLE IF NOT EXISTS model_policy (user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, allowed_ids TEXT NOT NULL, maximum INTEGER);
CREATE TABLE IF NOT EXISTS model_month (user_id TEXT NOT NULL, period TEXT NOT NULL, settled INTEGER NOT NULL, reserved INTEGER NOT NULL,
    unknown INTEGER NOT NULL, PRIMARY KEY (user_id, period));
CREATE TABLE IF NOT EXISTS model_attempt (user_id TEXT NOT NULL, request_id TEXT NOT NULL, period TEXT NOT NULL, connection_id TEXT NOT NULL,
    model TEXT NOT NULL, amount INTEGER NOT NULL, state TEXT NOT NULL, actual INTEGER, PRIMARY KEY (user_id, request_id));
CREATE INDEX IF NOT EXISTS model_attempt_status ON model_attempt(user_id, state, period);
`;

import {lstat, open} from 'node:fs/promises';
import path from 'node:path';
import {diagnosticContext} from '@nestos/common';
import type {AuditPort} from '../logging/audit-log';
import {FSError} from '@nestos/vfs-core';
import type {GlobalModelAccess, GlobalModelRequest, GlobalModelTicket, GlobalModelRates} from '@nestos/kernel-adapters/llm/core';
import {HarnessModelBudgets, harnessBudgetSchema} from './harness-model-budgets';

type UsageDetail = {sessionId: string; providerId: string; modelId: string};
type Statement = {get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown};
type Database = {exec(sql: string): void; prepare(sql: string): Statement; close(): void};
type State = 'reserved' | 'unknown' | 'settled';
type Outcome = 'settled' | 'unknown' | 'released';
type ResolveRates = (providerId: string, modelId: string) => Promise<GlobalModelRates | undefined>;
interface Policy {revision: number; allowedConnectionIds: string[] | null; monthlyTokens: number | null; monthlyUsdMicros: number | null}
interface Totals {settled: number; reserved: number; unknown: number}
interface Attempt {period: string; amount: number; state: State; connection_id: string; model: string; request_id: string; amount_micros: number | null}
const basePolicy = {revision: 0, allowedConnectionIds: null, monthlyTokens: null, monthlyUsdMicros: null};
const emptyTotals = {settled: 0, reserved: 0, unknown: 0};
const monthOf = (now: Date) => now.toISOString().slice(0, 7);

export class GlobalModelBudgets {
    private readonly policies = new Map<string, Policy>();
    private readonly listeners = new Map<string, Set<() => void>>();
    private readonly statements = new Map<string, Statement>();
    readonly harnesses = new HarnessModelBudgets(sql => this.statement(sql), action => this.transaction(action));
    private constructor(private readonly db: Database) {}

    static async open(directory: string) {
        const sqliteModule = 'node:sqlite';
        const {DatabaseSync} = await import(sqliteModule) as {DatabaseSync: new (file: string) => Database};
        const file = path.join(directory, 'global-model-budgets.sqlite');
        await ensurePrivateFile(file);
        const db = new DatabaseSync(file);
        try {
            db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
            db.exec(schema + harnessBudgetSchema);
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
            this.db.exec("UPDATE model_cost_month SET unknown=unknown+reserved, reserved=0 WHERE reserved>0;");
        });
        for (const row of this.statement(`SELECT p.user_id, p.revision, p.allowed_ids, p.maximum, c.maximum AS maximum_micros
            FROM model_policy p LEFT JOIN model_cost_policy c ON c.user_id=p.user_id`).all() as PolicyRow[])
            this.policies.set(row.user_id, {revision: row.revision, allowedConnectionIds: JSON.parse(row.allowed_ids),
                monthlyTokens: row.maximum, monthlyUsdMicros: row.maximum_micros});
    }

    forUser(userId: string, enrolled: () => Promise<string[]>, audit?: AuditPort, resolveRates?: ResolveRates): GlobalModelAccess {
        return {
            recordUsage: (requestId, tokens, micros, detail) => this.recordUsage(userId, requestId, tokens, micros, detail),
            canUse: id => this.canUse(userId, id),
            subscribe: listener => this.subscribe(userId, listener),
            admit: async request => {
                const started = performance.now(), context = diagnosticContext();
                const report = (result: string, code?: string) => audit?.write({...context, userId, event: 'model.global.admission',
                    operation: 'model.global.admission', operationId: request.requestId, stage: 'authorize-and-reserve',
                    result, code, durationMs: Math.round(performance.now() - started)});
                try {
                    if (!(await enrolled()).includes(userId)) throw denied('MODEL_ACCOUNT_INACTIVE', 'Model account is no longer enrolled');
                    const limit = this.policy(userId).monthlyUsdMicros;
                    const rates = limit !== null && limit > 0 && request.providerId && request.estimate
                        ? await resolveRates?.(request.providerId, request.model) : undefined;
                    const ticket = this.admit(userId, request, rates, audit);
                    report(ticket ? 'reserved' : 'allowed');
                    return ticket;
                } catch (error) {report('failure', admissionCode(error)); throw error;}
            },
        };
    }

    // Observations are isolated from quota holds. Enabling a limit cannot charge earlier unrestricted calls.
    private recordUsage(userId: string, requestId: string, tokens: number, micros?: number, detail?: UsageDetail) {
        if (!Number.isSafeInteger(tokens) || tokens < 0 || (micros !== undefined && (!Number.isSafeInteger(micros) || micros < 0)))
            throw new FSError('EINVAL', 'Invalid model usage');
        const now = new Date();
        const period = this.attempt(userId, requestId)?.period ?? monthOf(now);
        this.transaction(() => {
            const inserted = this.statement(`INSERT INTO model_usage_receipt (user_id, request_id, period, tokens, micros)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, request_id) DO NOTHING RETURNING 1`)
                .get(userId, requestId, period, tokens, micros ?? null);
            if (inserted && detail) this.statement('INSERT INTO model_usage_detail VALUES (?, ?, ?, ?, ?, ?)')
                .run(userId, requestId, now.toISOString().slice(0, 10), detail.sessionId, detail.providerId, detail.modelId);
        });
    }

    usagePage(userId: string, from: string, to: string, offset: number) {
        const rows = this.statement(`SELECT day, session_id AS sessionId, provider_id AS providerId, model_id AS modelId,
            SUM(tokens) AS tokens, COUNT(*) AS requests, COALESCE(SUM(micros),0) AS usdMicros, COUNT(*)-COUNT(micros) AS unpriced
            FROM model_usage_detail JOIN model_usage_receipt USING(user_id, request_id)
            WHERE user_id=? AND day BETWEEN ? AND ?
            GROUP BY day, session_id, provider_id, model_id ORDER BY day DESC, session_id, provider_id, model_id
            LIMIT 101 OFFSET ?`).all(userId, from, to, offset);
        return {userId, rows: rows.slice(0, 100), more: rows.length > 100};
    }

    private monthlyUsage(period: string, userId?: string) {
        const query = `SELECT user_id, COUNT(*) AS requests, SUM(tokens) AS tokens, COALESCE(SUM(micros),0) AS usdMicros,
            COUNT(*) - COUNT(micros) AS unpriced FROM model_usage_receipt WHERE period=?`;
        const rows = (userId === undefined ? this.statement(query + ' GROUP BY user_id').all(period)
            : this.statement(query + ' AND user_id=? GROUP BY user_id').all(period, userId)) as UsageRow[];
        return new Map(rows.map(({user_id, ...value}) => [user_id, value]));
    }

    summaries(users: string[], now = new Date()) {
        const period = monthOf(now), usage = this.monthlyUsage(period);
        const totals = (table: 'model_month' | 'model_cost_month') => {
            const rows = this.statement(`SELECT user_id, settled, reserved, unknown FROM ${table} WHERE period=?`)
                .all(period) as Array<Totals & {user_id: string}>;
            return new Map(rows.map(row => [row.user_id, row]));
        };
        const tokens = totals('model_month'), costs = totals('model_cost_month');
        return users.map(userId => {
            const policy = this.policy(userId);
            return {userId, period, usage: usage.get(userId), monthlyTokens: policy.monthlyTokens, monthlyUsdMicros: policy.monthlyUsdMicros,
                remaining: remaining(policy.monthlyTokens, tokens.get(userId) ?? emptyTotals),
                remainingUsdMicros: remaining(policy.monthlyUsdMicros, costs.get(userId) ?? emptyTotals)};
        });
    }

    overview(userId: string, administrator = false, now = new Date()) {
        const period = monthOf(now), policy = this.policy(userId), totals = this.totals(userId, period);
        const costs = this.costTotals(userId, period);
        const unresolved = administrator ? this.unresolved(userId) : undefined;
        const usage = this.monthlyUsage(period, userId).get(userId);
        return {userId, ...policy, period, usage, ...totals, remaining: remaining(policy.monthlyTokens, totals),
            usdMicros: {...costs, remaining: remaining(policy.monthlyUsdMicros, costs)}, unresolved};
    }

    private unresolved(userId: string) {
        return (this.statement(`SELECT a.request_id, a.period, a.amount, a.connection_id, a.model, c.amount AS amount_micros
            FROM model_attempt a LEFT JOIN model_cost_attempt c ON c.user_id=a.user_id AND c.request_id=a.request_id
            WHERE a.user_id=? AND a.state='unknown' ORDER BY a.period DESC, a.rowid DESC LIMIT 100`).all(userId) as Attempt[])
            .map(row => ({requestId: row.request_id, period: row.period, reserved: row.amount, connectionId: row.connection_id,
                model: row.model, reservedUsdMicros: row.amount_micros}));
    }

    save(userId: string, next: Pick<Policy, 'allowedConnectionIds' | 'monthlyTokens'> & Partial<Pick<Policy, 'monthlyUsdMicros'>>, expectedRevision: number) {
        const before = this.policy(userId);
        if (before.revision !== expectedRevision) throw new FSError('ECONFLICT', 'Model policy changed; reload before editing');
        const policy = {...before, ...next, revision: expectedRevision + 1};
        this.transaction(() => {
            this.statement(`INSERT INTO model_policy VALUES (?, ?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision, allowed_ids=excluded.allowed_ids, maximum=excluded.maximum`)
                .run(userId, policy.revision, JSON.stringify(policy.allowedConnectionIds), policy.monthlyTokens);
            this.statement(`INSERT INTO model_cost_policy VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET maximum=excluded.maximum`)
                .run(userId, policy.monthlyUsdMicros);
        });
        this.policies.set(userId, policy);
        for (const listener of this.listeners.get(userId) ?? []) listener();
        return this.overview(userId, true);
    }

    reconcile(userId: string, requestId: string, actual: number, actualMicros?: number) {
        this.transaction(() => {
            const row = this.attempt(userId, requestId);
            if (!row || row.state !== 'unknown') throw new FSError('ECONFLICT', 'Only unresolved model usage can be reconciled');
            if (row.amount_micros !== null && actualMicros === undefined)
                throw new FSError('EINVAL', 'Reconciliation requires a verified USD amount');
            this.finish(userId, requestId, row, 'settled', actual, actualMicros);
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

    private admit(userId: string, request: GlobalModelRequest, rates?: GlobalModelRates, audit?: AuditPort): GlobalModelTicket | undefined {
        if (!this.canUse(userId, request.connectionId)) throw denied('MODEL_CONNECTION_NOT_GRANTED', 'This platform model connection is not allowed');
        const {monthlyTokens, monthlyUsdMicros} = this.policy(userId);
        if (monthlyTokens === null && monthlyUsdMicros === null) {
            if (this.policies.has(userId) && this.attempt(userId, request.requestId))
                throw new FSError('ECONFLICT', 'This model request already has a usage receipt');
            return;
        }
        if (monthlyUsdMicros === 0) throw monthlyCostExceeded();
        const amounts = meteredAmounts(request, monthlyUsdMicros, rates);
        this.reserve(userId, request, amounts, monthlyTokens, monthlyUsdMicros);
        const complete = async (outcome: Outcome, actual?: number, micros?: number) =>
            this.complete(userId, request.requestId, outcome, audit, actual, micros);
        return {
            settle: (actual, micros) => complete(amounts.micros !== undefined && micros === undefined ? 'unknown' : 'settled', actual, micros),
            unknown: () => complete('unknown'),
            release: () => complete('released'),
        };
    }

    private reserve(userId: string, request: GlobalModelRequest, {tokens, micros}: {tokens: number; micros?: number},
        tokenLimit: number | null, usdLimit: number | null) {
        const period = monthOf(new Date()), {requestId} = request;
        this.transaction(() => {
            if (this.attempt(userId, requestId)) throw new FSError('ECONFLICT', 'This model request already has a usage receipt');
            if (tokenLimit !== null && tokens > tokenLimit - totaled(this.totals(userId, period)))
                throw denied('MODEL_MONTHLY_QUOTA_EXCEEDED', 'Monthly platform model token budget exceeded; select a personal connection');
            if (usdLimit !== null && micros !== undefined && micros > usdLimit - totaled(this.costTotals(userId, period)))
                throw monthlyCostExceeded();
            this.statement("INSERT INTO model_attempt (user_id, request_id, period, connection_id, model, amount, state) VALUES (?, ?, ?, ?, ?, ?, 'reserved')")
                .run(userId, requestId, period, request.connectionId, request.model, tokens);
            this.changeTotals('model_month', userId, period, {settled: 0, reserved: tokens, unknown: 0});
            if (micros !== undefined) {
                this.statement('INSERT INTO model_cost_attempt (user_id, request_id, amount) VALUES (?, ?, ?)').run(userId, requestId, micros);
                this.changeTotals('model_cost_month', userId, period, {settled: 0, reserved: micros, unknown: 0});
            }
        });
    }

    private complete(userId: string, requestId: string, outcome: Outcome, audit: AuditPort | undefined, actual = 0, micros = 0) {
        const started = performance.now(), operation = 'model.global.settlement';
        const report = (result: string, code?: string) => audit?.write({...diagnosticContext(), event: operation, operation,
            userId, operationId: requestId, stage: 'usage-receipt', result, code, durationMs: Math.round(performance.now() - started)});
        try {
            const finished = this.transaction(() => {
                const row = this.attempt(userId, requestId);
                if (row?.state !== 'reserved') return false;
                this.finish(userId, requestId, row, outcome, actual, micros);
                return true;
            });
            if (finished) report(outcome, outcome === 'unknown' ? 'MODEL_USAGE_UNRESOLVED' : undefined);
        } catch (error) {report('failure', admissionCode(error, 'MODEL_SETTLEMENT_FAILED')); throw error;}
    }

    private finish(userId: string, requestId: string, row: Attempt, outcome: Outcome, actual: number, micros = 0) {
        this.changeTotals('model_month', userId, row.period, delta(row.state, row.amount, outcome, actual));
        if (row.amount_micros !== null) {
            this.changeTotals('model_cost_month', userId, row.period, delta(row.state, row.amount_micros, outcome, micros));
            if (outcome === 'released') this.statement('DELETE FROM model_cost_attempt WHERE user_id=? AND request_id=?').run(userId, requestId);
            else if (outcome === 'settled')
                this.statement('UPDATE model_cost_attempt SET actual=? WHERE user_id=? AND request_id=?').run(micros, userId, requestId);
        }
        if (outcome === 'released') this.statement('DELETE FROM model_attempt WHERE user_id=? AND request_id=?').run(userId, requestId);
        else this.statement('UPDATE model_attempt SET state=?, actual=? WHERE user_id=? AND request_id=?')
            .run(outcome, outcome === 'settled' ? actual : null, userId, requestId);
    }
    private changeTotals(table: 'model_month' | 'model_cost_month', userId: string, period: string, delta: Totals) {
        this.statement(`INSERT INTO ${table} (user_id, period, settled, reserved, unknown) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id, period) DO UPDATE SET settled=settled+excluded.settled, reserved=reserved+excluded.reserved, unknown=unknown+excluded.unknown`)
            .run(userId, period, delta.settled, delta.reserved, delta.unknown);
    }
    private totals(userId: string, period: string): Totals {
        return this.statement('SELECT settled, reserved, unknown FROM model_month WHERE user_id=? AND period=?').get(userId, period) as Totals | undefined ?? emptyTotals;
    }
    private costTotals(userId: string, period: string): Totals {
        return this.statement('SELECT settled, reserved, unknown FROM model_cost_month WHERE user_id=? AND period=?').get(userId, period) as Totals | undefined ?? emptyTotals;
    }
    private attempt(userId: string, id: string): Attempt | undefined {
        return this.statement(`SELECT a.period, a.amount, a.state, c.amount AS amount_micros
            FROM model_attempt a LEFT JOIN model_cost_attempt c ON c.user_id=a.user_id AND c.request_id=a.request_id
            WHERE a.user_id=? AND a.request_id=?`).get(userId, id) as Attempt | undefined;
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
function monthlyCostExceeded() {
    return denied('MODEL_MONTHLY_COST_EXCEEDED', 'Monthly platform model USD budget exceeded; select a personal connection');
}
function admissionCode(error: unknown, fallback = 'MODEL_ADMISSION_FAILED'): string {
    const details = error as {remoteCode?: unknown; code?: unknown}, code = details.remoteCode ?? details.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}

function totaled(totals: Totals): number {return totals.settled + totals.reserved + totals.unknown;}
function remaining(limit: number | null, totals: Totals): number | null {
    return limit === null ? null : Math.max(0, limit - totaled(totals));
}

function delta(state: State, amount: number, outcome: Outcome, actual: number): Totals {
    return {settled: outcome === 'settled' ? actual : 0, reserved: state === 'reserved' ? -amount : 0,
        unknown: outcome === 'unknown' ? amount : state === 'unknown' ? -amount : 0};
}

function meteredAmounts(request: GlobalModelRequest, usdLimit: number | null, rates?: GlobalModelRates) {
    if (!request.estimate) throw new FSError('ECAPABILITY', 'This platform operation cannot be metered; select a personal connection');
    const estimate = request.estimate(usdLimit === null ? undefined : rates);
    const tokens = typeof estimate === 'number' ? estimate : estimate.tokens;
    if (!Number.isSafeInteger(tokens) || tokens < 1) throw new FSError('EINVAL', 'Invalid model token reservation');
    const micros = usdLimit === null || typeof estimate === 'number' ? undefined : estimate.usdMicros;
    if (usdLimit !== null && micros === undefined)
        throw denied('MODEL_COST_PRICE_UNAVAILABLE', 'Model-specific pricing is unavailable; select a priced or personal connection');
    if (micros !== undefined && (!Number.isSafeInteger(micros) || micros < 0))
        throw new FSError('EINVAL', 'Invalid model cost reservation');
    return {tokens, micros};
}

interface UsageRow {user_id: string; requests: number; tokens: number; usdMicros: number; unpriced: number}
interface PolicyRow {user_id: string; revision: number; allowed_ids: string; maximum: number | null; maximum_micros: number | null}
const schema = `
CREATE TABLE IF NOT EXISTS model_usage_receipt (user_id TEXT NOT NULL, request_id TEXT NOT NULL, period TEXT NOT NULL,
    tokens INTEGER NOT NULL, micros INTEGER, PRIMARY KEY (user_id, request_id));
CREATE TABLE IF NOT EXISTS model_usage_detail (user_id TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL,
    session_id TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, PRIMARY KEY (user_id, request_id));
CREATE INDEX IF NOT EXISTS model_usage_day ON model_usage_detail(user_id, day DESC, session_id, provider_id, model_id);
CREATE INDEX IF NOT EXISTS model_usage_period ON model_usage_receipt(period, user_id);
CREATE TABLE IF NOT EXISTS model_policy (user_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, allowed_ids TEXT NOT NULL, maximum INTEGER);
CREATE TABLE IF NOT EXISTS model_month (user_id TEXT NOT NULL, period TEXT NOT NULL, settled INTEGER NOT NULL, reserved INTEGER NOT NULL,
    unknown INTEGER NOT NULL, PRIMARY KEY (user_id, period));
CREATE TABLE IF NOT EXISTS model_attempt (user_id TEXT NOT NULL, request_id TEXT NOT NULL, period TEXT NOT NULL, connection_id TEXT NOT NULL,
    model TEXT NOT NULL, amount INTEGER NOT NULL, state TEXT NOT NULL, actual INTEGER, PRIMARY KEY (user_id, request_id));
CREATE INDEX IF NOT EXISTS model_attempt_status ON model_attempt(user_id, state, period);
CREATE TABLE IF NOT EXISTS model_cost_policy (user_id TEXT PRIMARY KEY, maximum INTEGER);
CREATE TABLE IF NOT EXISTS model_cost_month (user_id TEXT NOT NULL, period TEXT NOT NULL, settled INTEGER NOT NULL,
    reserved INTEGER NOT NULL, unknown INTEGER NOT NULL, PRIMARY KEY (user_id, period));
CREATE TABLE IF NOT EXISTS model_cost_attempt (user_id TEXT NOT NULL, request_id TEXT NOT NULL,
    amount INTEGER NOT NULL, actual INTEGER, PRIMARY KEY (user_id, request_id));
`;

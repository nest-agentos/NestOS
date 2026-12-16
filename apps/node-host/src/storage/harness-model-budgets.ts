import {FSError} from '@nestos/vfs-core';

export const billedHarnesses = ['codex', 'claude', 'agy'] as const;
export type BilledHarness = typeof billedHarnesses[number];
export interface HarnessBudgetScope {userId: string; vmId: string; harness: BilledHarness}
export function billedHarnessForProfile(userId: string, profileId: string): BilledHarness | undefined {
    return billedHarnesses.find(harness => profileId === harness || profileId === `${userId}-${harness}`);
}
interface Policy {revision: number; maximum: number | null}
interface Month {settled: number; locked: number}
type Statement = {get(...params: unknown[]): unknown; run(...params: unknown[]): unknown; all(...params: unknown[]): unknown[]};
type Transaction = <T>(action: () => T) => T;
const defaultPolicy: Policy = {revision: 0, maximum: null};
const defaultMonth: Month = {settled: 0, locked: 0};

export class HarnessModelBudgets {
    constructor(private readonly statement: (sql: string) => Statement, private readonly transaction: Transaction) {}

    summaries(targets: Array<{userId:string; vmId:string}>, now: Date) {
        if (!targets.length) return [];
        const period = monthOf(now);
        return this.statement(`WITH targets AS (
            SELECT json_extract(value,'$.userId') AS user_id, json_extract(value,'$.vmId') AS vm_id FROM json_each(?)
        ), scopes AS (SELECT user_id, vm_id, value AS harness FROM targets CROSS JOIN json_each(?))
        SELECT s.user_id AS userId, s.vm_id AS vmId, s.harness, p.maximum AS monthlyUsdMicros,
            COALESCE(m.settled,0) AS settledUsdMicros, MAX(0,p.maximum-COALESCE(m.settled,0)) AS remainingUsdMicros,
            CASE WHEN m.locked=1 OR p.maximum=0 THEN 1 ELSE 0 END AS blocked,
            EXISTS(SELECT 1 FROM harness_cost_receipt r WHERE r.user_id=s.user_id AND r.vm_id=s.vm_id
                AND r.harness=s.harness AND r.period=?) AS hasReceipt
        FROM scopes s LEFT JOIN harness_cost_policy p USING(user_id, vm_id, harness)
        LEFT JOIN harness_cost_month m ON m.user_id=s.user_id AND m.vm_id=s.vm_id AND m.harness=s.harness AND m.period=?
        ORDER BY s.user_id, s.vm_id, s.harness`).all(JSON.stringify(targets), JSON.stringify(billedHarnesses), period, period);
    }

    overview(scope: HarnessBudgetScope, now = new Date()) {
        const period = monthOf(now), policy = this.policy(scope), month = this.month(scope, period);
        const locked = !!month.locked || policy.maximum === 0;
        return {...scope, period, revision: policy.revision, monthlyUsdMicros: policy.maximum,
            settledUsdMicros: month.settled, remainingUsdMicros: policy.maximum === null ? null : Math.max(0, policy.maximum - month.settled),
            blockedUntil: locked ? nextMonth(now) : null};
    }

    save(scope: HarnessBudgetScope, maximum: number | null, expectedRevision: number, now = new Date()) {
        return this.transaction(() => {
            const policy = this.policy(scope);
            if (policy.revision !== expectedRevision) throw new FSError('ECONFLICT', 'Reload the harness budget before saving');
            this.statement(`INSERT INTO harness_cost_policy VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (user_id, vm_id, harness) DO UPDATE SET revision=excluded.revision, maximum=excluded.maximum`)
                .run(...keys(scope), policy.revision + 1, maximum);
            const period = monthOf(now);
            this.recordMonth(scope, period, this.month(scope, period).settled, maximum);
            return this.overview(scope, now);
        });
    }

    settle(scope: HarnessBudgetScope, receiptId: string, period: string, micros: number, now = new Date()) {
        return this.transaction(() => {
            const current = monthOf(now);
            if (period > current) throw new FSError('EINVAL', 'Harness usage cannot be posted to a future month');
            const previous = this.statement(`SELECT period, amount FROM harness_cost_receipt
                WHERE user_id=? AND vm_id=? AND harness=? AND receipt_id=?`).get(...keys(scope), receiptId) as {period: string; amount: number} | undefined;
            if (previous) {
                if (previous.period !== period || previous.amount !== micros) throw new FSError('ECONFLICT', 'Harness usage receipt already has a different value');
                return this.overview(scope, now);
            }
            const settled = this.month(scope, period).settled + micros;
            if (!Number.isSafeInteger(settled)) throw new FSError('EINVAL', 'Harness usage exceeds the supported range');
            this.statement('INSERT INTO harness_cost_receipt VALUES (?, ?, ?, ?, ?, ?)').run(...keys(scope), receiptId, period, micros);
            this.recordMonth(scope, period, settled, period === current ? this.policy(scope).maximum : null);
            return this.overview(scope, now);
        });
    }

    require(scope: HarnessBudgetScope): void {
        const {blockedUntil} = this.overview(scope);
        if (blockedUntil) throw Object.assign(new FSError('EACCES', 'Harness monthly budget exhausted. Available again at ' + blockedUntil),
            {remoteCode: 'HARNESS_MONTHLY_COST_EXCEEDED'});
    }

    blocked(now = new Date()): Array<HarnessBudgetScope & {period: string}> {
        return this.statement(`SELECT user_id AS userId, vm_id AS vmId, harness, period
            FROM harness_cost_month WHERE period=? AND locked=1`).all(monthOf(now)) as Array<HarnessBudgetScope & {period: string}>;
    }

    private policy(scope: HarnessBudgetScope): Policy {
        return this.statement('SELECT revision, maximum FROM harness_cost_policy WHERE user_id=? AND vm_id=? AND harness=?')
            .get(...keys(scope)) as Policy | undefined ?? defaultPolicy;
    }

    private month(scope: HarnessBudgetScope, period: string): Month {
        return this.statement('SELECT settled, locked FROM harness_cost_month WHERE user_id=? AND vm_id=? AND harness=? AND period=?')
            .get(...keys(scope), period) as Month | undefined ?? defaultMonth;
    }

    private recordMonth(scope: HarnessBudgetScope, period: string, settled: number, maximum: number | null): void {
        this.statement(`INSERT INTO harness_cost_month VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, vm_id, harness, period)
            DO UPDATE SET settled=excluded.settled, locked=MAX(harness_cost_month.locked, excluded.locked)`)
            .run(...keys(scope), period, settled, Number(maximum !== null && settled >= maximum));
    }
}

const keys = (scope: HarnessBudgetScope) => [scope.userId, scope.vmId, scope.harness];
const monthOf = (now: Date) => now.toISOString().slice(0, 7);
const nextMonth = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();

export const harnessBudgetSchema = `
CREATE TABLE IF NOT EXISTS harness_cost_policy (
    user_id TEXT NOT NULL, vm_id TEXT NOT NULL, harness TEXT NOT NULL, revision INTEGER NOT NULL, maximum INTEGER,
    PRIMARY KEY (user_id, vm_id, harness)
);
CREATE TABLE IF NOT EXISTS harness_cost_month (
    user_id TEXT NOT NULL, vm_id TEXT NOT NULL, harness TEXT NOT NULL, period TEXT NOT NULL, settled INTEGER NOT NULL,
    locked INTEGER NOT NULL, PRIMARY KEY (user_id, vm_id, harness, period)
);
CREATE TABLE IF NOT EXISTS harness_cost_receipt (
    user_id TEXT NOT NULL, vm_id TEXT NOT NULL, harness TEXT NOT NULL, receipt_id TEXT NOT NULL, period TEXT NOT NULL,
    amount INTEGER NOT NULL, PRIMARY KEY (user_id, vm_id, harness, receipt_id)
);
CREATE INDEX IF NOT EXISTS harness_receipts_by_month ON harness_cost_receipt(user_id, vm_id, harness, period);`;

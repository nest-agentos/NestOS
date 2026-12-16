import {globalModelBudgetsApi} from '../../node-host/src/http/global-model-budgets-api';
import {expect, it} from 'vitest';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {GlobalModelBudgets} from '../../node-host/src/storage/global-model-budgets';
import {billedHarnessForProfile, type HarnessBudgetScope} from '../../node-host/src/storage/harness-model-budgets';

it('applies the same budget kind to default profiles and profiles dedicated to the current user', () => {
    expect(billedHarnessForProfile('han', 'claude')).toBe('claude');
    expect(billedHarnessForProfile('han', 'han-claude')).toBe('claude');
    expect(billedHarnessForProfile('han', 'another-user-claude')).toBeUndefined();
});

it('keeps concurrent reservations atomic, survives restart and accepts an explicit reconciliation', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-model-ledger-'));
    let budgets = await GlobalModelBudgets.open(directory);
    const enrolled = async () => ['alice', 'bob'];
    const request = (requestId: string, amount: number, connectionId = 'global') =>
        ({requestId, connectionId, model: 'model', operation: 'chat' as const, estimate: () => amount});
    try {
        budgets.save('alice', {allowedConnectionIds: ['global'], monthlyTokens: 100}, 0);
        const alice = budgets.forUser('alice', enrolled), bob = budgets.forUser('bob', enrolled);
        const [first, second] = await Promise.allSettled([alice.admit(request('one', 70)), alice.admit(request('two', 70))]);
        expect(first.status).toBe('fulfilled');
        expect(second).toMatchObject({status: 'rejected', reason: {code: 'EACCES'}});
        if (first.status !== 'fulfilled' || !first.value) throw new Error('Missing reservation');
        await first.value.settle(40);
        await expect(alice.admit(request('one', 10))).rejects.toMatchObject({code: 'ECONFLICT'});
        await expect(alice.admit(request('forbidden', 1, 'unlisted'))).rejects.toMatchObject({code: 'EACCES'});
        expect(await bob.admit(request('independent', 120))).toBeUndefined();
        const released = await alice.admit(request('pre-send-cancel', 25));
        await released?.release();
        await alice.admit(request('lost-worker', 50));
        expect(budgets.overview('alice')).toMatchObject({settled: 40, reserved: 50, unknown: 0, remaining: 10});
        budgets.close(); budgets = await GlobalModelBudgets.open(directory);
        expect(budgets.overview('alice', true)).toMatchObject({settled: 40, reserved: 0, unknown: 50, remaining: 10,
            unresolved: [expect.objectContaining({requestId: 'lost-worker', reserved: 50})]});
        expect(budgets.reconcile('alice', 'lost-worker', 22)).toMatchObject({settled: 62, unknown: 0, remaining: 38});
        expect(() => budgets.reconcile('alice', 'lost-worker', 0)).toThrow('Only unresolved');
        budgets.save('alice', {allowedConnectionIds: null, monthlyTokens: null}, 1);
        await expect(budgets.forUser('alice', enrolled).admit(request('lost-worker', 5))).rejects.toMatchObject({code: 'ECONFLICT'});
    } finally {budgets.close(); await rm(directory, {recursive: true, force: true});}
});

it('limits estimated USD per user, persists priced holds and preserves existing token policies', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-model-cost-ledger-'));
    let budgets = await GlobalModelBudgets.open(directory);
    const request = (requestId: string, usdMicros?: number) =>
        ({requestId, connectionId: 'global', model: 'priced', operation: 'chat' as const, estimate: () => ({tokens: 10, usdMicros})});
    const policy = {allowedConnectionIds: null, monthlyTokens: 100};
    try {
        budgets.save('alice', {...policy, monthlyUsdMicros: 1_000}, 0);
        const alice = budgets.forUser('alice', async () => ['alice']);
        await expect(alice.admit(request('unpriced'))).rejects.toMatchObject({remoteCode: 'MODEL_COST_PRICE_UNAVAILABLE'});
        const ticket = await alice.admit(request('first', 600));
        await expect(alice.admit(request('blocked', 600))).rejects.toMatchObject({remoteCode: 'MODEL_MONTHLY_COST_EXCEEDED'});
        await ticket!.settle(8, 100);
        const cancelled = await alice.admit(request('pre-send', 300));
        await cancelled!.release();
        const noReceipt = await alice.admit(request('no-receipt', 500));
        await noReceipt!.settle(6);
        await alice.admit(request('restart', 300));
        budgets.close(); budgets = await GlobalModelBudgets.open(directory);
        expect(budgets.overview('alice', true)).toMatchObject({monthlyUsdMicros: 1000,
            usdMicros: {settled: 100, reserved: 0, unknown: 800, remaining: 100},
            unresolved: expect.arrayContaining([expect.objectContaining({requestId: 'restart', reservedUsdMicros: 300})])});
        expect(() => budgets.reconcile('alice', 'restart', 7)).toThrow('verified USD amount');
        expect(budgets.reconcile('alice', 'restart', 7, 20)).toMatchObject({usdMicros: {settled: 120, unknown: 500, remaining: 380}});
        expect(budgets.save('alice', policy, 1).monthlyUsdMicros).toBe(1_000);
        expect(budgets.save('alice', {...policy, monthlyUsdMicros: null}, 2).usdMicros.remaining).toBeNull();
    } finally {budgets.close(); await rm(directory, {recursive: true, force: true});}
});

it('keeps a harness block through restart, duplicate receipts and budget edits until the next month', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-harness-budget-ledger-'));
    let budgets = await GlobalModelBudgets.open(directory);
    const scope: HarnessBudgetScope = {userId:'alice', vmId:'cell-alice', harness:'codex'};
    const now = new Date('2026-12-31T23:59:00Z'), next = new Date('2027-01-01T00:00:00Z');
    const period = '2026-12';
    try {
        expect(budgets.harnesses.save(scope, 1_000, 0, now).blockedUntil).toBeNull();
        const receipt = (usd: number) => budgets.harnesses.settle(scope, 'provider-1', period, usd, now);
        expect(receipt(1_000).blockedUntil).toBe(next.toISOString());
        expect(receipt(1_000).settledUsdMicros).toBe(1_000);
        expect(() => receipt(1_001)).toThrow('different value');
        expect(budgets.harnesses.save(scope, 2_000, 1, now).blockedUntil).toBe(next.toISOString());
        budgets.close(); budgets = await GlobalModelBudgets.open(directory);
        expect(budgets.harnesses.blocked(now)).toEqual([{...scope, period}]);
        for (const other of [{...scope, harness:'claude' as const}, {...scope, vmId:'cell-other'}, {...scope, userId:'bob'}])
            expect(budgets.harnesses.overview(other, now).blockedUntil).toBeNull();
        expect(budgets.harnesses.overview(scope, next)).toMatchObject({blockedUntil:null, settledUsdMicros:0, remainingUsdMicros:2_000});
        expect(budgets.harnesses.settle(scope, 'old-receipt', period, 200, next)
            .settledUsdMicros).toBe(0);
    } finally {budgets.close(); await rm(directory, {recursive: true, force: true});}
});

function usageReader(budgets: GlobalModelBudgets, users: string[], vm: (id:string) => string | undefined = () => undefined) {
    const api = globalModelBudgetsApi(budgets, {write() {}, async close() {}}, async () => users,
        async () => ({ensureReady: async () => {}, listConnections: () => []}) as never, vm, async () => {});
    return async (actor: string, target = actor) => {
        let result = '';
        const response = {writeHead() {}, end(body: Buffer) {result = body.toString();}};
        await api({method: 'GET', url: '/?userId=' + target} as never, response as never, actor, async () => true);
        return JSON.parse(result);
    };
}

it('isolates platform usage, deduplicates receipts and returns all balances only to the administrator', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-observed-'));
    let budgets = await GlobalModelBudgets.open(directory);
    const users = ['admin', 'alice', 'bob'];
    try {
        const alice = budgets.forUser('alice', async () => users);
        alice.recordUsage!('a', 55, 124);
        alice.recordUsage!('a', 55, 124);
        budgets.forUser('bob', async () => users).recordUsage!('a', 12);
        budgets.save('alice', {monthlyTokens: 500, monthlyUsdMicros: 1000, allowedConnectionIds: null}, 0);
        const ticket = await alice.admit({connectionId: 'c', requestId: 'b', model: 'm', operation: 'chat',
            estimate: () => ({tokens: 100, usdMicros: 300})});
        await ticket!.settle(40, 120);
        alice.recordUsage!('b', 40, 120);
        budgets.close(); budgets = await GlobalModelBudgets.open(directory);
        const read = usageReader(budgets, users), own = await read('alice');
        expect(own.policy).toMatchObject({userId: 'alice', usage: {tokens: 95, usdMicros: 244, unpriced: 0},
            settled: 40, remaining: 460, usdMicros: {settled: 120, remaining: 880}});
        expect(Object.keys(own)).toEqual(['policy']);
        await expect(read('alice', 'bob')).rejects.toMatchObject({code: 'EACCES'});
        const self = await read('admin', 'admin&scope=self');
        expect(self.userId).toBe('admin');
        expect(self.summaries).toBeUndefined();
        expect(self.users).toBeUndefined();
        await expect(read('admin', 'alice&scope=self')).rejects.toMatchObject({code: 'EACCES'});
        const team = await read('admin');
        expect(team.summaries).toMatchObject([{userId: 'admin'}, {userId: 'alice', remaining: 460, remainingUsdMicros: 880},
            {userId: 'bob', usage: {tokens: 12, unpriced: 1, requests: 1}, remaining: null, remainingUsdMicros: null}]);
        expect(JSON.stringify(team.summaries)).not.toContain('requestId');
    } finally {budgets.close(); await rm(directory, {recursive: true, force: true});}
});

it('limits daily platform details to authorized accounts and preserves the first receipt across restarts', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-usage-page-'));
    let budgets = await GlobalModelBudgets.open(directory);
    const users = ['alice', 'bob', 'admin'], enrolled = async () => users;
    const detail = {sessionId:'session', modelId:'m', providerId:'p'};
    try {
        const alice = budgets.forUser('alice', enrolled);
        alice.recordUsage!('original', 10, 2, detail);
        alice.recordUsage!('original', 99, 90, {...detail, sessionId:'different'});
        alice.recordUsage!('unpriced', 4, undefined, detail);
        alice.recordUsage!('historical', 5, 5);
        budgets.forUser('bob', enrolled).recordUsage!('original', 1, 1, detail);
        budgets.close(); budgets = await GlobalModelBudgets.open(directory);
        const day = new Date().toISOString().slice(0,10), read = usageReader(budgets, users);
        const target = 'alice&scope=usage&from=' + day + '&to=' + day;
        const page = await read('admin', target);
        expect(page).toEqual({userId:'alice', more:false, rows:[{...detail,day,tokens:14,usdMicros:2,requests:2,unpriced:1}]});
        expect(await read('alice', target)).toEqual(page);
        await expect(read('bob', target)).rejects.toMatchObject({code:'EACCES'});
        await expect(read('admin', target.replace('alice','former'))).rejects.toMatchObject({code:'ENOENT'});
        await expect(read('alice', target + '&offset=-1')).rejects.toMatchObject({code:'EINVAL'});
        expect((await read('alice', target + '&offset=1')).rows).toEqual([]);
    } finally {budgets.close(); await rm(directory, {recursive:true, force:true});}
});

it('scopes managed budget rows to assigned VMs and distinguishes missing and zero receipts', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nestos-harness-summary-'));
    const budgets = await GlobalModelBudgets.open(directory);
    try {
        const scope = {userId:'alice',vmId:'a',harness:'codex' as const};
        const {period} = budgets.harnesses.save(scope, 200, 0);
        budgets.harnesses.settle(scope, 'r', period, 0);
        budgets.harnesses.settle({...scope, vmId:'old'}, 'r', period, 500);
        const read = usageReader(budgets, ['admin','alice','bob'], id => id === 'admin' ? undefined : id[0]);
        const team = await read('admin','admin&scope=summary');
        expect(team.connections).toBeUndefined();
        expect(team.harnessUsage).toHaveLength(6);
        expect(team.harnessUsage.find((r:typeof scope) => r.harness === 'codex')).toMatchObject({
            ...scope, hasReceipt:1, monthlyUsdMicros:200, settledUsdMicros:0, remainingUsdMicros:200});
        const own = await read('bob','bob&scope=summary');
        expect(own.users).toBeUndefined();
        expect(own.harnessUsage).toHaveLength(3);
        for (const row of own.harnessUsage) expect(row).toMatchObject({userId:'bob',vmId:'b',hasReceipt:0, remainingUsdMicros:null});
    } finally {budgets.close(); await rm(directory, {recursive:true,force:true});}
});

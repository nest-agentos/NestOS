import {expect, it} from 'vitest';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {GlobalModelBudgets} from '../../node-host/src/storage/global-model-budgets';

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

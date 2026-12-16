// @vitest-environment jsdom
import {composerAccountDetails} from '../src/composer-account-details';
import {afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import {UserManagementEditor} from '../../app-settings/src/editors/UserManagementEditor';
import type {CellsIdentityManagement, ModelBudgetPolicy, ModelBudgetsManagement} from '@nestos/app-contracts/user-permissions';

const initial: ModelBudgetPolicy = {userId: 'alice', revision: 3, period: '2026-11', monthlyTokens: 1000,
    allowedConnectionIds: null, settled: 100, reserved: 0, unknown: 60, remaining: 840,
    unresolved: [{requestId: 'pending-1', period: '2026-11', reserved: 60, connectionId: 'global', model: 'Model'}]};
let editor: UserManagementEditor | undefined;
afterEach(async () => {await editor?.destroy(); editor = undefined; document.body.replaceChildren();});

it('saves a connection whitelist and token limit, then reconciles an unresolved request', async () => {
    const modelBudgets: ModelBudgetsManagement = {
        overview: vi.fn(async () => ({policy: initial, users: ['alice', 'bob'], connections: [{id: 'global', name: 'Platform model'}]})),
        change: vi.fn(async command => command.action === 'reconcile' ? {...initial, unknown: 0, unresolved: []}
            : {...initial, monthlyTokens: command.monthlyTokens, allowedConnectionIds: command.allowedConnectionIds, revision: 4}),
    };
    const view = await mount(modelBudgets);
    const form = view.querySelector<HTMLFormElement>('[data-model-budget-policy]')!;
    const all = form.elements.namedItem('all') as HTMLInputElement;
    expect(form.querySelector('fieldset')!.disabled).toBe(true);
    all.checked = false; all.dispatchEvent(new Event('change', {bubbles: true}));
    expect(form.querySelector('fieldset')!.disabled).toBe(false);
    (form.elements.namedItem('monthlyTokens') as HTMLInputElement).value = '500';
    form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(view.textContent).toContain(t('modelBudgets.saved')));
    expect(modelBudgets.change).toHaveBeenLastCalledWith({action: 'save', userId: 'alice', expectedRevision: 3,
        allowedConnectionIds: ['global'], monthlyTokens: 500});
    const unresolved = view.querySelector<HTMLFormElement>('[data-model-budget-usage]')!;
    (unresolved.elements.namedItem('actualTokens') as HTMLInputElement).value = '30';
    unresolved.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(view.textContent).toContain(t('modelBudgets.reconciled')));
    expect(modelBudgets.change).toHaveBeenLastCalledWith({action: 'reconcile', userId: 'alice', requestId: 'pending-1', actualTokens: 30});
    expect(modelBudgets.overview).toHaveBeenCalledOnce();
});

it('shows current usage without exposing editing controls to an ordinary user', async () => {
    const view = await mount({overview: async () => ({policy: {...initial, unresolved: undefined}}), change: vi.fn()});
    expect(view.textContent).toContain('840');
    expect(view.querySelector('form')).toBeNull();
});

async function mount(modelBudgets: ModelBudgetsManagement) {
    const view = document.createElement('div'); document.body.append(view);
    const service = {modelBudgets} as unknown as CellsIdentityManagement;
    editor = new UserManagementEditor(view, service, {} as never, 'users');
    await editor.render();
    return view;
}

it('lists platform usage and both balances for administrators in one overview', async () => {
    const overview = vi.fn(async () => ({users: ['alice', 'bob'], policy: {...initial, usage: {tokens: 100, usdMicros: 124, unpriced: 0}},
        summaries: [{userId: 'alice', period: initial.period, remaining: 840, remainingUsdMicros: null},
            {userId: 'bob', period: initial.period, remaining: 90, remainingUsdMicros: 750000,
                usage: {tokens: 10, usdMicros: 250000, unpriced: 0}}]}));
    const view = await mount({overview, change: vi.fn()});
    const rows = view.querySelectorAll('.um-usage tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('0.000124');
    expect(rows[1].textContent).toContain('bob');
    expect(rows[1].textContent).toContain('0.25');
    expect(rows[1].textContent).toContain('0.75');
    expect(overview).toHaveBeenCalledOnce();
});

it('reads only the current account on demand and uses server balances including holds', async () => {
    const current = vi.fn(async () => ({...initial, usage: {tokens: 350, usdMicros: 124, unpriced: 2}}));
    const overview = vi.fn(), read = composerAccountDetails({current, overview, change: vi.fn()})!;
    expect(current).not.toHaveBeenCalled();
    const signal = new AbortController().signal, rows = await read(signal);
    expect(current).toHaveBeenCalledWith(signal);
    expect(overview).not.toHaveBeenCalled();
    expect(rows[0].value).toContain('350 Token');
    expect(rows[0].value).toContain('0.000124');
    expect(rows[0].value).toContain('2 次未计价');
    expect(rows[1].value).toContain('840 /');
    expect(rows[2].value).toBe(t('modelBudgets.infinite'));
});

it('puts managed receipts above policy forms and distinguishes missing from settled zero', async () => {
    const row = {userId:'alice', harness:'codex' as const, settledUsdMicros:0, monthlyUsdMicros:null, remainingUsdMicros:null, blocked:0 as const};
    const view = await mount({overview: async () => ({policy:initial, harnessUsage:[
        {...row, vmId:'vm-a', hasReceipt:0}, {...row, vmId:'vm-b', hasReceipt:1}]}), change:vi.fn()});
    const cells = view.querySelectorAll('.um-usage + p + .um-usage tbody tr');
    expect(cells[0].textContent).toContain(t('modelBudgets.noReceipt'));
    expect(cells[1].textContent).not.toContain(t('modelBudgets.noReceipt'));
    expect(cells[1].textContent).toContain('vm-b');
});

it('does not present an all-unpriced period as zero dollars', async () => {
    const policy = {...initial,usage:{tokens:50,requests:1,unpriced:1,usdMicros:0}};
    const view = await mount({overview: async () => ({policy}),change:vi.fn()});
    const price = view.querySelector('.um-usage tbody tr')!.children[2];
    expect(price.textContent).toBe(t('settings.cost.unpriced'));
    const read = composerAccountDetails({current:async () => policy,overview:vi.fn(),change:vi.fn()})!;
    expect((await read(new AbortController().signal))[0].value).toContain(t('settings.cost.unpriced'));
});

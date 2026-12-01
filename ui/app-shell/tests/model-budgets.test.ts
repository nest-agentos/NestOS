// @vitest-environment jsdom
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

// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {createSettingsFactory, createSettingsNavigation, type SettingsFactoryOptions} from '@nestos/app-settings';
import {USER_MODULE_ACTIONS, type CellsIdentityManagement, type ModelBudgetPolicy, type UserAccountsOverview, type UserModulePolicy} from '@nestos/app-contracts/user-permissions';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {await cleanup?.(); cleanup = undefined; document.body.replaceChildren();});

function modulePolicy(userId: string): UserModulePolicy {
    return {
        userId, revision: 1, active: true, allowedToolIds: null,
        actions: Object.fromEntries(USER_MODULE_ACTIONS.map(action => [action, true])) as UserModulePolicy['actions'],
    };
}

function budgetPolicy(userId: string): ModelBudgetPolicy {
    return {
        userId, revision: 1, period: '2026-12', monthlyTokens: 2000,
        allowedConnectionIds: null, settled: 100, reserved: 0, unknown: 0, remaining: 1900,
        harnesses: userId === 'alice' ? [{vmId:'cell-alice', harness:'codex', period:'2026-12', revision:2,
            monthlyUsdMicros:500_000, settledUsdMicros:500_000, remainingUsdMicros:0,
            blockedUntil:'2027-01-01T00:00:00.000Z'}] : [],
    };
}

it('consolidates the 5 multi-user settings pages into 1 sidebar entry while keeping deep-link aliases', async () => {
    const nav = createSettingsNavigation();
    const children = await nav.driver.getChildren('/');
    const ids = children.map(node => node.path);
    expect(ids).toContain('user-permissions');
    expect(ids).not.toContain('user-accounts');
    expect(ids).not.toContain('user-modules');
    expect(ids).not.toContain('model-budgets');
    expect(ids).not.toContain('personal-models');
    expect(await nav.driver.exists('personal-models')).toBe(true);
    expect(await nav.driver.getNode('personal-models')).not.toBeNull();
});

it('loads account, module permissions, and model budget together for the selected user and syncs on user switch without eagerly loading Cells or personal models', async () => {
    const accountsOverview: UserAccountsOverview = {
        revision: 1, currentCertificate: 'a'.repeat(64),
        accounts: [
            {userId: 'admin', active: true, certificates: [{enabled: true, fingerprint: 'a'.repeat(64)}]},
            {userId: 'alice', active: true, certificates: []},
        ],
    };
    const accounts = {overview: vi.fn(async () => accountsOverview), change: vi.fn(), activity: vi.fn()};
    const modules = {overview: vi.fn(async (userId?: string) => ({policy: modulePolicy(userId ?? 'admin'), users: ['admin', 'alice']})), change: vi.fn()};
    const modelBudgets = {overview: vi.fn(async (userId?: string) => ({policy: budgetPolicy(userId ?? 'admin'), users: ['admin', 'alice'], connections: []})),
        change: vi.fn(async () => budgetPolicy('alice'))};
    const personalModels = {overview: vi.fn(async () => ({ownerId: 'admin', templates: [], connections: []})), save: vi.fn(), remove: vi.fn()};
    const cellsOverview = vi.fn(async () => ({account: {id: 'admin', home: '/home/admin', canConfigureCellsMounts: true}, nodes: [], users: ['admin', 'alice'], connections: []}));

    const userPermissions: CellsIdentityManagement = {
        accounts, modules, modelBudgets, personalModels,
        overview: cellsOverview, replace: vi.fn(),
    };
    const factory = createSettingsFactory({userPermissions} as unknown as SettingsFactoryOptions);
    const root = document.createElement('main'); document.body.append(root);
    const editor = await factory(root, {target: {kind: 'configuration', id: 'user-permissions'}} as never);
    cleanup = () => editor.destroy();

    expect(accounts.overview).toHaveBeenCalledOnce();
    expect(modules.overview).toHaveBeenCalledOnce();
    expect(modelBudgets.overview).toHaveBeenCalledOnce();
    expect(personalModels.overview).not.toHaveBeenCalled();
    expect(cellsOverview).not.toHaveBeenCalled();

    // Header shows user picker + "+ New" button inline without a reload button.
    expect(root.querySelector('[data-um-reload]')).toBeNull();
    const headerContext = root.querySelector<HTMLElement>('[data-um-header-context]')!;
    expect(headerContext.hidden).toBe(false);
    expect(headerContext.querySelector('[data-um-new-user]')).not.toBeNull();

    // Clicking "+ New" reveals the inline account creation form; cancel returns to picker.
    headerContext.querySelector<HTMLButtonElement>('[data-um-new-user]')!.click();
    expect(headerContext.querySelector('[data-new-account]')).not.toBeNull();
    headerContext.querySelector<HTMLButtonElement>('[data-um-cancel-new]')!.click();
    expect(headerContext.querySelector('[data-um-user-select]')).not.toBeNull();

    // Switch selected user once and both modules & budgets sync without re-fetching accounts.
    const picker = headerContext.querySelector<HTMLSelectElement>('[data-um-user-select]')!;
    picker.value = 'alice';
    picker.dispatchEvent(new Event('change', {bubbles: true}));
    await vi.waitFor(() => expect(modules.overview).toHaveBeenCalledWith('alice', expect.any(AbortSignal)));
    expect(modelBudgets.overview).toHaveBeenCalledWith('alice', expect.any(AbortSignal));
    expect(accounts.overview).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(root.querySelector('[data-harness-budget="codex"]')).not.toBeNull());
    const quota = root.querySelector<HTMLFormElement>('[data-harness-budget="codex"]')!;
    quota.querySelector<HTMLInputElement>('input')!.value = '1.25';
    quota.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(modelBudgets.change).toHaveBeenCalledWith({action:'saveHarness',
        userId:'alice', vmId:'cell-alice', harness:'codex', expectedRevision:2, monthlyUsdMicros:1_250_000}));

    // Switching to personal-models tab lazily loads personal models and hides the user picker context.
    root.querySelector<HTMLButtonElement>('[data-um-tab="personal-models"]')!.click();
    expect(headerContext.hidden).toBe(true);
    await vi.waitFor(() => expect(personalModels.overview).toHaveBeenCalledOnce());
});

it('shows ordinary users a simplified two-tab view with inline home, permissions, quota, and Cells summary', async () => {
    const userPermissions: CellsIdentityManagement = {
        modules: {overview: vi.fn(async () => ({policy: modulePolicy('alice')})), change: vi.fn()},
        modelBudgets: {overview: vi.fn(async () => ({policy: budgetPolicy('alice')})), change: vi.fn()},
        personalModels: {overview: vi.fn(async () => ({ownerId: 'alice', templates: [], connections: []})), save: vi.fn(), remove: vi.fn()},
        overview: vi.fn(async () => ({
            account: {id: 'alice', home: '/home/alice', canConfigureCellsMounts: false},
            nodes: [{serverId: 'node-1', mode: 'shared', revision: 1, users: [{userId: 'alice', principalId: 'svc', authorizationRevision: 'b'.repeat(64)}]}],
        })),
        replace: vi.fn(),
    };
    const factory = createSettingsFactory({userPermissions} as unknown as SettingsFactoryOptions);
    const root = document.createElement('main'); document.body.append(root);
    const editor = await factory(root, {target: {kind: 'configuration', id: 'user-permissions'}} as never);
    cleanup = () => editor.destroy();

    expect(root.textContent).toContain('/home/alice');
    expect(root.textContent).toContain('alice → svc');
    expect(root.textContent).toContain('1,900');
    const quota = root.querySelector('[data-harness-budget="codex"]')!;
    expect(quota.textContent).toContain('2027-01-01');
    expect(quota.querySelector('input')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('[data-um-tab="cells"]')?.hidden).toBe(true);
    expect(root.querySelector('[data-um-tab="activity"]')).toBeNull();
    expect(root.querySelector('[data-um-tab="personal-models"]')).not.toBeNull();
});

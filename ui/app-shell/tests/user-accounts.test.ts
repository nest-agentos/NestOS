// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {UserManagementEditor} from '../../app-settings/src/editors/UserManagementEditor';
import type {CellsIdentityManagement, UserAccountsManagement, UserAccountsOverview} from '@nestos/app-contracts/user-permissions';

const current = 'a'.repeat(64);
const overview: UserAccountsOverview = {revision: 4, currentCertificate: current,
    accounts: [{userId: 'admin', active: true, certificates: [{enabled: true, fingerprint: current}]}]};
let editor: UserManagementEditor | undefined;
afterEach(async () => {await editor?.destroy(); editor = undefined; document.body.replaceChildren(); vi.restoreAllMocks();});

it('protects the current administrator certificate and issues a downloadable bundle using the selected account', async () => {
    const accounts: UserAccountsManagement = {
        overview: vi.fn(async () => overview),
        change: vi.fn(async () => ({overview, bundle: {fingerprint: current, fileName: 'admin.p12', base64: 'YWJj', password: 'fixture-password'}})),
        activity: vi.fn(),
    };
    const root = await mount(accounts);
    expect(root.querySelector<HTMLButtonElement>('[data-account-action="revoke"]')?.disabled).toBe(true);
    expect(root.querySelector('[data-account-action="delete"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-account-action="issue"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-account-action="download"]')).toBeTruthy());
    expect(accounts.change).toHaveBeenCalledWith({action: 'issue', userId: 'admin', expectedRevision: 4});
    expect(root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('fixture-password');
    expect(accounts.activity).not.toHaveBeenCalled();
});

it('retains unfinished account input before the enclosing view can be replaced', async () => {
    const root = await mount({overview: async () => overview, change: vi.fn(), activity: vi.fn()});
    expect(editor?.captureRecovery()).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-um-new-user]')!.click();
    const draft = root.querySelector<HTMLInputElement>('[data-new-account] input')!;
    draft.value = 'unsent';
    expect(() => editor?.captureRecovery()).toThrow(expect.objectContaining({code: 'RECOVERY_UNSUPPORTED_EDITOR'}));
    expect(draft.value).toBe('unsent');
    root.querySelector<HTMLButtonElement>('[data-um-cancel-new]')!.click();
    expect(editor?.captureRecovery()).toBeNull();
});

it('downloads the server CA certificate and renders desktop/Android/iPhone import guide', async () => {
    const createObjectURL = vi.fn(() => 'blob:ca-cert');
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL;
    Object.assign(URL, {createObjectURL, revokeObjectURL});
    try {
        const accounts: UserAccountsManagement = {
            overview: vi.fn(async () => overview),
            change: vi.fn(),
            activity: vi.fn(),
            caCertificate: vi.fn(async () => ({fileName: 'nestos-ca.crt', pem: '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n', fingerprint: 'b'.repeat(64)})),
        };
        const root = await mount(accounts);
        const guide = root.querySelector('[data-um-cert-guide]');
        expect(guide?.textContent).toContain('Android');
        expect(guide?.textContent).toContain('iPhone');
        root.querySelector<HTMLButtonElement>('[data-account-action="download-ca"]')!.click();
        await vi.waitFor(() => expect(accounts.caCertificate).toHaveBeenCalledOnce());
        expect(createObjectURL).toHaveBeenCalledOnce();
    } finally {
        Object.assign(URL, {createObjectURL: origCreate, revokeObjectURL: origRevoke});
    }
});

it('loads filtered authentication details on demand in the activity tab and escapes audit values', async () => {
    const accounts: UserAccountsManagement = {overview: async () => overview, change: vi.fn(), activity: vi.fn(async () => [{
        time: '2026-12-01T00:00:00Z', event: 'auth.rejected', code: 'CLIENT_ACCOUNT_DISABLED', userId: '<script>bad</script>',
    }])};
    const root = await mount(accounts);
    root.querySelector<HTMLButtonElement>('[data-um-tab="activity"]')!.click();
    const form = root.querySelector<HTMLFormElement>('[data-auth-activity]')!;
    form.querySelector<HTMLInputElement>('[name="userId"]')!.value = 'alice';
    form.querySelector<HTMLInputElement>('[name="failures"]')!.checked = true;
    form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(root.querySelector('[data-auth-results]')?.textContent).toContain('CLIENT_ACCOUNT_DISABLED'));
    expect(accounts.activity).toHaveBeenCalledWith({userId: 'alice', failuresOnly: true}, expect.any(AbortSignal));
    expect(root.querySelector('script')).toBeNull();
});

async function mount(accounts: UserAccountsManagement) {
    const element = document.createElement('div'); document.body.append(element);
    const service = {accounts} as unknown as CellsIdentityManagement;
    editor = new UserManagementEditor(element, service, {} as never, 'users');
    await editor.render();
    return element;
}

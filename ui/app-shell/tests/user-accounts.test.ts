// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {UserAccountsEditor} from '../../app-settings/src/editors/UserAccountsEditor';
import type {UserAccountsManagement, UserAccountsOverview} from '@nestos/app-contracts/user-permissions';

const current = 'a'.repeat(64);
const overview: UserAccountsOverview = {revision: 4, currentCertificate: current,
    accounts: [{userId: 'admin', active: true, certificates: [{enabled: true, fingerprint: current}]}]};
let editor: UserAccountsEditor | undefined;
afterEach(async () => {await editor?.destroy(); editor = undefined; document.body.replaceChildren(); vi.restoreAllMocks();});

it('protects the current administrator certificate and issues a downloadable bundle using the selected account', async () => {
    const service: UserAccountsManagement = {
        overview: vi.fn(async () => overview),
        change: vi.fn(async () => ({overview, bundle: {fingerprint: current, fileName: 'admin.p12', base64: 'YWJj', password: 'fixture-password'}})),
        activity: vi.fn(),
    };
    const root = await mount(service);
    expect(root.querySelector<HTMLButtonElement>('[data-account-action="revoke"]')?.disabled).toBe(true);
    expect(root.querySelector('[data-account-action="delete"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-account-action="issue"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-account-action="download"]')).toBeTruthy());
    expect(service.change).toHaveBeenCalledWith({action: 'issue', userId: 'admin', expectedRevision: 4});
    expect(root.querySelector<HTMLInputElement>('input[readonly]')?.value).toBe('fixture-password');
    expect(service.activity).not.toHaveBeenCalled();
});

it('loads filtered authentication details on demand and escapes audit values', async () => {
    const service: UserAccountsManagement = {overview: async () => overview, change: vi.fn(), activity: vi.fn(async () => [{
        time: '2026-12-01T00:00:00Z', event: 'auth.rejected', code: 'CLIENT_ACCOUNT_DISABLED', userId: '<script>bad</script>',
    }])};
    const root = await mount(service), form = root.querySelector<HTMLFormElement>('[data-auth-activity]')!;
    form.querySelector<HTMLInputElement>('[name="userId"]')!.value = 'alice';
    form.querySelector<HTMLInputElement>('[name="failures"]')!.checked = true;
    form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(root.querySelector('[data-auth-results]')?.textContent).toContain('CLIENT_ACCOUNT_DISABLED'));
    expect(service.activity).toHaveBeenCalledWith({userId: 'alice', failuresOnly: true}, expect.any(AbortSignal));
    expect(root.querySelector('script')).toBeNull();
});

async function mount(service: UserAccountsManagement) {
    const element = document.createElement('div'); document.body.append(element);
    editor = new UserAccountsEditor(element, service, {} as never);
    await editor.render();
    return element;
}

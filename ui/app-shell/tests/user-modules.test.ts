// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import {UserManagementEditor} from '../../app-settings/src/editors/UserManagementEditor';
import {USER_MODULE_ACTIONS, type CellsIdentityManagement, type UserModulePolicy, type UserModulesManagement} from '@nestos/app-contracts/user-permissions';

const policy: UserModulePolicy = {userId: 'alice', revision: 2, active: true, allowedToolIds: null,
    actions: Object.fromEntries(USER_MODULE_ACTIONS.map(action => [action, true])) as UserModulePolicy['actions']};
let editor: UserManagementEditor | undefined;
afterEach(async () => {await editor?.destroy(); editor = undefined; document.body.replaceChildren();});

it('edits a module permission and an explicit tool list for the selected account', async () => {
    const modules: UserModulesManagement = {
        overview: vi.fn(async () => ({policy, users: ['alice', 'bob']})),
        change: vi.fn(async input => ({...input, revision: 3})),
    };
    const root = await mount(modules);
    const form = root.querySelector<HTMLFormElement>('[data-user-modules-form]')!;
    const all = form.elements.namedItem('allTools') as HTMLInputElement;
    expect((form.elements.namedItem('toolIds') as HTMLTextAreaElement).disabled).toBe(true);
    all.checked = false; all.dispatchEvent(new Event('change', {bubbles: true}));
    (form.elements.namedItem('toolIds') as HTMLTextAreaElement).value = 'notes.read\nnotes.search';
    (form.elements.namedItem('ssh.execute') as HTMLInputElement).checked = false;
    const mcp = form.elements.namedItem('mcp.use') as HTMLInputElement;
    expect(mcp.checked).toBe(true);
    mcp.checked = false;
    form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(root.textContent).toContain(t('userModules.saved')));
    expect(modules.change).toHaveBeenCalledWith({userId: 'alice', active: true, expectedRevision: 2,
        actions: {...policy.actions, 'ssh.execute': false, 'mcp.use': false}, allowedToolIds: ['notes.read', 'notes.search']});
    expect(modules.overview).toHaveBeenCalledTimes(1);
});

it('renders the authenticated user policy without editable settings for an ordinary user', async () => {
    const root = await mount({overview: async () => ({policy}), change: vi.fn()});
    expect(root.textContent).toContain('alice');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector<HTMLInputElement>('[name="ssh.execute"]')?.disabled).toBe(true);
    expect(root.querySelector<HTMLInputElement>('[name="mcp.use"]')?.disabled).toBe(true);
});

async function mount(modules: UserModulesManagement) {
    const node = document.createElement('div'); document.body.append(node);
    const service = {modules} as unknown as CellsIdentityManagement;
    editor = new UserManagementEditor(node, service, {} as never, 'users');
    await editor.render();
    return node;
}

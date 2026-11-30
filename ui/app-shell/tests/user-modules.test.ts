// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {t} from '@nestos/common';
import {UserModulesEditor} from '../../app-settings/src/editors/UserModulesEditor';
import {USER_MODULE_ACTIONS, type UserModulePolicy, type UserModulesManagement} from '@nestos/app-contracts/user-permissions';

const policy: UserModulePolicy = {userId: 'alice', revision: 2, active: true, allowedToolIds: null,
    actions: Object.fromEntries(USER_MODULE_ACTIONS.map(action => [action, true])) as UserModulePolicy['actions']};
let editor: UserModulesEditor | undefined;
afterEach(async () => {await editor?.destroy(); editor = undefined; document.body.replaceChildren();});

it('edits a module permission and an explicit tool list for the selected account', async () => {
    const service: UserModulesManagement = {
        overview: vi.fn(async () => ({policy, users: ['alice', 'bob']})),
        change: vi.fn(async input => ({...input, revision: 3})),
    };
    const root = await mount(service);
    const form = root.querySelector<HTMLFormElement>('[data-user-modules-form]')!;
    const all = form.elements.namedItem('allTools') as HTMLInputElement;
    expect((form.elements.namedItem('toolIds') as HTMLTextAreaElement).disabled).toBe(true);
    all.checked = false; all.dispatchEvent(new Event('change', {bubbles: true}));
    (form.elements.namedItem('toolIds') as HTMLTextAreaElement).value = 'notes.read\nnotes.search';
    (form.elements.namedItem('ssh.execute') as HTMLInputElement).checked = false;
    form.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
    await vi.waitFor(() => expect(root.textContent).toContain(t('userModules.saved')));
    expect(service.change).toHaveBeenCalledWith({userId: 'alice', active: true, expectedRevision: 2,
        actions: {...policy.actions, 'ssh.execute': false}, allowedToolIds: ['notes.read', 'notes.search']});
    expect(service.overview).toHaveBeenCalledTimes(1);
});

it('renders the authenticated user policy without editable settings for an ordinary user', async () => {
    const root = await mount({overview: async () => ({policy}), change: vi.fn()});
    expect(root.textContent).toContain('alice');
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector<HTMLInputElement>('[name="ssh.execute"]')?.disabled).toBe(true);
});

async function mount(service: UserModulesManagement) {
    const node = document.createElement('div'); document.body.append(node);
    editor = new UserModulesEditor(node, service, {} as never); await editor.render();
    return node;
}
